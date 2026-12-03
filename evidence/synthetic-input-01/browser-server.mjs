// AI-authored reproducible synthetic preview; no serial, sensor or biometrics.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startSavedDemo } from '../../src/persistent-demo.mjs';
import { submitSyntheticScan } from '../../src/synthetic-scan-client.mjs';

const startedAtUtc = new Date().toISOString();
const app = await startSavedDemo({ port: 4319, fresh: true,
    directory: fileURLToPath(new URL('../../local/synthetic-input-01/preview/', import.meta.url)) });
try {
    const first = await submitSyntheticScan({ origin: app.url, studentId: 'S001', expectedSessionId: app.sessionId });
    assert.equal(first.result.created, true);
    assert.equal(first.result.record.status, 'present');
    const moved = await fetch(app.url + '/api/clock', { method: 'POST', headers: {
        Origin: app.url, 'Content-Type': 'application/json', 'X-FingerRoll-Demo': '1',
        'X-FingerRoll-Session': app.sessionId,
    }, body: JSON.stringify({ advanceSeconds: 120 }) });
    assert.equal(moved.status, 200);
    await moved.json();
    const repeat = await submitSyntheticScan({ origin: app.url, studentId: 'S001', expectedSessionId: app.sessionId });
    assert.equal(repeat.result.created, false);
    assert.deepEqual(repeat.result.record, first.result.record);
    const late = await submitSyntheticScan({ origin: app.url, studentId: 'S002', expectedSessionId: app.sessionId });
    assert.equal(late.result.record.status, 'review_required');
    assert.equal(late.summary.counts.recorded, 2);
    assert.equal(late.summary.counts.unconfirmed, 2);
    const report = { operator: 'AI assistant', startedAtUtc, completedAtUtc: new Date().toISOString(),
        syntheticOnly: true, url: app.url, first: first.result, repeat: repeat.result,
        afterLate: { result: late.result, summary: late.summary },
        limitations: ['Laptop fixture input, not Pico USB or sensor recognition',
            'Synthetic clock/date; no actual school attendance or messages'] };
    await writeFile(new URL('../../local/synthetic-input-01/scenario.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ url: app.url, syntheticOnly: true, scenarioPassed: true, recorded: 2, unconfirmed: 2 }));
} catch (error) { await app.close(); throw error; }
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
});
