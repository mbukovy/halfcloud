#!/usr/bin/python3
"""Root-owned Ubuntu maintenance worker. No user-selected commands or paths."""
import datetime
import fcntl
import json
import os
from pathlib import Path
import pwd
import runpy
import socket
import struct
import subprocess
import sys

STATE = Path('/var/lib/halfcloud-maintenance')
CONFIG = '/usr/local/lib/halfcloud-maintenance/security.conf'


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


def status():
    snapshot = load('status.json', {'checkedAt': None, 'pendingUpdates': None, 'securityUpdates': None, 'error': None})
    with (STATE / 'job.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            running = False
        except BlockingIOError:
            running = True
    history = load('history.json', [])
    last_job = next((entry for entry in history if entry['action'] in ('refresh', 'security-patches')), None)
    if not running and last_job and last_job['result'] == 'started':
        snapshot['error'] = 'Maintenance was interrupted. Check journalctl -u halfcloud-maintenance-job.'
    return {
        **snapshot,
        'available': True,
        'automaticSecurityUpdates': load('policy.json', {'enabled': False})['enabled'],
        'rebootRequired': Path('/run/reboot-required').exists(),
        'running': running,
        'history': history,
    }


def handle(request):
    if request == {'operation': 'status'}:
        return transaction(status)
    if (isinstance(request, dict) and set(request) == {'operation', 'enabled'}
            and request['operation'] == 'setPolicy' and type(request['enabled']) is bool):
        def change():
            save('policy.json', {'enabled': request['enabled']})
            event('automatic-security-updates', 'enabled' if request['enabled'] else 'disabled')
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


def run_daily():
    with (STATE / 'job.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        action = 'refresh'
        transaction(lambda: event(action, 'started'))
        try:
            command(['/usr/bin/apt-get', '-o', 'APT::Update::Error-Mode=any',
                     '-o', 'DPkg::Lock::Timeout=300', 'update'])
            enabled = transaction(lambda: load('policy.json', {'enabled': False})['enabled'])
            if enabled:
                action = 'security-patches'
                transaction(lambda: event(action, 'started'))
                command(['/usr/bin/python3', '-I', '/usr/local/lib/halfcloud-maintenance/maintenance.py', '--patches'])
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
                result = handle(json.loads(data))
                connection.sendall(json.dumps(result).encode() + b'\n')
            except (ValueError, OSError, KeyError, TypeError):
                try:
                    connection.sendall(b'{"error":"Maintenance request failed"}\n')
                except OSError:
                    pass


if __name__ == '__main__':
    if os.geteuid() != 0:
        raise RuntimeError('Root-owned service required')
    if sys.argv[1:] == ['--daily']:
        run_daily()
    elif sys.argv[1:] == ['--patches']:
        # Initialize apt first, then override policy after all host configuration.
        import apt
        import apt_pkg
        apt_pkg.read_config_file(apt_pkg.config, CONFIG)
        sys.argv = ['/usr/bin/unattended-upgrade']
        runpy.run_path('/usr/bin/unattended-upgrade', run_name='__main__')
    elif sys.argv[1:] == []:
        serve()
    else:
        raise ValueError('Unsupported mode')
