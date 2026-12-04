// AI-operated UI fixture server. Separated from the empty real runtime database.
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { koreanContext } from '../src/attendance-rules.mjs';
import { startLiveServer } from '../src/live-server.mjs';
const folder = new URL('../local/live-site-01/browser/', import.meta.url);
await mkdir(folder, { recursive: true });
const day = koreanContext(Date.now()).attendanceDate;
let seedTime = Date.parse(day + 'T18:24:00+09:00');
let emitUnknownOnce = process.argv.includes('--unknown-once'); // Synthetic UI notice check only.
const transport = {
    ready: null, slots: [],
    async connect() { return this.ready = { deviceKey: 'aaaaaaaa22222222', capacity: 16, slots: [...this.slots] }; },
    async disconnect() { this.ready = null; },
    async rpc(op, { slot } = {}, progress) {
        if (op === 'inventory') return { slots: [...this.slots], capacity: 16 };
        if (op === 'enroll') { progress?.('place_first'); await new Promise(resolve => setTimeout(resolve, 800)); progress?.('place_second'); await new Promise(resolve => setTimeout(resolve, 800)); this.slots.push(slot); return { stored: true, slot, slots: [...this.slots] }; }
        if (op === 'delete') { this.slots = this.slots.filter(n => n !== slot); return { deleted: true, slots: [...this.slots] }; }
        if (op === 'scan') { if (emitUnknownOnce) { emitUnknownOnce = false; return { kind: 'unknown' }; } return { kind: 'ready' }; }
        return {};
    },
};
const previewPort = Number(process.argv[2] ?? 4321);
if (!Number.isInteger(previewPort) || previewPort < 4321 || previewPort > 4329) throw new Error('Invalid verification port');
const app = await startLiveServer({ databasePath: fileURLToPath(new URL(randomUUID() + '.sqlite', folder)), port: previewPort,
    now: () => seedTime ?? Date.now(), transport, verificationOnly: true });
app.store.setupAdmin('Synthetic-fixture-password-2026');
app.store.savePolicy({ responsibleRole: '검증용 담당 역할', retentionDays: 30, approvalConfirmed: true, separateConsent: true,
    alternativeAttendance: true, restrictedAccess: true, deletionProcedure: true }, 'QA_OPERATOR');
for (const id of ['QA001', 'QA002', 'QA003']) app.store.addPerson(id, { QA001: '검증용 정상 출석', QA002: '검증용 지각 검토', QA003: '검증용 미확인' }[id], 'QA_OPERATOR');
app.store.checkIn('QA001', 'QA_OPERATOR', 'staff_confirmed');
seedTime += 120000; app.store.checkIn('QA002', 'QA_OPERATOR', 'staff_confirmed');
seedTime = null;
console.log(JSON.stringify({ url: app.url, verificationOnly: true, syntheticStudentsOnly: true }));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await app.close(); });
