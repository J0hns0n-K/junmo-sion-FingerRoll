# AI-authored website device agent, RAM-only. Never exports images/templates.
# decode_ack is injected from pico_sensor_probe.py by the local bridge.
import json
try:
    decode_ack
except NameError:
    from pico_sensor_probe import decode_ack


class DeviceError(Exception):
    pass


class FingerSensor:
    ALLOWED = {0x13: 4, 0x0f: 0, 0x1d: 0, 0x1f: 1, 0x01: 0,
               0x02: 1, 0x05: 0, 0x06: 3, 0x04: 5, 0x0c: 4}

    def __init__(self, uart, clock):
        self.uart, self.clock = uart, clock
        self.capacity = 0
        self.latched = True

    def tx(self, command, args=b''):
        if command not in self.ALLOWED or len(args) != self.ALLOWED[command]:
            raise DeviceError('forbidden_command')
        if command == 0x02 and args not in (b'\x01', b'\x02'):
            raise DeviceError('invalid_buffer')
        if command == 0x0c and args[-2:] != b'\x00\x01':
            raise DeviceError('single_delete_only')
        drain_started = self.clock.ticks_ms()
        while self.uart.any():
            self.uart.read(64)
            if self.clock.ticks_diff(self.clock.ticks_ms(), drain_started) > 200:
                raise DeviceError('drain_timeout')
        payload = bytes([command]) + args
        body = b'\x01\x00' + bytes([len(payload) + 2]) + payload
        check = sum(body) & 65535
        packet = b'\xef\x01\xff\xff\xff\xff' + body + bytes([check >> 8, check & 255])
        if self.uart.write(packet) != len(packet):
            raise DeviceError('write_incomplete')
        data, start = bytearray(), self.clock.ticks_ms()
        while self.clock.ticks_diff(self.clock.ticks_ms(), start) < 1800:
            chunk = self.uart.read(64)
            if chunk:
                data.extend(chunk)
                if len(data) > 73:
                    raise DeviceError('reply_size')
                if len(data) >= 9:
                    size = 9 + ((data[7] << 8) | data[8])
                    if size < 12 or size > 73 or len(data) > size:
                        raise DeviceError('reply_size')
                    if len(data) == size:
                        try:
                            return decode_ack(bytes(data))
                        except ValueError:
                            raise DeviceError('invalid_ack')
            self.clock.sleep_ms(10)
        raise DeviceError('sensor_timeout')

    def ok(self, command, args=b'', size=1):
        result = self.tx(command, args)
        if len(result) != size or result[0] != 0:
            raise DeviceError('sensor_command_%02x' % command)
        return result

    def inventory(self):
        self.ok(0x13, bytes(4))
        config = self.ok(0x0f, size=17)
        self.capacity = (config[5] << 8) | config[6]
        if self.capacity < 2 or self.capacity > 2048:
            raise DeviceError('capacity_unsupported')
        count = self.ok(0x1d, size=3)
        occupied = set()
        for page in range((self.capacity + 255) // 256):
            bits = self.ok(0x1f, bytes([page]), size=33)
            for index in range(32):
                for bit in range(8):
                    if bits[index + 1] & (1 << bit):
                        slot = page * 256 + index * 8 + bit
                        if slot >= self.capacity:
                            raise DeviceError('inventory_invalid')
                        occupied.add(slot)
        if len(occupied) != ((count[1] << 8) | count[2]):
            raise DeviceError('inventory_disagrees')
        return sorted(occupied)

    def validate_slot(self, slot):
        if type(slot) is not int or slot < 1 or slot >= self.capacity:
            raise DeviceError('invalid_slot')

    def delete(self, slot):
        before = self.inventory()
        self.validate_slot(slot)
        if slot in before:
            self.ok(0x0c, bytes([slot >> 8, slot & 255, 0, 1]))
        after = self.inventory()
        if slot in after:
            raise DeviceError('delete_not_confirmed')
        if set(after) != set(before) - {slot}:
            raise DeviceError('inventory_changed')
        return {'deleted': True, 'slots': after}

    def image(self):
        response = self.tx(0x01)
        if len(response) != 1 or response[0] not in (0, 2):
            raise DeviceError('image_failed')
        return response[0] == 0

    def scan(self):
        if not self.image():
            self.latched = False
            return {'kind': 'ready'}
        if self.latched:
            return {'kind': 'held'}
        self.latched = True
        self.ok(0x02, b'\x01')
        response = self.tx(0x04, bytes([1, 0, 0, self.capacity >> 8, self.capacity & 255]))
        if len(response) == 1 and response[0] == 9:
            return {'kind': 'unknown'}
        if len(response) != 5:
            raise DeviceError('search_reply')
        if response[0] == 9:
            return {'kind': 'unknown'}
        if response[0] != 0:
            raise DeviceError('search_failed')
        return {'kind': 'match', 'slot': (response[1] << 8) | response[2]}

    def enroll(self, slot, progress, check_cancel):
        initial = self.inventory()
        self.validate_slot(slot)
        if slot in initial:
            raise DeviceError('slot_occupied')
        attempted = False
        complete = False
        def wait(present, stage):
            progress(stage)
            start = self.clock.ticks_ms()
            while self.clock.ticks_diff(self.clock.ticks_ms(), start) < 90000:
                check_cancel()
                if self.image() == present:
                    return
                self.clock.sleep_ms(120)
            raise DeviceError('finger_timeout')
        try:
            wait(False, 'remove_first')
            wait(True, 'place_first')
            self.ok(0x02, b'\x01')
            wait(False, 'remove_second')
            wait(True, 'place_second')
            self.ok(0x02, b'\x02')
            self.ok(0x05)
            check_cancel()
            if self.inventory() != initial:
                raise DeviceError('inventory_changed')
            attempted = True
            self.ok(0x06, bytes([1, slot >> 8, slot & 255]))
            after = self.inventory()
            if set(after) != set(initial) | {slot}:
                raise DeviceError('store_not_confirmed')
            check_cancel()
            complete = True
            self.latched = True
            return {'stored': True, 'slot': slot, 'slots': after}
        except BaseException as error:
            if attempted:
                try:
                    self.delete(slot)
                except BaseException:
                    raise DeviceError('cleanup_not_confirmed')
            if isinstance(error, DeviceError):
                raise
            raise DeviceError('operation_interrupted')
        finally:
            if not complete:
                self.latched = True


def main():
    import sys, select, time
    from machine import UART, Pin, unique_id
    import binascii
    uart = UART(0, baudrate=57600, bits=8, parity=None, stop=1,
                tx=Pin(0), rx=Pin(1), timeout=20, timeout_char=5, rxbuf=256)
    sensor = FingerSensor(uart, time)
    poll = select.poll()
    poll.register(sys.stdin, select.POLLIN)
    buffer = ''
    last_host = time.ticks_ms()
    cancelled = False
    closing = False
    def send(value):
        print(json.dumps(value))
    def read_message(timeout=0):
        nonlocal buffer, last_host
        while poll.poll(timeout):
            char = sys.stdin.read(1)
            if not char:
                raise DeviceError('host_disconnected')
            buffer += char
            if len(buffer) > 2048:
                buffer = ''
                raise DeviceError('request_limit')
            if char == '\n':
                line, buffer = buffer, ''
                value = json.loads(line)
                if not isinstance(value, dict) or not isinstance(value.get('id'), str):
                    raise DeviceError('invalid_request')
                last_host = time.ticks_ms()
                return value
            timeout = 0
        return None
    def check_cancel():
        nonlocal cancelled
        if time.ticks_diff(time.ticks_ms(), last_host) > 12000:
            raise DeviceError('host_timeout')
        request = read_message()
        if request:
            if request.get('op') == 'cancel':
                cancelled = True
                send({'id': request['id'], 'result': {'cancelled': True}})
            elif request.get('op') == 'ping':
                send({'id': request['id'], 'result': {'alive': True}})
            else:
                send({'id': request['id'], 'error': 'device_busy'})
        if cancelled:
            raise DeviceError('cancelled')
    try:
        time.sleep_ms(1000)
        slots = sensor.inventory()
        send({'event': 'ready', 'deviceKey': binascii.hexlify(unique_id()).decode(),
              'capacity': sensor.capacity, 'slots': slots, 'version': 1})
        while not closing:
            request = read_message(100)
            if request is None:
                if time.ticks_diff(time.ticks_ms(), last_host) > 12000:
                    break
                continue
            request_id = request['id']
            try:
                if set(request) - {'id', 'op', 'slot'}:
                    raise DeviceError('unknown_fields')
                op = request.get('op')
                if op == 'ping': result = {'alive': True}
                elif op == 'inventory': result = {'slots': sensor.inventory(), 'capacity': sensor.capacity}
                elif op == 'scan': result = sensor.scan()
                elif op == 'delete': result = sensor.delete(request.get('slot'))
                elif op == 'enroll':
                    cancelled = False
                    result = sensor.enroll(request.get('slot'),
                        lambda stage: send({'event': 'progress', 'id': request_id, 'stage': stage}), check_cancel)
                elif op == 'cancel': result = {'cancelled': False}
                elif op == 'shutdown':
                    closing = True
                    result = {'closed': True}
                else: raise DeviceError('unknown_operation')
                send({'id': request_id, 'result': result})
            except BaseException as error:
                send({'id': request_id, 'error': str(error) if isinstance(error, DeviceError) else 'operation_failed'})
    finally:
        uart.deinit()
        Pin(0, Pin.IN)
        Pin(1, Pin.IN)
