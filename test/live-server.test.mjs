// AI-authored integration checks using temporary files and a fake transport only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { startLiveServer } from '../src/live-server.mjs';
import { DatabaseSync } from 'node:sqlite';
import { openLiveStore } from '../src/live-store.mjs';
import { request as httpRequest } from 'node:http';
// fetch normalizes Host; use an actual HTTP request when testing proxy Host validation.
async function wireFetch(url, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const request = httpRequest(url, { method, headers }, response => {
            const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('error', reject);
            response.on('end', () => {
                const resultHeaders = new Headers();
                for (const [key, values] of Object.entries(response.headers)) for (const value of Array.isArray(values) ? values : [values]) if (value !== undefined) resultHeaders.append(key, value);
                resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: resultHeaders }));
            });
        });
        request.on('error', reject); request.end(body);
    });
}
const fixturePassword = 'Synthetic-fixture-password-2026'; // Public test fixture, not a live credential.
const policy = { responsibleRole: '검증용 담당 역할', retentionDays: 30, approvalConfirmed: true, separateConsent: true,
    alternativeAttendance: true, restrictedAccess: true, deletionProcedure: true };
async function removeFixtureDirectory(folder) {
    const target = resolve(folder), temporaryRoot = resolve(tmpdir());
    if (dirname(target) !== temporaryRoot || !basename(target).startsWith('fingerroll-live-test-')) throw new Error('Unexpected cleanup target');
    await rm(target, { recursive: true, force: true });
}
export class FakeTransport {
    ready = null; slots = []; capacity = 16; calls = []; scanQueue = []; enrollmentError = false; deletionError = false; waitEnrollment = false; cancelEnroll;
    async connect() { return this.ready = { deviceKey: 'aaaaaaaa11111111', capacity: this.capacity, slots: [...this.slots] }; }
    async disconnect() { this.ready = null; }
    async rpc(op, args = {}, progress) {
        this.calls.push({ op, ...args });
        if (!this.ready) throw new Error('device_disconnected');
        if (op === 'inventory') return { slots: [...this.slots], capacity: this.capacity };
        if (op === 'enroll') {
            progress?.('place_first');
            if (this.waitEnrollment) return new Promise((resolve, reject) => { this.cancelEnroll = () => reject(new Error('cancelled')); });
            this.slots.push(args.slot);
            if (this.enrollmentError) throw new Error('device_reply_timeout');
            return { stored: true, slot: args.slot, slots: [...this.slots] };
        }
        if (op === 'delete') {
            if (this.deletionError) throw new Error('delete_not_confirmed');
            this.slots = this.slots.filter(s => s !== args.slot); return { deleted: true, slots: [...this.slots] };
        }
        if (op === 'cancel') { this.cancelEnroll?.(); return { cancelled: true }; }
        if (op === 'scan') return this.scanQueue.shift() ?? { kind: 'ready' };
        return {};
    }
}
async function fixture(t, { initialTime = '2026-12-03T18:24:00+09:00', setup = true } = {}) {
    const folder = await mkdtemp(join(tmpdir(), 'fingerroll-live-test-'));
    let time = Date.parse(initialTime);
    const transport = new FakeTransport();
    const app = await startLiveServer({ databasePath: join(folder, 'test.sqlite'), now: () => time, transport });
    t.after(async () => { await app.close(); await removeFixtureDirectory(folder); });
    let cookie = '', csrf = (await (await fetch(app.url + '/api/bootstrap')).json()).csrf;
    const post = async (path, body, headers = {}) => fetch(app.url + path, { method: 'POST', headers: { Origin: app.url,
        'Content-Type': 'application/json', 'X-FingerRoll-CSRF': csrf, Cookie: cookie, ...headers }, body: JSON.stringify(body) });
    const get = path => fetch(app.url + path, { headers: { Cookie: cookie } });
    async function login(path = '/api/setup') {
        csrf = (await (await get('/api/bootstrap')).json()).csrf;
        const response = await post(path, { password: fixturePassword });
        assert.equal(response.status, 200, await response.clone().text());
        cookie = response.headers.get('set-cookie').split(';')[0]; csrf = (await response.json()).csrf;
    }
    if (setup) { await login(); await post('/api/policy', policy); }
    return { ...app, folder, transport, post, get, login, sessionCookie: () => cookie, state: async date => (await get('/api/state' + (date ? '?date=' + date : ''))).json(),
        add: id => post('/api/people', { studentId: id, label: '검증용 ' + id }),
        setTime: value => { time = Date.parse(value); }, advance: ms => { time += ms; } };
}
async function until(work, condition, timeout = 2500) {
    const end = Date.now() + timeout;
    do { const value = await work(); if (condition(value)) return value; await new Promise(resolve => setTimeout(resolve, 30)); } while (Date.now() < end);
    throw new Error('Expected state was not reached');
}
async function enroll(f, id = 'T001') {
    await f.add(id); await f.post('/api/device/connect', {});
    const response = await f.post('/api/fingerprints/enroll', { studentId: id, consentConfirmed: true });
    assert.equal(response.status, 200, await response.clone().text());
    return until(f.state, s => s.device.job?.status !== 'running');
}
test('live UI has requested heading, no former tagline or virtual clock, and distinct red status', async t => {
    const f = await fixture(t);
    const html = await (await f.get('/')).text(), css = await (await f.get('/style.css')).text();
    assert.match(html, /<h1>출석체크<\/h1>/); assert.doesNotMatch(html, /오늘의 출석|하루 한 번, 첫 출석을 그대로|가상 시계/);
    assert.match(html, /대한민국 표준시 · 실시간/); assert.match(css, /status\.unconfirmed\{background:#fde8e6;color:#b52e38/);
});
test('operator setup and authenticated access protect roster, settings and device controls', async t => {
    const f = await fixture(t, { setup: false });
    assert.equal((await f.get('/api/state')).status, 401);
    assert.equal((await f.post('/api/device/connect', {})).status, 401);
    assert.equal((await f.post('/api/setup', { password: 'short' })).status, 400);
    await f.login(); assert.equal((await f.get('/api/state')).status, 200);
    assert.equal((await f.post('/api/setup', { password: fixturePassword })).status, 403);
});
test('missing/foreign origin and CSRF cannot mutate even with a valid login cookie', async t => {
    const f = await fixture(t);
    for (const headers of [{ Origin: 'https://example.invalid' }, { Origin: '' }, { 'X-FingerRoll-CSRF': '' }]) {
        assert.equal((await f.post('/api/people', { studentId: 'T001', label: '검증용' }, headers)).status, 403);
    }
    assert.equal((await f.state()).people.length, 0);
});
test('incomplete governance settings block adding people and receiving attendance', async t => {
    const f = await fixture(t, { setup: false }); await f.login();
    assert.equal((await f.add('T001')).status, 409);
    assert.equal((await f.post('/api/policy', { ...policy, alternativeAttendance: false })).status, 400);
});
test('server time creates the Korean date and rejects injected recognition time', async t => {
    const f = await fixture(t); await f.add('T001');
    assert.equal((await f.state()).today, '2026-12-03');
    assert.equal((await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed', recognizedAt: '2026-12-03T18:00:00+09:00' })).status, 400);
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    const first = (await f.state()).summary.rows[0];
    assert.equal(first.status, 'present'); f.advance(120000);
    await f.post('/api/manual', { studentId: 'T001', reason: 'sensor_unavailable' });
    assert.deepEqual((await f.state()).summary.rows[0], first);
});
test('18:25 equality stays on time; later records require review, and no scan is unconfirmed', async t => {
    const f = await fixture(t); await f.add('T001'); await f.add('T002'); await f.add('T003');
    f.setTime('2026-12-03T18:25:00+09:00'); await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    f.advance(1); await f.post('/api/manual', { studentId: 'T002', reason: 'staff_confirmed' });
    assert.deepEqual((await f.state()).summary.rows.map(r => r.status), ['present', 'review_required', 'unconfirmed']);
});
test('midnight creates a separate date while historical membership and first record stay intact', async t => {
    const f = await fixture(t); await f.add('T001'); await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    f.setTime('2026-12-04T00:00:00+09:00'); await f.add('T002');
    assert.equal((await f.state()).summary.rows.length, 2);
    assert.equal((await f.state('2026-12-03')).summary.rows.length, 1);
    assert.equal((await f.state()).journals.length, 2);
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    assert.equal((await f.state()).summary.counts.recorded, 1);
});
test('historical exception review is audited now and keeps original recognition time', async t => {
    const f = await fixture(t); await f.add('T001'); f.advance(120000);
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    const original = (await f.state()).summary.rows[0].firstRecognizedAt;
    f.setTime('2026-12-04T10:00:00+09:00');
    await f.login('/api/login');
    const reason = await (await f.post('/api/review', { attendanceDate: '2026-12-03', studentId: 'T001', action: 'confirm_reason', reasonCode: 'outing_return', expectedReviewId: 0 })).json();
    assert.equal((await f.post('/api/review', { attendanceDate: '2026-12-03', studentId: 'T001', action: 'waive_lateness', expectedReviewId: reason.result.reviewId })).status, 200);
    const row = (await f.state('2026-12-03')).summary.rows[0];
    assert.equal(row.status, 'excused'); assert.equal(row.firstRecognizedAt, original);
});
test('journal revision prevents deleting a day changed by another check-in', async t => {
    const f = await fixture(t); await f.add('T001'); const revision = (await f.state()).summary.revision;
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    assert.equal((await f.post('/api/journals', { date: '2026-12-03', revision, action: 'trash', confirmation: '2026-12-03' })).status, 409);
    assert.equal((await f.state()).summary.counts.recorded, 1);
});
test('trash freezes a date, restore preserves its first record, and the interface remains available', async t => {
    const f = await fixture(t); await f.add('T001'); await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    const original = (await f.state()).summary.rows[0]; let row = (await f.state()).selectedJournal;
    await f.post('/api/journals', { date: row.day, revision: row.revision, action: 'trash', confirmation: row.day });
    assert.equal((await f.state()).summary, null);
    assert.equal((await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' })).status, 409);
    row = (await f.state()).trash[0];
    await f.post('/api/journals', { date: row.day, revision: row.revision, action: 'restore', confirmation: row.day });
    assert.deepEqual((await f.state()).summary.rows[0], original);
});
test('permanent deletion removes day data and does not silently recreate a deleted day', async t => {
    const f = await fixture(t); await f.add('T001');
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    await f.post('/api/review', { attendanceDate: '2026-12-03', studentId: 'T001', action: 'confirm_reason', reasonCode: 'reported_reason', expectedReviewId: 0 });
    let row = (await f.state()).selectedJournal;
    await f.post('/api/journals', { date: row.day, revision: row.revision, action: 'trash', confirmation: row.day }); row = (await f.state()).trash[0];
    assert.equal((await f.post('/api/journals', { date: row.day, revision: row.revision, action: 'purge', confirmation: 'wrong' })).status, 400);
    await f.post('/api/journals', { date: row.day, revision: row.revision, action: 'purge', confirmation: row.day });
    assert.equal((await f.state()).selectedJournal.state, 'purged'); assert.equal((await f.state()).journals.length, 0);
    assert.deepEqual(f.store.history({ studentId: 'T001', attendanceDate: '2026-12-03' }), []);
    const disk = new DatabaseSync(join(f.folder, 'test.sqlite'), { readOnly: true });
    try { assert.equal(disk.prepare('SELECT count(*) AS n FROM daily_attendance WHERE attendance_date=?').get(row.day).n, 0); }
    finally { disk.close(); }
    f.setTime('2026-12-04T10:00:00+09:00'); await f.login('/api/login'); assert.equal((await f.state()).journals.length, 1);
});
test('enrollment is consent-gated and records an active mapping only after verified sensor storage', async t => {
    const f = await fixture(t); await f.add('T001'); await f.post('/api/device/connect', {});
    assert.equal((await f.post('/api/fingerprints/enroll', { studentId: 'T001', consentConfirmed: false })).status, 400);
    await f.post('/api/fingerprints/enroll', { studentId: 'T001', consentConfirmed: true });
    const state = await until(f.state, s => s.device.job?.status === 'done');
    assert.equal(state.people[0].fingerprint.state, 'active');
    assert.equal((await f.post('/api/people/deactivate', { studentId: 'T001' })).status, 409);
});
test('unmanaged sensor records are not overwritten or erased by enrollment', async t => {
    const f = await fixture(t); f.transport.slots = [2]; await f.add('T001'); await f.post('/api/device/connect', {});
    assert.equal((await f.post('/api/fingerprints/enroll', { studentId: 'T001', consentConfirmed: true })).status, 400);
    assert.equal(f.transport.calls.some(c => c.op === 'enroll' || c.op === 'delete'), false);
});
test('lost enrollment acknowledgement leaves a reconciliation record and cannot start attendance', async t => {
    const f = await fixture(t); f.transport.enrollmentError = true;
    const state = await enroll(f);
    assert.equal(state.device.job.status, 'failed'); assert.equal(state.people[0].fingerprint.state, 'reconcile');
    assert.equal((await f.post('/api/device/start', {})).status, 400);
    assert.equal(state.summary.counts.recorded, 0);
});
test('deletion must be confirmed on the sensor before removing the mapping', async t => {
    const f = await fixture(t); await enroll(f); f.transport.deletionError = true;
    await f.post('/api/fingerprints/delete', { studentId: 'T001', confirmation: 'T001' });
    let state = await until(f.state, s => s.device.job?.status === 'failed');
    assert.equal(state.people[0].fingerprint.state, 'delete_pending');
    f.transport.deletionError = false;
    await f.post('/api/fingerprints/delete', { studentId: 'T001', confirmation: 'T001' });
    state = await until(f.state, s => s.device.job?.status === 'done'); assert.equal(state.people[0].fingerprint, null);
});
test('cancelling enrollment waits for cleanup and never fabricates an active mapping', async t => {
    const f = await fixture(t); f.transport.waitEnrollment = true;
    await f.add('T001'); await f.post('/api/device/connect', {});
    await f.post('/api/fingerprints/enroll', { studentId: 'T001', consentConfirmed: true });
    await until(f.state, s => s.device.job?.stage === 'place_first');
    assert.equal((await f.post('/api/device/cancel', {})).status, 200);
    const state = await until(f.state, s => s.device.job?.status === 'failed');
    assert.equal(state.people[0].fingerprint, null);
});
test('device matches use server time; repeats keep first time and unknown matches do not mark absence', async t => {
    const f = await fixture(t); await enroll(f);
    f.transport.scanQueue.push({ kind: 'match', slot: 1 }); await f.post('/api/device/start', {});
    const first = await until(f.state, s => s.summary.counts.recorded === 1);
    f.advance(120000); f.transport.scanQueue.push({ kind: 'match', slot: 1 }, { kind: 'unknown' });
    await until(f.state, s => s.device.lastEvent?.kind === 'unknown');
    assert.equal((await f.state()).summary.rows[0].firstRecognizedAt, first.summary.rows[0].firstRecognizedAt);
    assert.equal((await f.state()).summary.rows[0].status, 'present');
});
test('logout invalidates the session', async t => {
    const f = await fixture(t); await f.post('/api/logout', {}); assert.equal((await f.get('/api/state')).status, 401);
});
test('session expiry requires a new login while stored attendance remains intact', async t => {
    const f = await fixture(t); await f.add('T001');
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    f.advance(8 * 3600000 + 1);
    assert.equal((await f.get('/api/state')).status, 401);
    await f.login('/api/login');
    assert.equal((await f.state('2026-12-03')).summary.counts.recorded, 1);
});
test('expired fingerprint retention removes only its mapped record on the connected device', async t => {
    const f = await fixture(t); await enroll(f); f.advance(31 * 86400000);
    await until(async () => f.store.mappings(), mappings => mappings.length === 0);
    assert.equal(f.transport.slots.length, 0);
    assert.equal(f.transport.calls.filter(c => c.op === 'delete').length, 1);
});
test('a deleted current journal cannot restart sensor capture until restored', async t => {
    const f = await fixture(t); await enroll(f); const journal = (await f.state()).selectedJournal;
    await f.post('/api/journals', { date: journal.day, revision: journal.revision, action: 'trash', confirmation: journal.day });
    const response = await f.post('/api/device/start', {});
    assert.equal(response.status, 400); assert.match((await response.json()).error, /복원/);
    assert.equal(f.transport.calls.some(call => call.op === 'scan'), false);
});
test('batch roster preview changes nothing and commit adds only current-day unregistered members', async t => {
    const f = await fixture(t); await f.add('T001');
    f.setTime('2026-12-04T10:00:00+09:00'); await f.login('/api/login');
    const people = [{ studentId: 'T002', label: '검증 두 번째' }, { studentId: 'T003', label: '검증 세 번째' }];
    const before = await f.state();
    const preview = await f.post('/api/people/import', { people, previewOnly: true });
    assert.equal(preview.status, 200); assert.equal((await preview.json()).result.count, 2);
    assert.equal((await f.state()).people.length, before.people.length);
    assert.equal((await f.state()).selectedJournal.revision, before.selectedJournal.revision);
    assert.equal((await f.post('/api/people/import', { people, previewOnly: false })).status, 200);
    const after = await f.state();
    assert.equal(after.people.length, 3); assert.equal(after.summary.counts.recorded, 0);
    assert.equal(after.summary.counts.expected, 3);
    assert.equal(after.people.every(p => p.fingerprint === null), true);
    assert.equal((await f.state('2026-12-03')).summary.counts.expected, 1);
    assert.equal(f.transport.calls.length, 0);
});

test('batch import rejects duplicate, stale, invalid and oversized lists atomically', async t => {
    const f = await fixture(t); await f.add('T001');
    for (const people of [[], Array.from({ length: 201 }, (_, n) => ({ studentId: 'B' + n, label: '검증' })),
        [{ studentId: 'T002', label: '검증' }, { studentId: 'T002', label: '중복' }],
        [{ studentId: 'T002', label: '검증' }, { studentId: 'T001', label: '기존 ID' }],
        [{ studentId: 'T002', label: '검증' }, { studentId: '../bad', label: '잘못된 ID' }],
        [{ studentId: 'T002', label: '검증', consentConfirmed: true }],
        [{ studentId: 'T002', label: '줄\n바꿈' }]]) {
        const response = await f.post('/api/people/import', { people, previewOnly: false });
        assert.ok(response.status >= 400);
        assert.equal((await f.state()).people.length, 1);
    }
    const people = [{ studentId: 'T002', label: '검증' }];
    assert.equal((await f.post('/api/people/import', { people, previewOnly: true })).status, 200);
    await f.add('T002');
    assert.equal((await f.post('/api/people/import', { people, previewOnly: false })).status, 409);
    assert.equal((await f.state()).people.length, 2);
});

test('batch import enforces login, CSRF, policy and active-journal boundaries', async t => {
    const f = await fixture(t, { setup: false });
    const body = { people: [{ studentId: 'T001', label: '검증' }], previewOnly: false };
    assert.equal((await f.post('/api/people/import', body)).status, 401);
    await f.login();
    assert.equal((await f.post('/api/people/import', body)).status, 409);
    await f.post('/api/policy', policy);
    assert.equal((await f.post('/api/people/import', body, { 'X-FingerRoll-CSRF': 'wrong' })).status, 403);
    const j = (await f.state()).selectedJournal;
    await f.post('/api/journals', { date: j.day, revision: j.revision, action: 'trash', confirmation: j.day });
    assert.equal((await f.post('/api/people/import', body)).status, 409);
    assert.equal(f.store.people().length, 0);
});

test('explicit HTTPS reverse-proxy origin retains authentication and CSRF with secure origin-bound sessions', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'fingerroll-live-test-'));
    const path = join(folder, 'proxy.sqlite');
    const seed = openLiveStore(path); seed.setupAdmin(fixturePassword); seed.savePolicy(policy, 'QA'); seed.close();
    const remote = 'https://attendance.example.test';
    const app = await startLiveServer({ databasePath: path, publicOrigin: remote, transport: new FakeTransport() });
    t.after(async () => { await app.close(); await removeFixtureDirectory(folder); });
    const headers = { Host: 'attendance.example.test', 'X-Forwarded-Proto': 'https' };
    const request = (route, extra = {}) => wireFetch(app.url + route, { ...extra, headers: { ...headers, ...extra.headers } });
    assert.equal((await wireFetch(app.url + '/api/bootstrap', { headers: { Host: 'rogue.example.test' } })).status, 403);
    assert.equal((await request('/api/bootstrap', { headers: { 'X-Forwarded-Proto': 'http' } })).status, 403);
    assert.equal((await request('/api/state')).status, 401);
    const bootstrap = await (await request('/api/bootstrap')).json();
    assert.equal(bootstrap.remoteAccess, true);
    const login = await request('/api/login', { method: 'POST', headers: { Origin: remote, 'Content-Type': 'application/json', 'X-FingerRoll-CSRF': bootstrap.csrf }, body: JSON.stringify({ password: fixturePassword }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie');
    assert.match(cookie, /; Secure/); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
    const csrf = (await login.json()).csrf;
    assert.equal((await request('/api/state', { headers: { Cookie: cookie.split(';')[0] } })).status, 200);
    assert.equal((await fetch(app.url + '/api/state', { headers: { Cookie: cookie.split(';')[0] } })).status, 401);
    const wrongOrigin = await request('/api/people', { method: 'POST', headers: { Cookie: cookie.split(';')[0], Origin: 'https://rogue.example.test', 'Content-Type': 'application/json', 'X-FingerRoll-CSRF': csrf }, body: '{}' });
    assert.equal(wrongOrigin.status, 403);
    const noCsrf = await request('/api/people', { method: 'POST', headers: { Cookie: cookie.split(';')[0], Origin: remote, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(noCsrf.status, 403);
    assert.match((await request('/')).headers.get('x-robots-tag'), /noindex/);
    assert.equal(await (await request('/robots.txt')).text(), 'User-agent: *\nDisallow: /\n');
    assert.equal((await fetch(app.url + '/api/bootstrap')).status, 200);
});

test('remote access is opt-in and refuses unconfigured or non-HTTPS destinations', async t => {
    const f = await fixture(t);
    assert.equal((await wireFetch(f.url + '/api/bootstrap', { headers: { Host: 'attendance.example.test', 'X-Forwarded-Proto': 'https' } })).status, 403);
    for (const publicOrigin of ['http://attendance.example.test', 'https://attendance.example.test/path', 'https://user:pass@attendance.example.test', 'https://attendance.example.test?x=1']) {
        await assert.rejects(startLiveServer({ databasePath: join(f.folder, 'invalid.sqlite'), publicOrigin }));
    }
    await assert.rejects(startLiveServer({ databasePath: join(f.folder, 'unconfigured.sqlite'), publicOrigin: 'https://attendance.example.test' }), /管理|管理者|관리자/);
});

test('roster deletion hides today only and restoration retains first attendance, reasons and historical membership', async t => {
    const f = await fixture(t); await f.add('T001');
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    f.setTime('2026-12-04T18:26:00+09:00'); await f.login('/api/login');
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    await f.post('/api/review', { attendanceDate: '2026-12-04', studentId: 'T001', action: 'confirm_reason', reasonCode: 'outing_return', expectedReviewId: 0 });
    const original = (await f.state()).summary.rows[0];
    const action = action => f.post('/api/people/roster', { studentId: 'T001', confirmation: 'T001', action });
    assert.equal((await action('delete')).status, 200);
    const removed = await f.state();
    assert.equal(removed.summary.counts.expected, 0); assert.equal(removed.summary.counts.recorded, 0);
    assert.equal(removed.journals[0].expected, 0); assert.equal(removed.journals[0].recorded, 0);
    assert.equal(removed.people[0].active, 1);
    assert.equal((await f.state('2026-12-03')).summary.counts.recorded, 1);
    assert.equal((await (await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' })).json()).result.excluded, true);
    assert.equal((await action('restore')).status, 200);
    const restored = (await f.state()).summary.rows[0];
    assert.equal(restored.firstRecognizedAt, original.firstRecognizedAt); assert.equal(restored.reasonConfirmed, true);
    f.advance(60000); await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    assert.equal((await f.state()).summary.rows[0].firstRecognizedAt, original.firstRecognizedAt);
});

test('old inactive roster members can be removed and unrecorded removals stay absent from future rosters', async t => {
    const f = await fixture(t); await f.add('T001');
    await f.post('/api/people/deactivate', { studentId: 'T001' });
    assert.equal((await f.state()).summary.rows.length, 1);
    assert.equal((await f.post('/api/people/roster', { studentId: 'T001', confirmation: 'T001', action: 'delete' })).status, 200);
    assert.equal((await f.state()).summary.rows.length, 0);
    f.setTime('2026-12-04T12:00:00+09:00'); await f.login('/api/login');
    assert.equal((await f.state()).summary.rows.length, 0);
    assert.equal((await f.post('/api/people/roster', { studentId: 'T001', confirmation: 'T001', action: 'restore' })).status, 200);
    assert.equal((await f.state()).summary.counts.recorded, 0);
    assert.equal((await f.state('2026-12-03')).summary.rows.length, 0);
});

test('roster deletion preserves fingerprints and works during sensor work; excluded scans cannot re-add a member', async t => {
    const f = await fixture(t); await enroll(f);
    const action = action => f.post('/api/people/roster', { studentId: 'T001', confirmation: 'T001', action });
    const mapping = f.store.mappings()[0];
    assert.equal((await action('delete')).status, 200);
    assert.deepEqual(f.store.mappings()[0], mapping); assert.equal(f.store.people()[0].active, 1);
    await f.post('/api/device/start', {}); f.transport.scanQueue.push({ kind: 'match', slot: 1 });
    const excluded = await until(f.state, s => s.device.lastEvent?.kind === 'excluded');
    assert.equal(excluded.device.scanning, true); assert.equal(excluded.summary.counts.recorded, 0);
    assert.equal((await action('restore')).status, 200);
    f.transport.scanQueue.push({ kind: 'match', slot: 1 });
    await until(f.state, s => s.summary.counts.recorded === 1);
    await f.add('T002'); f.transport.waitEnrollment = true;
    await f.post('/api/fingerprints/enroll', { studentId: 'T002', consentConfirmed: true });
    assert.equal((await action('delete')).status, 200);
    assert.equal((await action('restore')).status, 200);
    await f.post('/api/device/cancel', {}); await until(f.state, s => s.device.job?.status !== 'running');
    f.store.setFingerprintState('T001', 'delete_pending', 'QA');
    assert.equal((await action('delete')).status, 200);
    assert.equal(f.store.mappings().find(m => m.studentId === 'T001').state, 'delete_pending');
    assert.equal(f.transport.calls.some(call => call.op === 'delete' && call.slot === 1), false);
});

test('roster changes enforce authentication, confirmation, CSRF and journal boundaries', async t => {
    const f = await fixture(t); await f.add('T001');
    const body = { studentId: 'T001', confirmation: 'T001', action: 'delete' };
    assert.equal((await f.post('/api/people/roster', body, { Cookie: '' })).status, 401);
    assert.equal((await f.post('/api/people/roster', body, { 'X-FingerRoll-CSRF': 'wrong' })).status, 403);
    assert.equal((await f.post('/api/people/roster', { ...body, confirmation: 'OTHER' })).status, 400);
    assert.equal((await f.post('/api/people/roster', { ...body, action: 'purge' })).status, 400);
    const j = (await f.state()).selectedJournal;
    await f.post('/api/journals', { date: j.day, revision: j.revision, action: 'trash', confirmation: j.day });
    assert.equal((await f.post('/api/people/roster', body)).status, 409);
    assert.equal(f.store.people()[0].active, 1);
});

test('legacy three-column journal membership migrates without losing snapshots or breaking new imports', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'fingerroll-live-test-')); const path = join(folder, 'legacy.sqlite');
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE people(id TEXT PRIMARY KEY,label TEXT NOT NULL,active INTEGER NOT NULL,created_at TEXT NOT NULL) STRICT;
        CREATE TABLE journals(day TEXT PRIMARY KEY,state TEXT NOT NULL DEFAULT 'active',revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE journal_members(day TEXT NOT NULL,student_id TEXT NOT NULL,label TEXT NOT NULL,PRIMARY KEY(day,student_id)) STRICT;
        INSERT INTO people VALUES('T001','검증 기존 학생',1,'2026-12-04T00:00:00Z');
        INSERT INTO journals(day,updated_at) VALUES('2026-12-04','2026-12-04T00:00:00Z');
        INSERT INTO journal_members VALUES('2026-12-04','T001','검증 기존 학생');`); raw.close();
    const store = openLiveStore(path, () => Date.parse('2026-12-04T12:00:00+09:00'));
    t.after(async () => { store.close(); await removeFixtureDirectory(folder); });
    store.savePolicy(policy, 'QA');
    assert.equal(store.summary().rows[0].label, '검증 기존 학생');
    store.addPerson('T002', '검증 새 학생', 'QA');
    store.importPeople([{ studentId: 'T003', label: '검증 일괄 추가' }], 'QA', false);
    assert.equal(store.summary().rows.length, 3);
    store.changePersonRoster('T001', 'delete', 'QA'); assert.equal(store.summary().rows.length, 2);
    store.changePersonRoster('T001', 'restore', 'QA'); assert.equal(store.summary().rows.length, 3);
});

test('different local ports keep separate login cookies and logout affects only its own site', async t => {
    const first = await fixture(t), second = await fixture(t);
    const cookie1 = first.sessionCookie(), cookie2 = second.sessionCookie();
    assert.notEqual(cookie1.split('=')[0], cookie2.split('=')[0]);
    const cookieJar = cookie1 + '; ' + cookie2;
    for (const app of [first, second]) assert.equal((await fetch(app.url + '/api/state', { headers: { Cookie: cookieJar } })).status, 200);
    const response = await first.post('/api/logout', {});
    assert.equal(response.status, 200); assert.ok(response.headers.get('set-cookie').startsWith(cookie1.split('=')[0] + '='));
    assert.equal((await fetch(second.url + '/api/state', { headers: { Cookie: cookieJar } })).status, 200);
    assert.equal((await fetch(first.url + '/api/state', { headers: { Cookie: cookieJar } })).status, 401);
});

test('confirmed and review-required attendance can be marked unconfirmed and restored without changing the first scan', async t => {
    for (const initialTime of ['2026-12-03T18:24:00+09:00', '2026-12-03T18:26:00+09:00']) {
        const f = await fixture(t, { initialTime }); await f.add('T001');
        await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
        const original = (await f.state()).summary.rows[0];
        const body = { attendanceDate: '2026-12-03', studentId: 'T001', action: 'unconfirmed', expectedCorrectionId: 0 };
        assert.equal((await f.post('/api/attendance/status', body)).status, 200);
        let state = await f.state(); let row = state.summary.rows[0];
        assert.equal(row.status, 'unconfirmed'); assert.equal(row.manuallyUnconfirmed, true);
        assert.equal(row.firstRecognizedAt, original.firstRecognizedAt); assert.equal(state.summary.counts.recorded, 0);
        assert.equal(state.summary.counts.unconfirmed, 1); assert.equal(state.journals[0].recorded, 0);
        assert.equal((await f.post('/api/attendance/status', { ...body, action: 'restore' })).status, 409);
        f.advance(60000); await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
        assert.equal((await f.state()).summary.rows[0].status, 'unconfirmed');
        assert.equal((await f.post('/api/attendance/status', { ...body, action: 'restore', expectedCorrectionId: row.correctionRevision })).status, 200);
        row = (await f.state()).summary.rows[0];
        assert.equal(row.status, original.status); assert.equal(row.firstRecognizedAt, original.firstRecognizedAt);
        assert.equal((await f.state()).journals[0].recorded, 1);
        const history = await (await f.get('/api/history?date=2026-12-03&studentId=T001')).json();
        assert.deepEqual(history.map(h => h.action), ['attendance_unconfirmed', 'attendance_restored']);
        assert.equal(history.every(h => h.reviewerId === 'ADMIN'), true);
    }
});

test('reason confirmation stays separate from a manual unconfirmed correction and later first scan', async t => {
    const f = await fixture(t); await f.add('T001');
    await f.post('/api/review', { attendanceDate: '2026-12-03', studentId: 'T001', action: 'confirm_reason', reasonCode: 'reported_reason', expectedReviewId: 0 });
    const body = { attendanceDate: '2026-12-03', studentId: 'T001', action: 'unconfirmed', expectedCorrectionId: 0 };
    assert.equal((await f.post('/api/attendance/status', body)).status, 200);
    const correction = (await f.state()).summary.rows[0];
    assert.equal(correction.reasonConfirmed, true); assert.equal(correction.status, 'unconfirmed');
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    assert.equal((await f.state()).summary.rows[0].status, 'unconfirmed');
    await f.post('/api/attendance/status', { ...body, action: 'restore', expectedCorrectionId: correction.correctionRevision });
    assert.equal((await f.state()).summary.rows[0].status, 'present');
});

test('historical roster deletion changes only the selected day and retains current membership and fingerprints', async t => {
    const f = await fixture(t); await enroll(f); f.setTime('2026-12-04T12:00:00+09:00'); await f.login('/api/login');
    const before = f.store.mappings();
    await f.state();
    assert.equal((await f.post('/api/people/roster', { studentId: 'T001', confirmation: 'T001', action: 'delete', attendanceDate: '2026-12-03' })).status, 200);
    assert.equal((await f.state('2026-12-03')).summary.rows.length, 0);
    assert.equal((await f.state()).summary.rows.length, 1); assert.deepEqual(f.store.mappings(), before);
    assert.equal((await f.post('/api/people/roster', { studentId: 'T001', confirmation: 'T001', action: 'restore', attendanceDate: '2026-12-03' })).status, 200);
    assert.equal((await f.state('2026-12-03')).summary.rows.length, 1);
    await f.add('T002');
    assert.equal((await f.post('/api/people/roster', { studentId: 'T002', confirmation: 'T002', action: 'restore', attendanceDate: '2026-12-03' })).status, 400);
});

test('unconfirmed corrections enforce login, CSRF, allowed state, revision and active journal', async t => {
    const f = await fixture(t); await f.add('T001');
    const body = { attendanceDate: '2026-12-03', studentId: 'T001', action: 'unconfirmed', expectedCorrectionId: 0 };
    assert.equal((await f.post('/api/attendance/status', body, { Cookie: '' })).status, 401);
    assert.equal((await f.post('/api/attendance/status', body, { 'X-FingerRoll-CSRF': 'bad' })).status, 403);
    assert.equal((await f.post('/api/attendance/status', body)).status, 400);
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    assert.equal((await f.post('/api/attendance/status', { ...body, action: 'absent' })).status, 400);
    const j = (await f.state()).selectedJournal;
    await f.post('/api/journals', { date: j.day, revision: j.revision, action: 'trash', confirmation: j.day });
    assert.equal((await f.post('/api/attendance/status', body)).status, 409);
});

test('manual unconfirmed state persists in the private store and date purge removes correction history', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'fingerroll-live-test-')), path = join(folder, 'correction.sqlite');
    let store = openLiveStore(path, () => Date.parse('2026-12-03T18:26:00+09:00'));
    t.after(async () => { store.close(); await removeFixtureDirectory(folder); });
    store.savePolicy(policy, 'QA'); store.addPerson('T001', '검증 정정', 'QA'); store.checkIn('T001', 'QA', 'staff_confirmed');
    const original = store.summary().rows[0].firstRecognizedAt;
    store.setAttendanceStatus({ attendanceDate: '2026-12-03', studentId: 'T001', action: 'unconfirmed', expectedCorrectionId: 0 }, 'QA');
    store.close(); store = openLiveStore(path, () => Date.parse('2026-12-04T10:00:00+09:00'));
    assert.equal(store.summary('2026-12-03').rows[0].status, 'unconfirmed');
    assert.equal(store.summary('2026-12-03').rows[0].firstRecognizedAt, original);
    store.changeJournal('2026-12-03', 'trash', store.journal('2026-12-03').revision, 'QA');
    store.changeJournal('2026-12-03', 'purge', store.journal('2026-12-03').revision, 'QA');
    assert.deepEqual(store.history({ attendanceDate: '2026-12-03', studentId: 'T001' }), []);
});

test('unconfirmed students can be manually confirmed or sent to lateness review with one immutable first attendance', async t => {
    for (const action of ['confirmed', 'review_required']) {
        const f = await fixture(t, { initialTime: '2026-12-03T18:26:00+09:00' }); await f.add('T001');
        const body = { attendanceDate: '2026-12-03', studentId: 'T001', action, expectedCorrectionId: 0 };
        assert.equal((await f.post('/api/attendance/status', body)).status, 200);
        const first = (await f.state()).summary.rows[0]; assert.equal(first.status, action); assert.equal(first.hasAttendance, true); assert.equal(first.firstRecognizedAt, f.store.timestamp());
        f.advance(60000); await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
        assert.equal((await f.state()).summary.rows[0].firstRecognizedAt, first.firstRecognizedAt);
        assert.equal((await f.state()).journals[0].recorded, 1);
        const history = f.store.history({ attendanceDate: '2026-12-03', studentId: 'T001' }); assert.equal(history[0].action, action === 'confirmed' ? 'attendance_confirmed' : 'attendance_review_required');
        assert.equal((await f.post('/api/attendance/status', { ...body, expectedCorrectionId: 0 })).status, 409);
    }
});
test('manual confirmation from a corrected existing scan retains its original time and can restore the source status', async t => {
    const f = await fixture(t); await f.add('T001'); await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    const first = (await f.state()).summary.rows[0];
    const base = { attendanceDate: '2026-12-03', studentId: 'T001' };
    await f.post('/api/attendance/status', { ...base, action: 'unconfirmed', expectedCorrectionId: 0 });
    let row = (await f.state()).summary.rows[0]; f.advance(180000);
    assert.equal((await f.post('/api/attendance/status', { ...base, action: 'review_required', expectedCorrectionId: row.correctionRevision })).status, 200);
    row = (await f.state()).summary.rows[0]; assert.equal(row.status, 'review_required'); assert.equal(row.firstRecognizedAt, first.firstRecognizedAt);
    await f.post('/api/attendance/status', { ...base, action: 'restore', expectedCorrectionId: row.correctionRevision });
    assert.equal((await f.state()).summary.rows[0].status, 'present');
});
test('manual confirmation does not invent attendance times for a past day without a scan', async t => {
    const f = await fixture(t); await f.add('T001'); f.setTime('2026-12-04T12:00:00+09:00'); await f.login('/api/login');
    assert.equal((await f.post('/api/attendance/status', { attendanceDate: '2026-12-03', studentId: 'T001', action: 'confirmed', expectedCorrectionId: 0 })).status, 400);
    assert.equal((await f.state('2026-12-03')).summary.counts.recorded, 0);
});
test('damaged fingerprints do not record attendance, while another student and manual attendance still work', async t => {
    const f = await fixture(t); await enroll(f, 'T001'); await enroll(f, 'T002');
    const mappings = f.store.mappings();
    assert.equal((await f.post('/api/fingerprints/damage', { studentId: 'T001', damaged: true })).status, 200);
    assert.deepEqual(f.store.mappings(), mappings); assert.equal((await f.state()).people.find(p => p.id === 'T001').fingerprintDamaged, 1);
    await f.post('/api/device/start', {}); f.transport.scanQueue.push({ kind: 'match', slot: 1 });
    let state = await until(f.state, s => s.device.lastEvent?.kind === 'damaged'); assert.equal(state.device.scanning, true); assert.equal(state.summary.counts.recorded, 0);
    f.transport.scanQueue.push({ kind: 'match', slot: 2 }); await until(f.state, s => s.summary.counts.recorded === 1);
    await f.post('/api/attendance/status', { attendanceDate: '2026-12-03', studentId: 'T001', action: 'confirmed', expectedCorrectionId: 0 });
    state = await f.state(); assert.equal(state.summary.counts.recorded, 2); assert.equal(state.summary.rows.find(r => r.studentId === 'T001').status, 'confirmed');
    assert.equal((await f.post('/api/fingerprints/damage', { studentId: 'T001', damaged: false })).status, 200);
    assert.equal((await f.state()).people.find(p => p.id === 'T001').fingerprintDamaged, 0);
});
test('damage controls enforce registration, authentication and minimal input and clear after verified fingerprint deletion', async t => {
    const f = await fixture(t); await f.add('T001');
    assert.equal((await f.post('/api/fingerprints/damage', { studentId: 'T001', damaged: true })).status, 409);
    await f.post('/api/device/connect', {}); await f.post('/api/fingerprints/enroll', { studentId: 'T001', consentConfirmed: true }); await until(f.state, s => s.device.job?.status !== 'running');
    const body = { studentId: 'T001', damaged: true };
    assert.equal((await f.post('/api/fingerprints/damage', body, { Cookie: '' })).status, 401);
    assert.equal((await f.post('/api/fingerprints/damage', body, { 'X-FingerRoll-CSRF': 'bad' })).status, 403);
    assert.equal((await f.post('/api/fingerprints/damage', { ...body, medicalDetails: 'not accepted' })).status, 400);
    await f.post('/api/fingerprints/damage', body); await f.post('/api/fingerprints/delete', { studentId: 'T001', confirmation: 'T001' }); await until(f.state, s => s.device.job?.status !== 'running');
    assert.equal((await f.state()).people[0].fingerprintDamaged, 0);
});

test('a manual confirmation crossing midnight keeps its captured day and does not create tomorrow attendance', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'fingerroll-live-test-'));
    const midnight = Date.parse('2026-12-04T00:00:00+09:00'); let time = midnight - 1, flip = false;
    const store = openLiveStore(join(folder, 'midnight.sqlite'), () => { const value = time; if (flip) time = midnight; return value; });
    t.after(async () => { store.close(); await removeFixtureDirectory(folder); });
    store.savePolicy(policy, 'QA'); store.addPerson('T001', '검증 자정', 'QA'); flip = true;
    store.setAttendanceStatus({ attendanceDate: '2026-12-03', studentId: 'T001', action: 'confirmed', expectedCorrectionId: 0 }, 'QA');
    assert.equal(Date.parse(store.summary('2026-12-03').rows[0].firstRecognizedAt), midnight - 1);
    store.ensureToday(); assert.equal(store.summary('2026-12-04').counts.recorded, 0);
});

test('changing an unused student ID preserves first attendance, reasons, corrections and fingerprint slot', async t => {
    const f = await fixture(t); await enroll(f);
    await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' });
    await f.post('/api/review', { attendanceDate: '2026-12-03', studentId: 'T001', action: 'confirm_reason', reasonCode: 'outing', expectedReviewId: 0 });
    await f.post('/api/attendance/status', { attendanceDate: '2026-12-03', studentId: 'T001', action: 'unconfirmed', expectedCorrectionId: 0 });
    const before = (await f.state()).summary.rows[0], mapping = f.store.mappings()[0];
    const revision = f.store.peopleRevision();
    assert.equal((await f.post('/api/people/id', { studentId: 'T001', newStudentId: 'T009', expectedPeopleRevision: revision })).status, 200);
    const state = await f.state(), row = state.summary.rows[0];
    assert.equal(state.people[0].id, 'T009'); assert.equal(state.people[0].label, '검증용 T001');
    assert.deepEqual(row, { ...before, studentId: 'T009' });
    assert.deepEqual({ ...f.store.mappings()[0] }, { ...mapping, studentId: 'T009' });
    assert.deepEqual(f.transport.slots, [mapping.slot]);
    const history = f.store.history({ attendanceDate: '2026-12-03', studentId: 'T009' });
    assert.ok(history.some(e => e.action === 'confirm_reason')); assert.ok(history.some(e => e.action === 'attendance_unconfirmed'));
    assert.ok(history.some(e => e.action === 'student_id_changed' && e.from === 'T001' && e.to === 'T009'));
    assert.equal(f.store.checkIn('T009', 'QA').created, false);
    assert.equal((await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed' })).status, 400);
});

test('occupied IDs exchange complete identities across past, trash and removed rosters without crossing attendance', async t => {
    const f = await fixture(t); await enroll(f, 'T001'); await enroll(f, 'T002');
    f.store.checkIn('T001', 'QA', 'staff_confirmed'); f.advance(180000); f.store.checkIn('T002', 'QA', 'staff_confirmed');
    f.store.setFingerprintDamage('T002', true, 'QA');
    const before = f.store.summary('2026-12-03').rows;
    f.store.changePersonRoster('T001', 'delete', 'QA', '2026-12-03');
    f.store.changeJournal('2026-12-03', 'trash', f.store.journal('2026-12-03').revision, 'QA');
    f.setTime('2026-12-04T18:24:00+09:00'); await f.login('/api/login');
    f.store.ensureToday(); f.store.checkIn('T002', 'QA', 'staff_confirmed');
    const body = { studentId: 'T002', newStudentId: 'T001', expectedPeopleRevision: f.store.peopleRevision() };
    const reply = await f.post('/api/people/id', body); assert.equal(reply.status, 200, await reply.clone().text()); assert.equal((await reply.json()).result.swapped, true);
    const people = f.store.people(); assert.equal(people[0].label, '검증용 T002'); assert.equal(people[0].fingerprintDamaged, 1); assert.equal(people[1].label, '검증용 T001');
    assert.equal(f.store.mappings().find(m => m.studentId === 'T001').slot, 2); assert.equal(f.store.mappings().find(m => m.studentId === 'T002').slot, 1);
    f.store.changeJournal('2026-12-03', 'restore', f.store.journal('2026-12-03').revision, 'QA');
    assert.equal(f.store.removedPeople('2026-12-03')[0].id, 'T002');
    f.store.changePersonRoster('T002', 'restore', 'QA', '2026-12-03');
    for (const original of before) {
        const row = f.store.summary('2026-12-03').rows.find(r => r.studentId === (original.studentId === 'T001' ? 'T002' : 'T001'));
        assert.equal(row.label, original.label); assert.equal(row.firstRecognizedAt, original.firstRecognizedAt); assert.equal(row.status, original.status);
    }
    assert.equal(f.store.summary().rows.find(r => r.studentId === 'T001').hasAttendance, true);
    assert.equal(f.store.summary().rows.find(r => r.studentId === 'T002').hasAttendance, false);
    assert.equal(f.store.checkIn('T001', 'QA').damaged, true);
    await f.post('/api/device/start', {}); f.transport.scanQueue.push({ kind: 'match', slot: 1 });
    const state = await until(f.state, s => s.summary.rows.find(r => r.studentId === 'T002').hasAttendance);
    assert.equal(state.device.scanning, true);
});

test('ID changes validate input, authentication, revision and reject stale student actions after an exchange', async t => {
    const f = await fixture(t); await f.add('T001'); await f.add('T002');
    const body = { studentId: 'T001', newStudentId: 'T002', expectedPeopleRevision: f.store.peopleRevision() };
    assert.equal((await f.post('/api/people/id', body, { Cookie: '' })).status, 401);
    assert.equal((await f.post('/api/people/id', body, { 'X-FingerRoll-CSRF': 'bad' })).status, 403);
    for (const extra of [{ newStudentId: '../bad' }, { newStudentId: 'T001' }, { studentId: 'missing' }, { label: 'rejected' }]) assert.equal((await f.post('/api/people/id', { ...body, ...extra })).status, 400);
    assert.equal((await f.post('/api/people/id', { studentId: 'T001', newStudentId: 'T003' })).status, 409);
    assert.equal((await f.post('/api/people/id', body)).status, 200);
    assert.equal((await f.post('/api/people/id', body)).status, 409);
    assert.equal((await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed', expectedPeopleRevision: body.expectedPeopleRevision })).status, 409);
    assert.equal(f.store.summary().counts.recorded, 0);
    assert.equal((await f.post('/api/manual', { studentId: 'T001', reason: 'staff_confirmed', expectedPeopleRevision: f.store.peopleRevision() })).status, 200);
});

test('pending sensor enrollment prevents renaming the identity captured by the asynchronous job', async t => {
    const f = await fixture(t); await f.add('T001'); await f.post('/api/device/connect', {}); f.transport.waitEnrollment = true;
    await f.post('/api/fingerprints/enroll', { studentId: 'T001', consentConfirmed: true });
    assert.equal((await f.post('/api/people/id', { studentId: 'T001', newStudentId: 'T009', expectedPeopleRevision: f.store.peopleRevision() })).status, 409);
    await f.post('/api/device/cancel', {}); await until(f.state, s => !s.device.busy);
    assert.equal(f.store.people()[0].id, 'T001');
});

test('an interrupted ID exchange rolls all tables and identity revision back atomically', async t => {
    const f = await fixture(t); await f.add('T001'); await f.add('T002'); f.store.checkIn('T001', 'QA', 'staff_confirmed');
    const db = new DatabaseSync(join(f.folder, 'test.sqlite'));
    const tables = ['people', 'journal_members', 'daily_attendance', 'reason_reviews', 'fingerprints', 'operations', 'live_settings', 'journals'];
    const snapshot = () => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot();
    db.exec("CREATE TRIGGER fail_exchange BEFORE UPDATE OF student_id ON daily_attendance BEGIN SELECT RAISE(ABORT,'synthetic interruption'); END");
    const response = await f.post('/api/people/id', { studentId: 'T001', newStudentId: 'T002', expectedPeopleRevision: f.store.peopleRevision() });
    try { assert.equal(response.status, 400); assert.deepEqual(snapshot(), before); } finally { db.close(); }
});

test('exchanged IDs, fingerprint slots and original attendance persist after restarting the server', async t => {
    const f = await fixture(t); await enroll(f, 'T001'); await f.add('T002');
    const first = f.store.checkIn('T001', 'QA', 'staff_confirmed').record.firstRecognizedAt;
    f.store.changeStudentId({ studentId: 'T001', newStudentId: 'T002', expectedPeopleRevision: f.store.peopleRevision() }, 'QA');
    await f.close();
    const restarted = await startLiveServer({ databasePath: join(f.folder, 'test.sqlite'), now: () => Date.parse('2026-12-03T18:30:00+09:00'), transport: new FakeTransport() });
    try {
        assert.equal(restarted.store.checkPassword(fixturePassword), true);
        assert.equal(restarted.store.people().find(p => p.id === 'T002').label, '검증용 T001');
        assert.equal(restarted.store.mappings()[0].studentId, 'T002'); assert.equal(restarted.store.mappings()[0].slot, 1);
        assert.equal(restarted.store.summary().rows.find(r => r.studentId === 'T002').firstRecognizedAt, first);
        assert.equal(restarted.store.checkIn('T002', 'QA', 'staff_confirmed').created, false);
        assert.equal(restarted.store.history({ attendanceDate: '2026-12-03', studentId: 'T002' }).at(-1).from, 'T001');
    } finally { await restarted.close(); }
});

test('a server restart retains the administrator, roster, policy and original dated attendance', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'fingerroll-live-test-'));
    const path = join(folder, 'restart.sqlite');
    let app = await startLiveServer({ databasePath: path, now: () => Date.parse('2026-12-03T18:24:00+09:00'), transport: new FakeTransport() });
    t.after(async () => { await app.close(); await removeFixtureDirectory(folder); });
    app.store.setupAdmin(fixturePassword); app.store.savePolicy(policy, 'TEST_ADMIN');
    app.store.addPerson('T001', '검증용 재시작', 'TEST_ADMIN');
    const first = app.store.checkIn('T001', 'TEST_ADMIN', 'staff_confirmed');
    await app.close();
    app = await startLiveServer({ databasePath: path, now: () => Date.parse('2026-12-04T10:00:00+09:00'), transport: new FakeTransport() });
    assert.equal(app.store.hasAdmin(), true); assert.equal(app.store.checkPassword(fixturePassword), true);
    assert.equal(app.store.people().length, 1); assert.equal(app.store.getSetting('policy').retentionDays, 30);
    const row = app.store.summary('2026-12-03').rows[0];
    assert.equal(row.firstRecognizedAt, first.record.firstRecognizedAt);
    assert.equal(row.status, 'present');
});
