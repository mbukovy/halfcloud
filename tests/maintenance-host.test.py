import importlib.util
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

    def test_policy_is_opt_in_and_requests_cannot_select_commands(self):
        self.assertFalse(worker.handle({'operation': 'status'})['automaticSecurityUpdates'])
        for request in [{'operation': 'setPolicy', 'enabled': 'true'},
                        {'operation': 'setPolicy', 'enabled': True, 'command': 'reboot'},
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
        worker.handle({'operation': 'setPolicy', 'enabled': True})
        with patch.object(worker, 'command') as command, patch.object(worker, 'pending_updates', return_value=(0, 0)):
            worker.run_daily()
        self.assertEqual(command.call_count, 2)
        self.assertEqual(command.call_args.args[0], ['/usr/bin/python3', '-I', '/usr/local/lib/halfcloud-maintenance/maintenance.py', '--patches'])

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
        worker.transaction(lambda: worker.event('security-patches', 'started'))
        self.assertIn('interrupted', worker.handle({'operation': 'status'})['error'])

    def test_security_config_overrides_broad_host_origins_and_reboots(self):
        try:
            import apt
            import apt_pkg
        except ImportError:
            self.skipTest('python3-apt not installed on development host')
        apt_pkg.config.set('Unattended-Upgrade::Automatic-Reboot', 'true')
        apt_pkg.config.set('Unattended-Upgrade::Allowed-Origins::', 'Ubuntu:jammy-updates')
        apt_pkg.config.set('Unattended-Upgrade::Origins-Pattern::', 'origin=*')
        apt_pkg.read_config_file(apt_pkg.config, str(Path(__file__).parents[1] / 'host/security.conf'))
        origins = apt_pkg.config.value_list('Unattended-Upgrade::Allowed-Origins')
        self.assertEqual(len(origins), 3)
        self.assertTrue(all(origin.endswith('-security') for origin in origins))
        self.assertEqual(apt_pkg.config.value_list('Unattended-Upgrade::Origins-Pattern'), [])
        self.assertFalse(apt_pkg.config.find_b('Unattended-Upgrade::Automatic-Reboot'))
        self.assertFalse(apt_pkg.config.find_b('Unattended-Upgrade::Remove-Unused-Dependencies'))


if __name__ == '__main__':
    unittest.main()
