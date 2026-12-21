import importlib.util
from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('maintenance', Path(__file__).parents[1] / 'host/maintenance.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class MaintenanceTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.state = patch.object(worker, 'STATE', Path(self.directory.name))
        self.state.start()

    def tearDown(self):
        self.state.stop()
        self.directory.cleanup()

    def test_disk_operations_reject_unknown_targets_before_any_deletion(self):
        with patch.object(worker, 'clean_disk') as clean:
            for request in [{'operation': 'diskUsage', 'path': '/'},
                            {'operation': 'cleanDisk', 'categories': ['journal', '/tmp']},
                            {'operation': 'cleanDisk', 'categories': ['journal'], 'command': 'reboot'},
                            {'operation': 'cleanDisk', 'categories': ['journal', 'journal']},
                            {'operation': 'cleanDisk', 'categories': []}]:
                with self.assertRaises(ValueError):
                    worker.handle(request)
            clean.assert_not_called()

    def test_log_analysis_and_cleanup_preserve_live_logs_symlinks_and_other_files(self):
        root = worker.STATE
        for name in ['syslog', 'syslog.1', 'auth.log.2.gz', 'backup.1.gz', 'syslog.1.keep']:
            (root / name).write_bytes(b'x' * 4096)
        (root / 'kern.log.1').symlink_to(root / 'syslog')
        (root / 'messages.1').mkdir()
        with patch.object(worker, 'ARCHIVES', {'rotatedLogs': [(root, worker.LOG_ARCHIVES)]}), \
                patch.object(worker.subprocess, 'run', return_value=worker.subprocess.CompletedProcess([], 0, b'8192\t/var/log\n')):
            report = worker.handle({'operation': 'diskUsage'})
            self.assertEqual(report['directoryBytes']['/var/log'], 8192)
            self.assertTrue((root / 'syslog.1').exists())
            self.assertEqual(report['categoryBytes']['rotatedLogs'], sum((root / f).stat().st_blocks * 512 for f in ['syslog.1', 'auth.log.2.gz']))
            worker.handle({'operation': 'cleanDisk', 'categories': ['rotatedLogs']})
        self.assertFalse((root / 'syslog.1').exists())
        self.assertFalse((root / 'auth.log.2.gz').exists())
        for name in ['syslog', 'kern.log.1', 'messages.1', 'backup.1.gz', 'syslog.1.keep']:
            self.assertTrue((root / name).exists())

    def test_disk_cleanup_respects_job_lock_and_reports_partial_failure(self):
        request = {'operation': 'cleanDisk', 'categories': ['journal', 'aptCache']}
        with patch.object(worker.subprocess, 'run', side_effect=[OSError(), None]) as run:
            with (worker.STATE / 'job.lock').open('a') as lock:
                worker.fcntl.flock(lock, worker.fcntl.LOCK_EX)
                self.assertEqual(worker.handle(request)['results']['journal'], 'maintenance busy')
                run.assert_not_called()
            self.assertEqual(worker.handle(request)['results'], {'journal': 'failed', 'aptCache': 'completed'})
            self.assertEqual(run.call_args.args[0], ['/usr/bin/apt-get', 'clean'])
        self.assertEqual(worker.status()['history'][0]['action'], 'disk-cleanup')

    def test_policy_is_opt_in_and_requests_cannot_select_commands(self):
        self.assertEqual(worker.handle({'operation': 'status'})['automaticUpdateMode'], 'off')
        for request in [{'operation': 'setPolicy', 'enabled': 'true'},
                        {'operation': 'setPolicy', 'enabled': True, 'command': 'reboot'},
                        {'operation': 'setPolicy', 'mode': 'reboot'},
                        {'operation': 'setPolicy', 'mode': 'all', 'repository': 'example.org'},
                        {'operation': 'status', 'path': '/etc/shadow'},
                        {'operation': 'reboot'}, [], None]:
            with self.assertRaises(ValueError):
                worker.handle(request)
        self.assertTrue(worker.handle({'operation': 'setPolicy', 'enabled': True})['automaticSecurityUpdates'])
        self.assertEqual((worker.STATE / 'policy.json').stat().st_mode & 0o777, 0o600)

    def test_disabled_policy_only_refreshes_and_records_counts(self):
        with patch.object(worker, 'command') as command, patch.object(worker, 'pending_updates', return_value=(4, 2)):
            worker.run_daily()
        self.assertEqual(command.call_count, 1)
        self.assertEqual(command.call_args.args[0][-1], 'update')
        result = worker.handle({'operation': 'status'})
        self.assertEqual(result['securityUpdates'], 2)
        self.assertIsNotNone(result['checkedAt'])
        self.assertEqual(result['history'][0]['result'], 'succeeded')

    def test_enabled_policy_invokes_only_fixed_security_worker(self):
        worker.save('policy.json', {'enabled': True})
        self.assertEqual(worker.status()['automaticUpdateMode'], 'security')
        with patch.object(worker, 'command') as command, patch.object(worker, 'pending_updates', return_value=(0, 0)):
            worker.run_daily()
        self.assertEqual(command.call_count, 2)
        self.assertEqual(command.call_args.args[0], ['/usr/bin/python3', '-I', '/usr/local/lib/halfcloud-maintenance/maintenance.py', '--patches'])

    def test_all_updates_only_install_inside_overnight_window(self):
        result = worker.handle({'operation': 'setPolicy', 'mode': 'all'})
        self.assertEqual(result['automaticUpdateMode'], 'all')
        self.assertTrue(result['automaticSecurityUpdates'])
        for hour, minute, install in [(3, 59, False), (4, 0, True), (4, 59, True), (5, 0, False)]:
            with self.subTest(hour=hour, minute=minute), \
                    patch.object(worker.datetime, 'datetime') as clock, \
                    patch.object(worker, 'command') as command, \
                    patch.object(worker, 'pending_updates', return_value=(3, 1)):
                clock.now.return_value = datetime(2026, 1, 1, hour, minute)
                worker.run_daily()
                if install:
                    self.assertEqual(command.call_count, 2)
                    self.assertEqual(command.call_args.args[0][-1], '--all-updates')
                    self.assertEqual(worker.status()['history'][0]['action'], 'server-updates')
                else:
                    self.assertEqual(command.call_count, 1)
                    self.assertEqual(command.call_args.args[0][-1], 'update')
                    self.assertEqual(worker.status()['history'][0]['action'], 'refresh')

    def test_failure_preserves_last_success_and_reports_failure(self):
        with patch.object(worker, 'command'), patch.object(worker, 'pending_updates', return_value=(3, 1)):
            worker.run_daily()
        previous = worker.handle({'operation': 'status'})
        with patch.object(worker, 'command', side_effect=RuntimeError('secret output')):
            with self.assertRaises(RuntimeError):
                worker.run_daily()
        result = worker.handle({'operation': 'status'})
        self.assertEqual(result['checkedAt'], previous['checkedAt'])
        self.assertEqual(result['securityUpdates'], 1)
        self.assertEqual(result['history'][0]['result'], 'failed')
        self.assertNotIn('secret output', result['error'])

    def test_interrupted_job_is_not_reported_as_success(self):
        worker.transaction(lambda: worker.event('server-updates', 'started'))
        self.assertIn('interrupted', worker.handle({'operation': 'status'})['error'])

    def test_update_config_limits_origins_by_mode_and_prevents_reboots(self):
        try:
            import apt
            import apt_pkg
        except ImportError:
            self.skipTest('python3-apt not installed on development host')
        apt_pkg.config.set('Unattended-Upgrade::Automatic-Reboot', 'true')
        apt_pkg.config.set('Unattended-Upgrade::Allowed-Origins::', 'Ubuntu:jammy-updates')
        apt_pkg.config.set('Unattended-Upgrade::Origins-Pattern::', 'origin=*')
        apt_pkg.config.set('APT::Get::AllowUnauthenticated', 'true')
        with patch.object(worker, 'CONFIG', str(Path(__file__).parents[1] / 'host/security.conf')):
            worker.configure_patches(False)
            origins = apt_pkg.config.value_list('Unattended-Upgrade::Allowed-Origins')
            self.assertEqual(len(origins), 3)
            self.assertTrue(all(origin.endswith('-security') for origin in origins))
            self.assertEqual(apt_pkg.config.value_list('Unattended-Upgrade::Origins-Pattern'), [])
            worker.configure_patches(True)
            self.assertEqual(apt_pkg.config.value_list('Unattended-Upgrade::Origins-Pattern'), ['origin=*'])
            self.assertFalse(apt_pkg.config.find_b('APT::Get::AllowUnauthenticated'))
            self.assertFalse(apt_pkg.config.find_b('Unattended-Upgrade::Automatic-Reboot'))
            self.assertFalse(apt_pkg.config.find_b('Unattended-Upgrade::Remove-Unused-Dependencies'))


if __name__ == '__main__':
    unittest.main()
