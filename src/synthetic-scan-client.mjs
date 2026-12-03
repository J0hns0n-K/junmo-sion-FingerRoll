// AI-authored synthetic input adapter. No serial port, fingerprint or real ID.
const ids = new Set(['S001', 'S002', 'S003', 'S004']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function submitSyntheticScan(input, { fetchImpl = fetch } = {}) {
    if (!input || Array.isArray(input) || typeof input !== 'object' ||
        Object.keys(input).some(key => !['origin', 'studentId', 'expectedSessionId'].includes(key))) {
        throw new Error('가상 ID와 데모 주소만 입력해주세요. 인식 시각은 화면의 가상 시계를 사용합니다.');
    }
    const { origin, studentId, expectedSessionId } = input;
    const address = typeof origin === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin);
    if (!address || Number(address[1]) > 65535) throw new Error('이 노트북의 http://127.0.0.1:포트 주소만 사용할 수 있습니다.');
    if (!ids.has(studentId)) throw new Error('가상 ID S001~S004만 사용할 수 있습니다.');
    if (expectedSessionId !== undefined && (typeof expectedSessionId !== 'string' || !uuid.test(expectedSessionId))) {
        throw new Error('연습 세션을 확인해주세요.');
    }
    async function request(path, options = {}) {
        let response;
        let body;
        try {
            response = await fetchImpl(origin + path, {
                ...options, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
            });
            body = await response.json();
        } catch {
            // A lost POST reply may follow a committed record. Never retry silently.
            throw Object.assign(new Error('응답을 확인하지 못했습니다. 화면의 기록을 먼저 확인해주세요. 자동 재전송하지 않았습니다.'),
                { code: 'REQUEST_NOT_CONFIRMED' });
        }
        if (!response.ok) throw Object.assign(new Error(body.error ?? '가상 출석 요청이 거부됐습니다.'),
            { code: body.code ?? 'REQUEST_REJECTED', status: response.status });
        return body;
    }
    const state = await request('/api/state');
    if (state?.syntheticOnly !== true || typeof state.sessionId !== 'string' || !uuid.test(state.sessionId)) {
        throw new Error('가상 출석 화면인지 확인할 수 없습니다. 입력을 보내지 않았습니다.');
    }
    if (expectedSessionId !== undefined && state.sessionId !== expectedSessionId) {
        throw Object.assign(new Error('연습 세션이 바뀌었습니다. 최신 화면을 확인해주세요.'), { code: 'STALE_SESSION' });
    }
    const reply = await request('/api/scan', { method: 'POST', headers: {
        Origin: origin, 'Content-Type': 'application/json', 'X-FingerRoll-Demo': '1',
        'X-FingerRoll-Session': state.sessionId,
    }, body: JSON.stringify({ studentId }) });
    if (reply?.syntheticOnly !== true || reply.sessionId !== state.sessionId ||
        reply.result?.record?.studentId !== studentId || typeof reply.result.created !== 'boolean') {
        throw new Error('처리 결과를 확인할 수 없습니다. 화면의 기록을 확인해주세요.');
    }
    return reply;
}
