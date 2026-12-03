# AI-authored, single-person temporary bench trial. No attendance integration.
# Adafruit UART command documentation is reference material, not student work.
# decode_ack is injected from the preserved read-only probe by the RAM launcher.
import json
try:
    decode_ack
except NameError:
    from pico_sensor_probe import decode_ack


class TrialError(Exception):
    pass


class Sensor:
    READS = {0x13: 4, 0x0f: 0, 0x1d: 0, 0x1f: 1}
    TRIAL = {0x01: 0, 0x02: 1, 0x05: 0, 0x06: 3, 0x04: 5, 0x0c: 4}

    def __init__(self, uart, clock, trial=False):
        self.uart = uart
        self.clock = clock
        self.trial = trial
        self.reserved = False
        self.store_attempted = False

    def command(self, command, args=b''):
        allowed = dict(self.READS)
        if self.trial:
            allowed.update(self.TRIAL)
        if command not in allowed or len(args) != allowed[command]:
            raise TrialError('command_not_allowed')
        # Only slot 1, only a previously empty library, never whole-library erase.
        if command in (0x06, 0x04, 0x0c) and not self.reserved:
            raise TrialError('slot_not_reserved')
        required = {0x06: b'\x01\x00\x01', 0x04: b'\x01\x00\x01\x00\x01',
                    0x0c: b'\x00\x01\x00\x01'}
        if command in required and args != required[command]:
            raise TrialError('wrong_slot_or_range')
        if command == 0x0c and not self.store_attempted:
            raise TrialError('no_owned_store_attempt')
        if command == 0x02 and args not in (b'\x01', b'\x02'):
            raise TrialError('wrong_buffer')
        payload = bytes([command]) + args
        body = b'\x01\x00' + bytes([len(payload) + 2]) + payload
        checksum = sum(body) & 65535
        packet = b'\xef\x01\xff\xff\xff\xff' + body + bytes([checksum >> 8, checksum & 255])
        # Mark before writing: an acknowledgement can be lost after flash commit.
        if command == 0x06:
            self.store_attempted = True
        deadline = self.clock.ticks_ms()
        while self.uart.any():
            self.uart.read(64)
            if self.clock.ticks_diff(self.clock.ticks_ms(), deadline) > 200:
                raise TrialError('input_drain_limit')
        if self.uart.write(packet) != len(packet):
            raise TrialError('incomplete_write')
        started = self.clock.ticks_ms()
        data = bytearray()
        while self.clock.ticks_diff(self.clock.ticks_ms(), started) < 1800:
            chunk = self.uart.read(64)
            if chunk:
                data.extend(chunk)
                if len(data) > 128:
                    raise TrialError('reply_limit')
                if len(data) >= 9:
                    size = 9 + ((data[7] << 8) | data[8])
                    if size < 12 or size > 73:
                        raise TrialError('reply_length')
                    if len(data) == size:
                        try:
                            return decode_ack(bytes(data))
                        except ValueError:
                            raise TrialError('invalid_ack')
                    if len(data) > size:
                        raise TrialError('extra_reply_bytes')
            self.clock.sleep_ms(10)
        raise TrialError('reply_timeout')

    def ok(self, command, args=b'', length=1):
        data = self.command(command, args)
        if len(data) != length or data[0] != 0:
            raise TrialError('command_failed_%02x' % command)
        return data

    def inventory(self):
        parameters = self.ok(0x0f, length=17)
        capacity = (parameters[5] << 8) | parameters[6]
        if capacity < 2 or capacity > 2048:
            raise TrialError('unsupported_capacity')
        count_data = self.ok(0x1d, length=3)
        count = (count_data[1] << 8) | count_data[2]
        occupied = set()
        for page in range((capacity + 255) // 256):
            index = self.ok(0x1f, bytes([page]), length=33)
            for byte_index in range(32):
                for bit in range(8):
                    slot = page * 256 + byte_index * 8 + bit
                    if index[byte_index + 1] & (1 << bit):
                        if slot >= capacity:
                            raise TrialError('index_out_of_range')
                        occupied.add(slot)
        if len(occupied) != count:
            raise TrialError('inventory_disagrees')
        return occupied


def preflight(sensor):
    sensor.ok(0x13, b'\x00\x00\x00\x00')
    if sensor.inventory():
        raise TrialError('library_not_empty_no_capture_or_overwrite')
    sensor.reserved = True
    return {'library_empty': True, 'index_read_supported': True, 'candidate_slot': 1}


def wait_finger(sensor, present, emit, stage, timeout_ms=45000):
    emit(stage)
    started = sensor.clock.ticks_ms()
    while sensor.clock.ticks_diff(sensor.clock.ticks_ms(), started) < timeout_ms:
        data = sensor.command(0x01)
        if len(data) != 1:
            raise TrialError('image_ack_length')
        if present and data[0] == 0:
            return
        if not present and data[0] == 2:
            return
        if data[0] not in (0, 2):
            raise TrialError('image_failed')
        sensor.clock.sleep_ms(150)
    raise TrialError('finger_wait_timeout_' + stage.lower())


def run_trial(sensor, emit):
    result = {'registered_temporarily': False, 'matched': False,
              'store_attempted': False, 'logical_deletion_confirmed': False}
    try:
        preflight(sensor)
        emit('PREFLIGHT_EMPTY_CONFIRMED')
        wait_finger(sensor, False, emit, 'REMOVE_BEFORE_START')
        wait_finger(sensor, True, emit, 'PLACE_FIRST', timeout_ms=90000)
        sensor.ok(0x02, b'\x01')
        wait_finger(sensor, False, emit, 'REMOVE_AFTER_FIRST')
        wait_finger(sensor, True, emit, 'PLACE_SECOND')
        sensor.ok(0x02, b'\x02')
        sensor.ok(0x05)
        # Recheck immediately before writing; refuse a changed inventory.
        if sensor.inventory():
            raise TrialError('library_changed_before_store')
        sensor.ok(0x06, b'\x01\x00\x01')
        if sensor.inventory() != {1}:
            raise TrialError('store_not_confirmed')
        result['registered_temporarily'] = True
        emit('REGISTERED_TEMPORARILY')
        wait_finger(sensor, False, emit, 'REMOVE_BEFORE_VERIFY')
        wait_finger(sensor, True, emit, 'PLACE_VERIFY')
        sensor.ok(0x02, b'\x01')
        match = sensor.command(0x04, b'\x01\x00\x01\x00\x01')
        if len(match) == 5 and match[0] == 0 and match[1:3] == b'\x00\x01':
            result['matched'] = True
        else:
            raise TrialError('match_not_confirmed')
    except BaseException as error:
        result['error'] = str(error) if isinstance(error, TrialError) else type(error).__name__
    finally:
        result['store_attempted'] = sensor.store_attempted
        if sensor.store_attempted:
            # A disconnected progress stream must never prevent cleanup.
            try:
                emit('DELETING_TRIAL_SLOT')
            except BaseException:
                pass
            try:
                sensor.ok(0x0c, b'\x00\x01\x00\x01')
                result['logical_deletion_confirmed'] = 1 not in sensor.inventory()
                if not result['logical_deletion_confirmed']:
                    result['cleanup_error'] = 'slot_still_occupied'
            except BaseException as error:
                result['cleanup_error'] = str(error) if isinstance(error, TrialError) else type(error).__name__
            try:
                emit('DELETED' if result['logical_deletion_confirmed'] else 'DELETION_NOT_CONFIRMED')
            except BaseException:
                pass
    return result


def main(mode='preflight'):
    from machine import UART, Pin
    import time
    if mode not in ('preflight', 'trial'):
        raise TrialError('invalid_mode')
    uart = UART(0, baudrate=57600, bits=8, parity=None, stop=1,
                tx=Pin(0), rx=Pin(1), timeout=20, timeout_char=5, rxbuf=256)
    def emit(stage):
        print('FR_TRIAL_EVENT=' + stage)
    try:
        time.sleep_ms(1000)
        sensor = Sensor(uart, time, trial=(mode == 'trial'))
        if mode == 'trial':
            result = run_trial(sensor, emit)
        else:
            try:
                result = preflight(sensor)
            except Exception as error:
                result = {'preflight_passed': False, 'error': str(error) if isinstance(error, TrialError) else type(error).__name__}
        print('FR_TRIAL_RESULT=' + json.dumps(result))
        print('FR_TRIAL_DONE')
    finally:
        uart.deinit()
        Pin(0, Pin.IN)
        Pin(1, Pin.IN)
