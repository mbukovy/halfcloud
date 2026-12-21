#!/usr/bin/python3
"""Root-owned Ubuntu maintenance worker. No user-selected commands or paths."""
import datetime
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import socket
import stat
import struct
import subprocess
import sys
import threading

STATE = Path('/var/lib/halfcloud-maintenance')
CONFIG = '/usr/local/lib/halfcloud-maintenance/security.conf'
UPDATE_MODES = ('off', 'security', 'all')
JOB_ACTIONS = ('refresh', 'security-patches', 'server-updates')


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def load(name, default):
    try:
        return json.loads((STATE / name).read_text())
    except FileNotFoundError:
        return default


def save(name, value):
    temporary = STATE / (name + '.tmp')
    temporary.write_text(json.dumps(value))
    temporary.chmod(0o600)
    temporary.replace(STATE / name)


def transaction(operation):
    with (STATE / 'state.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return operation()


def event(action, result):
    history = load('history.json', [])
    save('history.json', ([{'at': now(), 'action': action, 'result': result}] + history)[:50])


def update_mode():
    policy = load('policy.json', {})
    return policy.get('mode', 'security' if policy.get('enabled') else 'off')


def status():
    snapshot = load('status.json', {'checkedAt': None, 'pendingUpdates': None, 'securityUpdates': None, 'error': None})
    with (STATE / 'job.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            running = False
        except BlockingIOError:
            running = True
    history = load('history.json', [])
    last_job = next((entry for entry in history if entry['action'] in JOB_ACTIONS), None)
    if not running and last_job and last_job['result'] == 'started':
        snapshot['error'] = 'Maintenance was interrupted. Check journalctl -u halfcloud-maintenance-job.'
    mode = update_mode()
    return {
        **snapshot,
        'available': True,
        'automaticSecurityUpdates': mode != 'off',
        'automaticUpdateMode': mode,
        'rebootRequired': Path('/run/reboot-required').exists(),
        'running': running,
        'history': history,
    }


LOG_ARCHIVES = re.compile(r'(?:syslog|auth\.log|kern\.log|daemon\.log|messages|dpkg\.log|ufw\.log|cloud-init(?:-output)?\.log|alternatives\.log)\.\d+(?:\.gz)?')
ARCHIVES = {
    'rotatedLogs': [('/var/log', LOG_ARCHIVES), ('/var/log/apt', re.compile(r'(?:history|term)\.log\.\d+(?:\.gz)?'))],
    'coreDumps': [('/var/lib/systemd/coredump', re.compile(r'core\..+'))],
}
CLEAN_COMMANDS = {
    'journal': ['/usr/bin/journalctl', '--rotate', '--vacuum-size=1'],
    'aptCache': ['/usr/bin/apt-get', 'clean'],
}


def archives(category, remove=False):
    total = 0
    for directory, pattern in ARCHIVES[category]:
        try:
            fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            continue
        try:
            with os.scandir(fd) as files:
                for item in files:
                    if not pattern.fullmatch(item.name):
                        continue
                    try:
                        info = item.stat(follow_symlinks=False)
                        if stat.S_ISREG(info.st_mode):
                            if remove:
                                os.unlink(item.name, dir_fd=fd)
                            total += info.st_blocks * 512
                    except FileNotFoundError:
                        continue
        finally:
            os.close(fd)
    return total


def disk_usage():
    # Fixed paths only. Parent totals overlap their children; never return filenames.
    paths = ['/var/log', '/var/log/journal', '/run/log/journal', '/var/cache',
             '/var/cache/apt/archives', '/var/lib', '/usr', '/opt', '/srv']
    sizes = {path: None for path in paths}
    try:
        result = subprocess.run(['/usr/bin/du', '-sx', '-B1', '--count-links', *paths],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        for line in result.stdout.decode().splitlines():
            size, path = line.split('\t', 1)
            if path in sizes:
                sizes[path] = int(size)
    except (OSError, subprocess.TimeoutExpired):
        pass
    candidates = {'aptCache': sizes['/var/cache/apt/archives'],
                  'journal': sum(sizes[p] or 0 for p in paths if p.endswith('/journal')) or None}
    for category in ARCHIVES:
        try:
            candidates[category] = archives(category)
        except OSError:
            candidates[category] = None
    return {'directoryBytes': sizes, 'categoryBytes': candidates}


def clean_disk(categories):
    results = {}
    with (STATE / 'job.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'results': {category: 'maintenance busy' for category in categories}}
        for category in categories:
            try:
                if category in CLEAN_COMMANDS:
                    subprocess.run(CLEAN_COMMANDS[category], check=True, timeout=40)
                else:
                    archives(category, remove=True)
                results[category] = 'completed'
            except (OSError, subprocess.SubprocessError):
                results[category] = 'failed'
        transaction(lambda: event('disk-cleanup', ', '.join(f'{k}: {v}' for k, v in results.items())))
    return {'results': results}


def handle(request):
    if request == {'operation': 'diskUsage'}:
        return disk_usage()
    if (isinstance(request, dict) and set(request) == {'operation', 'categories'}
            and request['operation'] == 'cleanDisk' and isinstance(request['categories'], list)):
        categories = request['categories']
        if (categories and all(isinstance(c, str) and (c in ARCHIVES or c in CLEAN_COMMANDS) for c in categories)
                and len(set(categories)) == len(categories)):
            return clean_disk(categories)
    if request == {'operation': 'status'}:
        return transaction(status)
    if isinstance(request, dict) and request.get('operation') == 'setPolicy':
        if set(request) == {'operation', 'enabled'} and type(request['enabled']) is bool:
            mode = 'security' if request['enabled'] else 'off'
        elif set(request) == {'operation', 'mode'} and request['mode'] in UPDATE_MODES:
            mode = request['mode']
        else:
            raise ValueError('Invalid update policy')

        def change():
            save('policy.json', {'enabled': mode != 'off', 'mode': mode})
            event('automatic-update-mode', mode)
            return status()

        return transaction(change)
    raise ValueError('Unsupported maintenance request')


def pending_updates():
    import apt
    import apt_pkg
    cache = apt.Cache()
    total = security = 0
    for package in cache:
        if not package.is_installed or not package.is_upgradable:
            continue
        total += 1
        # Include a security version even if a newer candidate is in -updates.
        if any(apt_pkg.version_compare(version.version, package.installed.version) > 0
               and any(origin.origin in ('Ubuntu', 'UbuntuESM', 'UbuntuESMApps')
                       and origin.archive.endswith('-security') for origin in version.origins)
               for version in package.versions):
            security += 1
    return total, security


def command(arguments):
    # Package scripts can restart services. Output stays in the root system journal.
    subprocess.run(arguments, check=True, timeout=7200, env={
        'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root',
        'DEBIAN_FRONTEND': 'noninteractive', 'LC_ALL': 'C',
    })


def in_overnight_window():
    return datetime.datetime.now().hour == 4


def run_daily():
    with (STATE / 'job.lock').open('a') as lock:
        # systemd serializes daily runs. Wait for a short cleanup instead of missing today's patches.
        fcntl.flock(lock, fcntl.LOCK_EX)
        action = 'refresh'
        transaction(lambda: event(action, 'started'))
        try:
            command(['/usr/bin/apt-get', '-o', 'APT::Update::Error-Mode=any',
                     '-o', 'DPkg::Lock::Timeout=300', 'update'])
            mode = transaction(update_mode)
            if mode == 'security' or (mode == 'all' and in_overnight_window()):
                action = 'server-updates' if mode == 'all' else 'security-patches'
                transaction(lambda: event(action, 'started'))
                patch_mode = '--all-updates' if mode == 'all' else '--patches'
                command(['/usr/bin/python3', '-I', '/usr/local/lib/halfcloud-maintenance/maintenance.py', patch_mode])
            total, security = pending_updates()
            def complete():
                save('status.json', {'checkedAt': now(), 'pendingUpdates': total,
                                     'securityUpdates': security, 'error': None})
                event(action, 'succeeded')
            transaction(complete)
        except Exception:
            def failed():
                previous = load('status.json', {'checkedAt': None, 'pendingUpdates': None, 'securityUpdates': None})
                save('status.json', {**previous, 'error': 'Maintenance failed. Check journalctl -u halfcloud-maintenance-job.'})
                event(action, 'failed')
            transaction(failed)
            raise


disk_slot = threading.BoundedSemaphore(1)


def serve_disk(connection, request):
    try:
        with connection:
            connection.sendall(json.dumps(handle(request)).encode() + b'\n')
    except (ValueError, OSError, TypeError):
        pass
    finally:
        disk_slot.release()


def serve():
    if os.environ.get('LISTEN_PID') != str(os.getpid()) or os.environ.get('LISTEN_FDS') != '1':
        raise RuntimeError('Systemd socket activation required')
    listener = socket.socket(fileno=3)
    allowed_uid = pwd.getpwnam('halfcloudrunner').pw_uid
    while True:
        connection, _ = listener.accept()
        with connection:
            connection.settimeout(3)
            try:
                _, uid, _ = struct.unpack('3i', connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                if uid != allowed_uid:
                    raise ValueError('Unauthorized maintenance client')
                data = b''
                while b'\n' not in data and len(data) <= 4096:
                    chunk = connection.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                if len(data) > 4096 or not data.endswith(b'\n') or data.count(b'\n') != 1:
                    raise ValueError('Invalid maintenance request')
                request = json.loads(data)
                if isinstance(request, dict) and request.get('operation') in ('diskUsage', 'cleanDisk'):
                    # Keep status and policy requests responsive during long scans.
                    if not disk_slot.acquire(blocking=False):
                        connection.sendall(b'{"error":"Disk maintenance busy"}\n')
                        continue
                    threading.Thread(target=serve_disk, args=(connection.dup(), request)).start()
                    continue
                result = handle(request)
                connection.sendall(json.dumps(result).encode() + b'\n')
            except (ValueError, OSError, KeyError, TypeError):
                try:
                    connection.sendall(b'{"error":"Maintenance request failed"}\n')
                except OSError:
                    pass


def configure_patches(all_updates):
    # Initialize apt first, then override policy after all host configuration.
    import apt
    import apt_pkg
    apt_pkg.read_config_file(apt_pkg.config, CONFIG)
    if all_updates:
        apt_pkg.config.set('Unattended-Upgrade::Origins-Pattern::', 'origin=*')
        apt_pkg.config.set('APT::Get::AllowUnauthenticated', 'false')


if __name__ == '__main__':
    if os.geteuid() != 0:
        raise RuntimeError('Root-owned service required')
    if sys.argv[1:] == ['--daily']:
        run_daily()
    elif sys.argv[1:] in (['--patches'], ['--all-updates']):
        configure_patches(sys.argv[1] == '--all-updates')
        sys.argv = ['/usr/bin/unattended-upgrade']
        runpy.run_path('/usr/bin/unattended-upgrade', run_name='__main__')
    elif sys.argv[1:] == []:
        serve()
    else:
        raise ValueError('Unsupported mode')
