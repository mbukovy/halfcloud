# VPS security maintenance

HalfCloud checks for server package updates daily. You can opt into installing Ubuntu security fixes or all eligible server updates automatically.

## Use it

Select the **bell** next to the theme button in the dashboard header to open **VPS maintenance**. The panel shows:

- pending Ubuntu security fixes and a separate count of other server updates;
- the last successful check and a notice if it is missing or older than 48 hours;
- whether maintenance is running, failed, or was interrupted;
- HalfCloud's automatic patch setting and recent maintenance events.

An amber dot marks pending security updates, a required restart, or a problem checking the server. If Ubuntu needs a restart, instructions appear at the top of the popup.

Under **Automatic server updates**, choose an option and select **Save setting**:

- **Check only** (the default): HalfCloud checks daily and leaves installation to you.
- **Ubuntu security fixes only**: HalfCloud tries to install security fixes during its daily check.
- **All server updates overnight**: HalfCloud tries to install security fixes and other eligible package updates from trusted APT repositories configured on the server, including third-party repositories. Installation jobs start between **04:00 and 05:00 server time** and can finish after 05:00.

You can also ask the AI to read maintenance status or switch to security-only or check-only mode:

- `Does my VPS need security updates?`
- `Enable automatic OS security updates`
- `Disable automatic OS security updates`
- `Does the server need a reboot?`

The AI uses the same status and policy service. Changing the recurring policy in chat requires approval. Saving a setting applies to future runs. It does not immediately install packages or cancel an installation already in progress.

## What runs automatically

A systemd timer runs daily between **04:00 and 05:00 in the server's timezone**. Missed checks can run after reboot. In **All server updates overnight** mode, a late check only refreshes the update counts; installations wait for an overnight run. The first installation also queues an initial update check.

Each run refreshes APT package indexes. Automatic installations use Ubuntu's `unattended-upgrade` with a root-owned configuration. Security-only mode restricts installation to Ubuntu security origins, including ESM security repositories when already available. HalfCloud does not provision Ubuntu Pro/ESM access.

Package holds, APT preferences, repository access, dependency constraints, and unattended-upgrade exclusions can leave updates pending. Check the remaining counts after a successful run.

**OS packages can restart host services and interrupt applications.** HalfCloud does not automatically reboot, upgrade Ubuntu to another release, remove unused packages, or update App container images. Plan a manual reboot using SSH or your VPS provider when required. App and HalfCloud release updates remain separate operations.

Existing Ubuntu or provider-managed automatic updates operate independently and may run on a different schedule. The maintenance installer installs `unattended-upgrades` and its dependencies; distro package defaults still apply. HalfCloud's update configuration is used only by its own worker.

## On-demand disk cleanup

Ask **“What is using disk space?”** for a read-only breakdown, or **“Free as much disk space as possible”** to review a cleanup in chat. Directory totals include subdirectories and Docker layers can be shared. Compare available bytes on each filesystem before and after cleanup for the actual change.

The approval lists the selected categories. Maximum cleanup can rotate and vacuum the system journal, erase numbered system log archives (including authentication and package logs) and systemd crash dumps, clear APT and HalfCloud npm downloads, and prune unused Docker build cache and images. Diagnostic history is permanently lost. Ask for **“caches only”** to keep logs and images. Cleanup does not remove installed packages, Apps, repositories, backups or volumes. Unused volumes may contain irreplaceable data and require separate, explicit requests. Host cleanup is skipped while the daily job holds the maintenance lock.

## Architecture and history

The control plane stays unprivileged. A separate root-owned socket service accepts status requests, one of the fixed automatic update modes, disk usage queries and fixed host cleanup categories over `/run/halfcloud-maintenance.sock`. The socket is accessible to `halfcloudrunner`, and the service additionally verifies the connecting process's UID. It accepts no shell commands, package names, file paths, firewall rules, or reboot requests.

The daily worker uses fixed commands and arguments, and shares a metadata lock with the socket service. Scripts and patch configuration live in `/usr/local/lib/halfcloud-maintenance`, owned by root. Policy, last successful counts, and the most recent 50 job/policy events live in `/var/lib/halfcloud-maintenance`, readable only by root. The dashboard displays the latest 15 events. Package-manager output stays in host logs rather than entering chat.

## Install, update, and remove

New installations include the maintenance service. Existing installations gain it by running the [HalfCloud updater](install-uninstall-update.md#update). Local development without the host service shows **Unavailable**; application management remains usable.

The updater refreshes root-owned maintenance files from its separate root-owned source extraction and preserves the saved policy and history. The uninstaller disables scheduling, waits for any active maintenance job to finish, and removes the helper, units, socket, and private maintenance state. Ubuntu package tools and native update policy remain installed; shared system journal and APT/dpkg logs are retained.

## Diagnose maintenance

```bash
systemctl status halfcloud-maintenance.socket halfcloud-maintenance.service
systemctl status halfcloud-maintenance-job.timer halfcloud-maintenance-job.service
systemctl list-timers halfcloud-maintenance-job.timer
sudo journalctl -u halfcloud-maintenance-job
```

For an explicit administrator-triggered retry, run `sudo systemctl start halfcloud-maintenance-job.service`. This refreshes indexes and follows the selected installation mode and its time restrictions.

Failures preserve the last successful timestamp and counts and add an error. An interrupted job is detected from its durable start event and worker lock. Routine patching reduces exposure to known OS vulnerabilities; it does not assess firewall/SSH policy, provision backups, scan applications, guarantee security, or provide external notifications.
