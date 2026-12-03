"""AI-authored synthetic safety tests; never opens a real serial port."""
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'firmware'))
from pico_personal_trial import Sensor, TrialError, preflight, run_trial


class Clock:
    def __init__(self):
        self.now = 0
    def ticks_ms(self):
        self.now += 10
        return self.now
    def ticks_diff(self, a, b):
        return a - b
    def sleep_ms(self, ms):
        self.now += ms


class Wire:
    def __init__(self, replies=None):
        self.replies = list(replies or [])
        self.received = b''
        self.sent = []
    def any(self):
        return len(self.received)
    def read(self, size=64):
        data, self.received = self.received[:size], self.received[size:]
        return data
    def write(self, packet):
        self.sent.append(packet)
        if self.replies:
            payload = self.replies.pop(0)
            body = b'\x07\x00' + bytes([len(payload) + 2]) + payload
            checksum = sum(body)
            self.received = b'\xef\x01\xff\xff\xff\xff' + body + bytes([checksum >> 8, checksum & 255])
        return len(packet)


class FakeSensor:
    def __init__(self, occupied=None, failure=None, deletion_failure=False):
        self.clock = Clock()
        self.occupied = set(occupied or [])
        self.failure = failure
        self.deletion_failure = deletion_failure
        self.reserved = False
        self.store_attempted = False
        self.commands = []
        self.images = iter([2, 0, 2, 0, 2, 0])
    def inventory(self):
        return set(self.occupied)
    def command(self, command, args=b''):
        self.commands.append((command, args))
        if command == 0x06:
            self.store_attempted = True
            self.occupied.add(1)
        if command == self.failure:
            raise TrialError('synthetic_failure')
        if command == 0x0c:
            if self.deletion_failure:
                raise TrialError('synthetic_delete_failure')
            self.occupied.discard(1)
        if command == 0x01:
            return bytes([next(self.images)])
        if command == 0x04:
            return b'\x00\x00\x01\x00\x50'
        return b'\x00'
    def ok(self, command, args=b'', length=1):
        data = self.command(command, args)
        if len(data) != length or data[0] != 0:
            raise TrialError('synthetic_bad_ack')
        return data


class PersonalTrialTests(unittest.TestCase):
    def test_preflight_has_no_capture_or_mutating_commands(self):
        parameters = b'\x00' + bytes(4) + b'\x00\xa2' + bytes(10)
        wire = Wire([b'\x00', parameters, b'\x00\x00\x00', b'\x00' + bytes(32)])
        result = preflight(Sensor(wire, Clock()))
        self.assertTrue(result['library_empty'])
        self.assertEqual([p[9] for p in wire.sent], [0x13, 0x0f, 0x1d, 0x1f])

    def test_readonly_mode_refuses_capture_store_and_delete(self):
        wire = Wire()
        sensor = Sensor(wire, Clock())
        for command, args in [(1, b''), (6, b'\x01\x00\x01'), (12, b'\x00\x01\x00\x01')]:
            with self.assertRaises(TrialError):
                sensor.command(command, args)
        self.assertEqual(wire.sent, [])

    def test_export_configuration_and_whole_erase_are_never_allowed(self):
        wire = Wire()
        sensor = Sensor(wire, Clock(), trial=True)
        for command in [0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0d, 0x0e, 0x12, 0x15]:
            with self.assertRaises(TrialError):
                sensor.command(command)
        self.assertEqual(wire.sent, [])

    def test_existing_templates_prevent_capture_and_all_writes(self):
        sensor = FakeSensor({7})
        result = run_trial(sensor, lambda _: None)
        self.assertIn('library_not_empty', result['error'])
        self.assertEqual(sensor.commands, [(0x13, bytes(4))])
        self.assertEqual(sensor.occupied, {7})

    def test_store_requires_reserved_slot_and_only_slot_one(self):
        sensor = Sensor(Wire(), Clock(), trial=True)
        with self.assertRaises(TrialError):
            sensor.command(6, b'\x01\x00\x01')
        sensor.reserved = True
        with self.assertRaises(TrialError):
            sensor.command(6, b'\x01\x00\x02')
        self.assertFalse(sensor.store_attempted)

    def test_delete_requires_owned_attempt_and_single_slot(self):
        sensor = Sensor(Wire(), Clock(), trial=True)
        sensor.reserved = True
        with self.assertRaises(TrialError):
            sensor.command(12, b'\x00\x01\x00\x01')
        sensor.store_attempted = True
        with self.assertRaises(TrialError):
            sensor.command(12, b'\x00\x01\x00\x02')

    def test_happy_path_stores_matches_then_deletes(self):
        sensor = FakeSensor()
        stages = []
        result = run_trial(sensor, stages.append)
        self.assertTrue(result['registered_temporarily'])
        self.assertTrue(result['matched'])
        self.assertTrue(result['logical_deletion_confirmed'])
        self.assertEqual(sensor.occupied, set())
        self.assertEqual(stages[-1], 'DELETED')

    def test_failed_first_capture_never_stores_or_deletes(self):
        sensor = FakeSensor(failure=1)
        result = run_trial(sensor, lambda _: None)
        self.assertFalse(result['store_attempted'])
        self.assertNotIn(12, [cmd for cmd, _ in sensor.commands])

    def test_lost_store_ack_still_deletes_possible_commit(self):
        sensor = FakeSensor(failure=6)
        result = run_trial(sensor, lambda _: None)
        self.assertTrue(result['store_attempted'])
        self.assertTrue(result['logical_deletion_confirmed'])
        self.assertFalse(result['registered_temporarily'])

    def test_failed_verification_still_cleans_up(self):
        sensor = FakeSensor(failure=4)
        result = run_trial(sensor, lambda _: None)
        self.assertTrue(result['registered_temporarily'])
        self.assertFalse(result['matched'])
        self.assertTrue(result['logical_deletion_confirmed'])

    def test_deletion_failure_is_reported_not_assumed_success(self):
        sensor = FakeSensor(deletion_failure=True)
        result = run_trial(sensor, lambda _: None)
        self.assertFalse(result['logical_deletion_confirmed'])
        self.assertIn('cleanup_error', result)
        self.assertEqual(sensor.occupied, {1})

    def test_no_uart_response_times_out(self):
        sensor = Sensor(Wire(), Clock())
        with self.assertRaisesRegex(TrialError, 'reply_timeout'):
            sensor.command(0x13, bytes(4))

    def test_disagreeing_template_count_and_index_prevent_reservation(self):
        parameters = b'\x00' + bytes(4) + b'\x00\xa2' + bytes(10)
        wire = Wire([b'\x00', parameters, b'\x00\x00\x01', b'\x00' + bytes(32)])
        sensor = Sensor(wire, Clock())
        with self.assertRaisesRegex(TrialError, 'inventory_disagrees'):
            preflight(sensor)
        self.assertFalse(sensor.reserved)

    def test_interruption_after_store_still_deletes(self):
        sensor = FakeSensor()
        def emit(stage):
            if stage == 'REGISTERED_TEMPORARILY':
                raise KeyboardInterrupt()
        result = run_trial(sensor, emit)
        self.assertEqual(result['error'], 'KeyboardInterrupt')
        self.assertTrue(result['logical_deletion_confirmed'])

    def test_disconnected_progress_output_cannot_skip_cleanup(self):
        sensor = FakeSensor()
        def emit(stage):
            if stage in ('REGISTERED_TEMPORARILY', 'DELETING_TRIAL_SLOT', 'DELETED'):
                raise OSError('synthetic disconnected output')
        result = run_trial(sensor, emit)
        self.assertEqual(result['error'], 'OSError')
        self.assertTrue(result['logical_deletion_confirmed'])


if __name__ == '__main__':
    unittest.main()
