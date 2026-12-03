// AI-authored tests of the synthetic input boundary, using no hardware/people.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { startDemoServer } from '../src/demo-server.mjs';
import { submitSyntheticScan } from '../src/synthetic-scan-client.mjs';

async function fixture(t) {
    let ticks = 0;
    const app = await startDemoServer({ now: () => ticks });
    t.after(() => app.close());
    return { ...app, advance: ms => { ticks += ms; },
        state: async () => (await fetch(app.url + '/api/state')).json(),
        scan: studentId => submitSyntheticScan({ origin: app.url, studentId, expectedSessionId: app.sessionId }) };
}

test('external synthetic input reaches the roster and repeats preserve the first time/status', async t => {
    const f = await fixture(t);
    const first = await f.scan('S001');
    assert.equal(first.result.created, true);
    assert.equal(first.result.record.status, 'present');
    f.advance(120000);
    const repeat = await f.scan('S001');
    assert.equal(repeat.result.created, false);
    assert.deepEqual(repeat.result.record, first.result.record);
    assert.equal((await f.state()).summary.counts.recorded, 1);
});

test('late synthetic input needs review and missing scans remain unconfirmed', async t => {
    const f = await fixture(t); f.advance(120000);
    const reply = await f.scan('S002');
    assert.equal(reply.result.record.status, 'review_required');
    assert.equal(reply.summary.counts.unconfirmed, 3);
    assert.equal(reply.summary.counts.recorded, 1);
    assert.equal((await fetch(f.url + '/api/send')).status, 404);
});

test('the new input path preserves exact 18:25 versus one millisecond later', async t => {
    const f = await fixture(t); f.advance(60000);
    assert.equal((await f.scan('S001')).result.record.status, 'present');
    f.advance(1);
    assert.equal((await f.scan('S002')).result.record.status, 'review_required');
});

test('unknown IDs and caller-supplied times fail before any network request', async () => {
    let requests = 0;
    const options = { fetchImpl: () => { requests++; throw new Error('must not fetch'); } };
    for (const extra of [{ studentId: 'REAL001' }, { studentId: 'S001', recognizedAt: '2026-11-18T18:00:00+09:00' }]) {
        await assert.rejects(submitSyntheticScan({ origin: 'http://127.0.0.1:4318', ...extra }, options));
    }
    assert.equal(requests, 0);
});

test('external, credentialed, redirected and malformed targets cannot receive fixture input', async () => {
    let requests = 0;
    for (const origin of ['https://example.invalid', 'http://localhost:4318', 'http://127.0.0.1:65536',
        'http://user@127.0.0.1:4318', 'http://127.0.0.1:4318/path', 'http://127.0.0.1:4318?x=1']) {
        await assert.rejects(submitSyntheticScan({ origin, studentId: 'S001' }, {
            fetchImpl: () => { requests++; throw new Error('must not fetch'); },
        }));
    }
    await assert.rejects(submitSyntheticScan({ origin: 'http://127.0.0.1:4318', studentId: 'S001' }, {
        fetchImpl: (_url, options) => {
            assert.equal(options.redirect, 'error');
            throw new TypeError('redirect forbidden');
        },
    }), { code: 'REQUEST_NOT_CONFIRMED' });
    assert.equal(requests, 0);
});

test('a service without the synthetic marker cannot receive a scan', async () => {
    let requests = 0;
    await assert.rejects(submitSyntheticScan({ origin: 'http://127.0.0.1:4318', studentId: 'S001' }, {
        fetchImpl: async () => { requests++; return Response.json({ syntheticOnly: false }); },
    }), /입력을 보내지 않았습니다/);
    assert.equal(requests, 1);
});

test('a stale session is refused without silently acquiring a new session or retrying', async t => {
    const f = await fixture(t);
    const stale = '00000000-0000-0000-0000-000000000000';
    await assert.rejects(submitSyntheticScan({ origin: f.url, studentId: 'S001', expectedSessionId: stale }), { code: 'STALE_SESSION' });
    let requests = 0;
    await assert.rejects(submitSyntheticScan({ origin: f.url, studentId: 'S001' }, {
        fetchImpl: async (url, options) => {
            requests++;
            if (url.endsWith('/api/state')) return Response.json({ syntheticOnly: true, sessionId: stale });
            return fetch(url, options);
        },
    }), { code: 'STALE_SESSION', status: 409 });
    assert.equal(requests, 2);
    assert.equal((await f.state()).summary.counts.recorded, 0);
});

test('a lost acknowledgement is uncertain and never triggers an automatic rescan', async t => {
    const f = await fixture(t);
    let writes = 0;
    await assert.rejects(submitSyntheticScan({ origin: f.url, studentId: 'S001' }, {
        fetchImpl: async (url, options) => {
            const response = await fetch(url, options);
            if (options.method === 'POST') { writes++; await response.text(); throw new Error('lost reply'); }
            return response;
        },
    }), { code: 'REQUEST_NOT_CONFIRMED' });
    assert.equal(writes, 1);
    assert.equal((await f.state()).summary.counts.recorded, 1);
    assert.equal((await f.scan('S001')).result.created, false);
});

test('the command-line fixture reports a saved synthetic scan to the same roster', async t => {
    const f = await fixture(t);
    const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['scripts/simulate-scan.mjs', 'S003', f.url], {
            cwd: new URL('..', import.meta.url), windowsHide: true,
        });
        let stdout = '', stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', code => resolve({ code, stdout, stderr }));
    });
    assert.equal(result.code, 0, result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.syntheticOnly, true);
    assert.equal(reply.studentId, 'S003');
    assert.equal(reply.created, true);
    assert.equal((await f.state()).summary.counts.recorded, 1);
});
