// AI-authored read-only handshake test. Never requests image capture/enrolment.
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { SerialDevice } from '../src/serial-device.mjs';
const directory = new URL('../local/live-site-01/', import.meta.url);
await mkdir(directory, { recursive: true });
const record = { operator: 'AI assistant', startedAtUtc: new Date().toISOString(),
    sourceRevisionBeforeChange: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim(),
    sourceSha256: {}, commands: ['RAM agent startup with inventory', 'ping', 'inventory', 'shutdown'], noCaptureRequested: true };
for (const path of ['src/serial-device.mjs', 'scripts/device-bridge.ps1', 'firmware/device_agent.py', 'firmware/pico_sensor_probe.py']) {
    record.sourceSha256[path] = createHash('sha256').update(await readFile(new URL('../' + path, import.meta.url))).digest('hex');
}
const device = new SerialDevice();
try {
    record.ready = await device.connect(); record.ping = await device.rpc('ping'); record.inventory = await device.rpc('inventory');
    if (!record.ping.alive || !Array.isArray(record.inventory.slots)) throw new Error('Unexpected reply');
    record.passed = true;
} catch (error) { record.passed = false; record.error = error.message; process.exitCode = 1; }
finally {
    await device.disconnect(); record.completedAtUtc = new Date().toISOString();
    const name = 'device-readonly-' + record.startedAtUtc.replaceAll(/[:.]/g, '-') + '.json';
    await writeFile(new URL(name, directory), JSON.stringify(record, null, 2) + '\n');
}
console.log(JSON.stringify({ passed: record.passed, noCaptureRequested: true, inventoryReadable: Array.isArray(record.inventory?.slots) }));
