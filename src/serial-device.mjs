// AI-authored Windows USB relay. RPC results contain status/slots only, never templates.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile);
export class SerialDevice {
    child; ready; pending = new Map(); heartbeat; connecting = false;
    async ports() {
        const { stdout } = await exec('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command',
            "@(Get-CimInstance Win32_SerialPort | Where-Object {$_.PNPDeviceID -match 'VID_2E8A'} | ForEach-Object {$_.DeviceID}) | ConvertTo-Json -Compress"],
            { windowsHide: true, timeout: 30000, maxBuffer: 8192 });
        const value = stdout.trim() ? JSON.parse(stdout) : [];
        return (Array.isArray(value) ? value : [value]).filter(port => /^COM\d+$/.test(port));
    }
    async connect() {
        if (this.child || this.connecting) throw new Error('device_busy');
        this.connecting = true;
        try {
            const ports = await this.ports();
            if (ports.length !== 1) throw new Error(ports.length ? 'multiple_devices' : 'device_not_found');
            this.ready = await new Promise((resolve, reject) => {
                const child = this.child = spawn('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File',
                    fileURLToPath(new URL('../scripts/device-bridge.ps1', import.meta.url)), '-Port', ports[0]], { windowsHide: true });
                let buffer = '', settled = false;
                const timer = setTimeout(() => { reject(new Error('device_connect_timeout')); child.stdin.end(); }, 45000);
                child.stdout.on('data', chunk => {
                    buffer += chunk.toString('utf8');
                    if (buffer.length > 65536) { child.stdin.end(); return; }
                    while (buffer.includes('\n')) {
                        const at = buffer.indexOf('\n'), line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
                        let value; try { value = JSON.parse(line); } catch { continue; }
                        if (value.event === 'ready' && !settled) {
                            if (!/^[0-9a-f]{8,64}$/.test(value.deviceKey) || !Number.isInteger(value.capacity) || value.capacity < 2 || value.capacity > 2048 ||
                                !Array.isArray(value.slots) || value.slots.some(n => !Number.isInteger(n) || n < 0 || n >= value.capacity)) {
                                reject(new Error('device_invalid_reply')); child.stdin.end(); continue;
                            }
                            settled = true; clearTimeout(timer); resolve(value);
                        } else if (value.event === 'bridgeError') {
                            if (!settled) { clearTimeout(timer); reject(new Error('device_connection_failed')); }
                        } else if (value.id && this.pending.has(value.id)) {
                            const call = this.pending.get(value.id);
                            if (value.event === 'progress') { call.progress?.(value.stage); continue; }
                            clearTimeout(call.timer); this.pending.delete(value.id);
                            value.error ? call.reject(new Error(value.error)) : call.resolve(value.result);
                        }
                    }
                });
                // Native stderr is intentionally not persisted: it can contain local paths.
                child.stderr.resume();
                child.on('error', error => { clearTimeout(timer); reject(error); });
                child.on('close', () => {
                    clearTimeout(timer);
                    if (!settled) reject(new Error('device_connection_failed'));
                    this.ready = null; this.child = null; clearInterval(this.heartbeat);
                    for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(new Error('device_disconnected')); }
                    this.pending.clear();
                });
            });
            this.heartbeat = setInterval(() => { this.rpc('ping', {}, undefined, 5000).catch(() => {}); }, 2000);
            this.heartbeat.unref();
            return this.ready;
        } finally { this.connecting = false; }
    }
    rpc(op, args = {}, progress, timeout = op === 'enroll' ? 420000 : 15000) {
        if (!this.ready || !this.child?.stdin.writable) return Promise.reject(new Error('device_disconnected'));
        const id = randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('device_reply_timeout')); }, timeout);
            this.pending.set(id, { resolve, reject, progress, timer });
            this.child.stdin.write(JSON.stringify({ id, op, ...args }) + '\n', error => {
                if (error) { clearTimeout(timer); this.pending.delete(id); reject(new Error('device_disconnected')); }
            });
        });
    }
    async disconnect() {
        clearInterval(this.heartbeat);
        if (this.ready) { try { await this.rpc('shutdown', {}, undefined, 5000); } catch {} }
        this.child?.stdin.end(); this.ready = null;
    }
}
