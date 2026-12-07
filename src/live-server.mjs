// AI-authored authenticated, loopback-only real-clock application.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { openLiveStore } from './live-store.mjs';
import { createDeviceManager } from './device-manager.mjs';

const assets = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']], ['/style.css', ['style.css', 'text/css; charset=utf-8']]]);
const fail = (message, status = 400, code = 'INVALID_INPUT') => { throw Object.assign(new Error(message), { status, code }); };
function fields(body, allowed) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) fail('허용되지 않은 입력입니다.');
}
export async function startLiveServer({ databasePath, port = 0, now = Date.now, transport, verificationOnly = false, publicOrigin = null, remoteState = () => ({ enabled: false, ready: false }) } = {}) {
    if (!databasePath || databasePath === ':memory:') throw new Error('별도 파일형 저장소가 필요합니다.');
    if (publicOrigin !== null) {
        let candidate;
        try { if (typeof publicOrigin !== 'string') throw new Error(); candidate = new URL(publicOrigin); }
        catch { throw new Error('외부 사이트 주소를 확인해주세요.'); }
        if (candidate.protocol !== 'https:' || candidate.username || candidate.password || candidate.search || candidate.hash ||
            candidate.pathname !== '/' || candidate.port || !candidate.hostname.includes('.') || /^(localhost|127\.|0\.)/.test(candidate.hostname) ||
            ![candidate.origin, candidate.origin + '/'].includes(publicOrigin)) throw new Error('외부 주소는 경로·포트·인증정보 없는 HTTPS 고정 주소여야 합니다.');
        publicOrigin = candidate.origin;
    }
    const store = openLiveStore(databasePath, now);
    if (publicOrigin && (!store.hasAdmin() || !store.getSetting('policy'))) { store.close(); throw new Error('외부 연결 전에 노트북에서 관리자와 운영 조건을 설정해주세요.'); }
    const device = createDeviceManager(store, { transport, now });
    const files = new Map(await Promise.all([...assets].map(async ([route, [file, type]]) => [route, { type, body: await readFile(new URL('../web-live/' + file, import.meta.url)) }])));
    const sessions = new Map(), setupCsrf = randomBytes(24).toString('hex');
    let origin, cookieName, attempts = [], closing = false;
    function session(request, requestOrigin) {
        const token = new RegExp(`(?:^|;\\s*)${cookieName}=([a-f0-9]{64})(?:;|$)`).exec(request.headers.cookie ?? '')?.[1];
        const value = sessions.get(token);
        if (!value || value.expires <= now()) { sessions.delete(token); return null; }
        if (value.origin !== requestOrigin) return null;
        return { ...value, token };
    }
    function newSession(requestOrigin) {
        const token = randomBytes(32).toString('hex'), csrf = randomBytes(24).toString('hex');
        sessions.set(token, { csrf, actor: 'ADMIN', origin: requestOrigin, expires: now() + 8 * 3600000 });
        return { csrf, cookie: `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${requestOrigin === publicOrigin ? '; Secure' : ''}` };
    }
    function state(date) {
        const today = store.ensureToday();
        const selectedDay = date ?? today;
        const selectedJournal = store.journal(selectedDay);
        if (!selectedJournal) fail('저장된 기록 일지가 없습니다.', 404, 'NO_JOURNAL');
        const allMappings = store.mappings();
        return { mode: 'live', verificationOnly, peopleRevision: store.peopleRevision(), remoteAccess: remoteState(), now: store.timestamp(), today, todayJournalState: store.journal(today).state, timeZone: 'Asia/Seoul', policy: store.getSetting('policy'),
            selectedJournal, summary: selectedJournal.state === 'active' ? store.summary(selectedDay) : null, removedPeople: store.removedPeople(selectedDay), journals: store.listJournals(), trash: store.listJournals('trash'),
            people: store.people().map(p => { const mapping = allMappings.find(m => m.studentId === p.id); return { ...p,
                fingerprint: mapping ? { state: mapping.state, expiresAt: mapping.expiresAt } : null }; }), device: device.state() };
    }
    const server = createServer(async (request, response) => {
        const send = (status, body, type = 'application/json; charset=utf-8', headers = {}) => {
            response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
                'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", ...headers });
            response.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
        };
        try {
            if (closing) fail('서버가 종료 중입니다.', 503);
            const isRemote = !!publicOrigin && request.headers.host === new URL(publicOrigin).host;
            const requestOrigin = isRemote ? publicOrigin : origin;
            if (request.headers.host !== new URL(requestOrigin).host || (request.headers.origin && request.headers.origin !== requestOrigin) ||
                (isRemote && request.headers['x-forwarded-proto'] !== 'https')) fail('설정된 사이트 주소로 접속해주세요.', 403);
            const url = new URL(request.url, requestOrigin);
            if (request.method === 'GET' && url.pathname === '/robots.txt' && !url.search) return send(200, 'User-agent: *\nDisallow: /\n', 'text/plain; charset=utf-8');
            if (request.method === 'GET' && files.has(url.pathname) && !url.search) {
                const file = files.get(url.pathname); return send(200, file.body, file.type);
            }
            const auth = session(request, requestOrigin);
            if (request.method === 'GET' && url.pathname === '/api/bootstrap' && !url.search) return send(200, { needsSetup: !store.hasAdmin(), authenticated: !!auth, remoteAccess: isRemote, csrf: auth?.csrf ?? setupCsrf });
            if (request.method === 'GET') {
                if (!auth) fail('관리자 로그인이 필요합니다.', 401, 'LOGIN_REQUIRED');
                if (url.pathname === '/api/state' && [...url.searchParams.keys()].every(key => key === 'date') && url.searchParams.getAll('date').length <= 1) return send(200, state(url.searchParams.get('date') ?? undefined));
                if (url.pathname === '/api/history' && [...url.searchParams.keys()].sort().join(',') === 'date,studentId') return send(200, store.history({ attendanceDate: url.searchParams.get('date'), studentId: url.searchParams.get('studentId') }));
                return send(404, { error: '없는 기능입니다.' });
            }
            if (request.method !== 'POST' || url.search) return send(405, { error: '지원하지 않는 요청입니다.' });
            if (request.headers.origin !== requestOrigin || request.headers['content-type'] !== 'application/json') fail('사이트 화면에서 다시 시도해주세요.', 403);
            const authRoute = ['/api/setup', '/api/login'].includes(url.pathname);
            if (!authRoute && !auth) fail('관리자 로그인이 필요합니다.', 401, 'LOGIN_REQUIRED');
            if (request.headers['x-fingerroll-csrf'] !== (authRoute ? setupCsrf : auth.csrf)) fail('화면을 새로 열고 다시 시도해주세요.', 403, 'CSRF_REQUIRED');
            let length = 0; const chunks = [];
            for await (const chunk of request) { length += chunk.length; if (length > (url.pathname === '/api/people/import' ? 65536 : 8192)) fail('입력이 너무 큽니다.', 413); chunks.push(chunk); }
            let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('입력 형식을 확인해주세요.'); }
            if (authRoute) {
                fields(body, ['password']);
                attempts = attempts.filter(at => now() - at < 60000);
                if (attempts.length >= 5) fail('로그인 시도가 많습니다. 잠시 후 다시 시도해주세요.', 429);
                if (url.pathname === '/api/setup') store.setupAdmin(body.password);
                else if (!store.checkPassword(body.password)) { attempts.push(now()); fail('비밀번호를 확인해주세요.', 401, 'LOGIN_FAILED'); }
                attempts = []; const next = newSession(requestOrigin); return send(200, { csrf: next.csrf }, undefined, { 'Set-Cookie': next.cookie });
            }
            const actor = auth.actor;
            // Browser mutations carry the identity revision captured before an ID exchange.
            if (body?.studentId && url.pathname !== '/api/people/id' && Object.hasOwn(body, 'expectedPeopleRevision')) {
                if (!Number.isSafeInteger(body.expectedPeopleRevision) || body.expectedPeopleRevision !== store.peopleRevision()) fail('학생 ID가 바뀌었습니다. 최신 명단을 확인한 뒤 다시 시도해주세요.', 409, 'STALE_PEOPLE');
                delete body.expectedPeopleRevision;
            }
            let result;
            switch (url.pathname) {
                case '/api/logout': fields(body, []); sessions.delete(auth.token); return send(200, { loggedOut: true }, undefined, { 'Set-Cookie': `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${requestOrigin === publicOrigin ? '; Secure' : ''}` });
                case '/api/policy': fields(body, ['responsibleRole', 'retentionDays', 'approvalConfirmed', 'separateConsent', 'alternativeAttendance', 'restrictedAccess', 'deletionProcedure']); result = store.savePolicy(body, actor); break;
                case '/api/people': fields(body, ['studentId', 'label']); store.addPerson(body.studentId, body.label, actor); break;
                case '/api/people/id':
                    fields(body, ['studentId', 'newStudentId', 'expectedPeopleRevision']);
                    if (device.state().busy || device.state().connecting) fail('센서 등록·삭제·연결 작업이 끝난 뒤 ID를 변경해주세요.', 409);
                    result = store.changeStudentId(body, actor); break;
                case '/api/people/import': fields(body, ['people', 'previewOnly']); if (typeof body.previewOnly !== 'boolean') fail('명단 확인 단계를 선택해주세요.'); result = store.importPeople(body.people, actor, body.previewOnly); break;
                case '/api/people/deactivate': fields(body, ['studentId']); store.deactivate(body.studentId, actor); break;
                case '/api/people/roster':
                    fields(body, ['studentId', 'confirmation', 'action', 'attendanceDate']);
                    if (body.confirmation !== body.studentId) fail('대상 학생 ID를 정확히 입력해주세요.');
                    result = store.changePersonRoster(body.studentId, body.action, actor, body.attendanceDate); break;
                case '/api/attendance/status':
                    fields(body, ['studentId', 'attendanceDate', 'action', 'expectedCorrectionId']);
                    result = store.setAttendanceStatus(body, actor); break;
                case '/api/manual':
                    fields(body, ['studentId', 'reason']);
                    if (!['sensor_unavailable', 'consent_alternative', 'staff_confirmed'].includes(body.reason)) fail('수기 확인 사유를 선택해주세요.');
                    result = store.checkIn(body.studentId, actor, body.reason); break;
                case '/api/review': fields(body, ['attendanceDate', 'studentId', 'action', 'reasonCode', 'expectedReviewId']); result = store.review(body, actor); break;
                case '/api/journals':
                    fields(body, ['date', 'action', 'revision', 'confirmation']);
                    if (!['trash', 'restore', 'purge'].includes(body.action) || !Number.isSafeInteger(body.revision)) fail('일지 작업을 확인해주세요.');
                    if (body.confirmation !== body.date) fail('대상 날짜를 정확히 입력해주세요.');
                    if (device.state().busy) fail('센서 작업이 끝난 뒤 일지를 처리해주세요.', 409);
                    result = store.changeJournal(body.date, body.action, body.revision, actor); if (body.date === store.today() && body.action !== 'restore') device.scanStop(); break;
                case '/api/device/connect': fields(body, []); result = await device.connect(); break;
                case '/api/device/disconnect': fields(body, []); await device.disconnect(); break;
                case '/api/device/start': fields(body, []); device.scanStart(); break;
                case '/api/device/stop': fields(body, []); device.scanStop(); break;
                case '/api/fingerprints/enroll': fields(body, ['studentId', 'consentConfirmed']); result = await device.enroll(body.studentId, body.consentConfirmed, actor); break;
                case '/api/fingerprints/damage': fields(body, ['studentId', 'damaged']); result = store.setFingerprintDamage(body.studentId, body.damaged, actor); break;
                case '/api/fingerprints/delete': fields(body, ['studentId', 'confirmation']); if (body.confirmation !== body.studentId) fail('삭제할 학생 ID를 정확히 입력해주세요.'); result = await device.remove(body.studentId, actor); break;
                case '/api/device/cancel': fields(body, []); result = await device.cancel(); break;
                default: return send(404, { error: '없는 기능입니다.' });
            }
            return send(200, { ok: true, result });
        } catch (e) {
            const friendly = { device_busy: '센서 작업이 진행 중입니다. 완료 후 다시 시도해주세요.', device_disconnected: '센서를 연결한 뒤 다시 시도해주세요.' };
            send(e.status ?? 400, { error: friendly[e.message] ?? e.message, code: e.code ?? 'REQUEST_FAILED' });
        }
    });
    server.requestTimeout = 60000; server.headersTimeout = 10000;
    try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }); cookieName = `fr_session_p${server.address().port}`; origin = `http://127.0.0.1:${server.address().port}`; }
    catch (error) { await device.close(); store.close(); throw error; }
    return { url: origin, store, device, async close() { if (closing) return; closing = true; await device.close(); await new Promise(resolve => server.close(resolve)); store.close(); sessions.clear(); } };
}
