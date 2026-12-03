"""AI-authored agent safety checks; synthetic UART and capture responses only."""
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'firmware'))
from device_agent import FingerSensor, DeviceError
from personal_trial_test import Clock, Wire


class LogicSensor(FingerSensor):
    def __init__(self, occupied=(), failure=None, cleanup_failure=False):
        self.clock = Clock()
        self.capacity = 16
        self.slots = set(occupied)
        self.latched = True
        self.failure = failure
        self.cleanup_failure = cleanup_failure
        self.commands = []
        self.images = iter([False, True, False, True])
    def inventory(self):
        return sorted(self.slots)
    def image(self):
        return next(self.images)
    def tx(self, command, args=b''):
        self.commands.append((command, args))
        if command == 0x06:
            self.slots.add((args[1] << 8) | args[2])
        if command == self.failure:
            raise DeviceError('synthetic_failure')
        if command == 0x0c:
            if self.cleanup_failure:
                raise DeviceError('synthetic_delete_failure')
            self.slots.discard((args[0] << 8) | args[1])
        if command == 0x04:
            return b'\x00\x00\x01\x00\x64'
        return b'\x00'


class AgentTests(unittest.TestCase):
    def test_existing_slot_is_never_overwritten(self):
        sensor = LogicSensor([1])
        with self.assertRaisesRegex(DeviceError, 'slot_occupied'):
            sensor.enroll(1, lambda _: None, lambda: None)
        self.assertEqual(sensor.commands, [])

    def test_enrollment_preserves_other_records_and_retains_only_the_new_owned_record(self):
        sensor = LogicSensor([2, 7])
        result = sensor.enroll(1, lambda _: None, lambda: None)
        self.assertTrue(result['stored'])
        self.assertEqual(sensor.slots, {1, 2, 7})
        self.assertNotIn(12, [cmd for cmd, _ in sensor.commands])

    def test_lost_store_ack_cleans_only_new_slot(self):
        sensor = LogicSensor([2], failure=6)
        with self.assertRaisesRegex(DeviceError, 'synthetic_failure'):
            sensor.enroll(1, lambda _: None, lambda: None)
        self.assertEqual(sensor.slots, {2})

    def test_cancel_before_store_does_not_mutate_existing_records(self):
        sensor = LogicSensor([2])
        def cancel():
            raise DeviceError('cancelled')
        with self.assertRaisesRegex(DeviceError, 'cancelled'):
            sensor.enroll(1, lambda _: None, cancel)
        self.assertEqual(sensor.slots, {2})
        self.assertEqual(sensor.commands, [])

    def test_cancellation_after_commit_attempt_still_cleans_up(self):
        sensor = LogicSensor([2])
        def cancel():
            if 1 in sensor.slots:
                raise DeviceError('cancelled')
        with self.assertRaisesRegex(DeviceError, 'cancelled'):
            sensor.enroll(1, lambda _: None, cancel)
        self.assertEqual(sensor.slots, {2})

    def test_failed_cleanup_is_explicit(self):
        sensor = LogicSensor([2], failure=6, cleanup_failure=True)
        with self.assertRaisesRegex(DeviceError, 'cleanup_not_confirmed'):
            sensor.enroll(1, lambda _: None, lambda: None)
        self.assertEqual(sensor.slots, {1, 2})

    def test_delete_checks_absence_and_preserves_unrelated_slots(self):
        sensor = LogicSensor([1, 2, 7])
        self.assertTrue(sensor.delete(1)['deleted'])
        self.assertEqual(sensor.slots, {2, 7})

    def test_deleting_an_already_absent_slot_does_not_send_delete(self):
        sensor = LogicSensor([2])
        sensor.delete(1)
        self.assertEqual(sensor.commands, [])

    def test_invalid_boolean_and_out_of_range_slots_fail_before_writes(self):
        sensor = LogicSensor([2])
        for slot in [True, 0, -1, 16, '1']:
            with self.assertRaises(DeviceError):
                sensor.enroll(slot, lambda _: None, lambda: None)
        self.assertEqual(sensor.commands, [])

    def test_exports_config_changes_and_whole_delete_are_forbidden(self):
        sensor = FingerSensor(Wire(), Clock())
        for command in [0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0d, 0x0e, 0x12]:
            with self.assertRaisesRegex(DeviceError, 'forbidden_command'):
                sensor.tx(command)
        with self.assertRaisesRegex(DeviceError, 'single_delete_only'):
            sensor.tx(0x0c, b'\x00\x01\x00\x02')

    def test_held_finger_requires_removal_before_a_new_scan(self):
        sensor = LogicSensor()
        sensor.images = iter([True, False, True, True])
        self.assertEqual(sensor.scan()['kind'], 'held')
        self.assertEqual(sensor.scan()['kind'], 'ready')
        self.assertEqual(sensor.scan(), {'kind': 'match', 'slot': 1})
        self.assertEqual(sensor.scan()['kind'], 'held')

    def test_nonresponsive_uart_has_a_bounded_timeout(self):
        sensor = FingerSensor(Wire(), Clock())
        with self.assertRaisesRegex(DeviceError, 'sensor_timeout'):
            sensor.tx(0x13, bytes(4))


if __name__ == '__main__':
    unittest.main()
