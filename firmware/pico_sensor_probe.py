# AI-authored bench diagnostic, executed in RAM over USB; not an attendance app.
# Protocol reference: Adafruit Fingerprint Sensor Library (verifyPassword,
# getParameters, packet framing). This is a separate implementation.
# Only 0x13 (factory-default password verification) and 0x0F (parameter read).
# No image, template, enrolment, search, deletion or configuration-write commands.
import json


def decode_ack(frame):
    if len(frame) < 12 or frame[:6] != b'\xef\x01\xff\xff\xff\xff':
        raise ValueError('header_or_address')
    length = (frame[7] << 8) | frame[8]
    if frame[6] != 7 or length < 3 or length > 64 or len(frame) != 9 + length:
        raise ValueError('type_or_length')
    expected = (frame[-2] << 8) | frame[-1]
    if (sum(frame[6:-2]) & 65535) != expected:
        raise ValueError('checksum')
    return frame[9:-2]


def self_test():
    valid = b'\xef\x01\xff\xff\xff\xff\x07\x00\x03\x00\x00\x0a'
    assert decode_ack(valid) == b'\x00'
    bad = [valid[:-1], valid[:-1] + b'\x0b', b'\x00' + valid[1:],
           valid[:6] + b'\x01' + valid[7:], valid[:7] + b'\x00\x41' + valid[9:]]
    for frame in bad:
        try:
            decode_ack(frame)
        except ValueError:
            continue
        raise AssertionError('invalid ACK accepted')
    return 1 + len(bad)


def request(uart, command):
    import time
    # Command allowlist prevents this diagnostic from becoming a general bridge.
    if command == 0x13:
        payload = b'\x13\x00\x00\x00\x00'
    elif command == 0x0f:
        payload = b'\x0f'
    else:
        raise ValueError('command_not_allowed')
    while uart.any():
        uart.read()
    body = b'\x01\x00' + bytes([len(payload) + 2]) + payload
    checksum = sum(body) & 65535
    packet = b'\xef\x01\xff\xff\xff\xff' + body + bytes([checksum >> 8, checksum & 255])
    if uart.write(packet) != len(packet):
        return {'outcome': 'write_incomplete'}
    started = time.ticks_ms()
    received = bytearray()
    discarded = 0
    invalid = 0
    while time.ticks_diff(time.ticks_ms(), started) < 1800:
        chunk = uart.read(64)
        if chunk:
            received.extend(chunk)
            if len(received) > 512:
                return {'outcome': 'receive_limit', 'received_bytes': len(received)}
            while len(received) >= 9:
                if received[:2] != b'\xef\x01':
                    del received[0]
                    discarded += 1
                    continue
                length = (received[7] << 8) | received[8]
                if length < 3 or length > 64:
                    del received[0]
                    invalid += 1
                    continue
                size = 9 + length
                if len(received) < size:
                    break
                frame = bytes(received[:size])
                try:
                    data = decode_ack(frame)
                except ValueError:
                    del received[0]
                    invalid += 1
                    continue
                # Parameter data and device addresses are intentionally not printed.
                return {'outcome': 'valid_ack', 'confirmation': data[0],
                        'payload_bytes': len(data), 'discarded_bytes': discarded,
                        'invalid_frames': invalid}
        time.sleep_ms(10)
    return {'outcome': 'timeout', 'pending_bytes': len(received),
            'discarded_bytes': discarded, 'invalid_frames': invalid}


def main():
    from machine import UART, Pin
    import time
    result = {'operator': 'AI assistant', 'baud': 57600, 'tx_gpio': 0, 'rx_gpio': 1,
              'self_tests_passed': self_test(), 'sensor_communication_passed': False}
    uart = None
    try:
        uart = UART(0, baudrate=57600, bits=8, parity=None, stop=1,
                    tx=Pin(0), rx=Pin(1), timeout=20, timeout_char=5, rxbuf=256)
        time.sleep_ms(1000)
        verification = request(uart, 0x13)
        result['verification'] = verification
        if verification.get('outcome') == 'valid_ack' and verification.get('confirmation') == 0:
            parameters = request(uart, 0x0f)
            result['parameters'] = parameters
            result['sensor_communication_passed'] = (
                parameters.get('outcome') == 'valid_ack' and
                parameters.get('confirmation') == 0 and
                parameters.get('payload_bytes') == 17)
    except Exception as error:
        result['error_type'] = type(error).__name__
    finally:
        if uart is not None:
            uart.deinit()
        # Leave the bench GPIOs as inputs after the diagnostic.
        Pin(0, Pin.IN)
        Pin(1, Pin.IN)
    print('FR_SENSOR_RESULT=' + json.dumps(result))
    print('FR_SENSOR_DONE')


if __name__ == '__main__':
    main()
