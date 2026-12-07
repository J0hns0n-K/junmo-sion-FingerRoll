// AI-authored real-clock UI. Every mutation is authenticated and handled by the server.
const $ = id => document.getElementById(id);
const statusNames = { pending: '확인 전', present: '정상 출석', confirmed: '확인됨', damaged: '지문 손상', excused: '지각 면제', unconfirmed: '미확인',
    review_required: '지각 여부 확인', reason_confirmed: '사유 확인 · 출석 전', active: '등록됨', enrolling: '등록 확인 중', reconcile: '정리 필요', delete_pending: '삭제 대기' };
const reasonNames = { reported_reason: '전달받은 사유', outing: '외출 중', outing_return: '복귀 직후 확인' };
const actionNames = { confirm_reason: '사유 확인', clear_reason: '사유 취소', waive_lateness: '지각 면제', attendance_unconfirmed: '미확인으로 변경', attendance_restored: '출석 상태 복원', attendance_confirmed: '수기로 확인됨', attendance_review_required: '수기로 지각 여부 확인', person_roster_delete: '명단에서 제외', person_roster_restore: '명단 복원' };
const stages = { preparing: ['등록 준비 중', '센서에서 손가락을 떼고 기다려주세요.'], remove_first: ['손가락을 떼주세요', '손가락이 없는 상태를 먼저 확인합니다.'],
    place_first: ['손가락을 올려주세요', '유리창 가운데에 지문이 있는 넓은 부분을 평평하게 대주세요.'],
    remove_second: ['손가락을 완전히 떼주세요', '첫 번째 입력을 받았습니다.'], place_second: ['같은 손가락을 다시 올려주세요', '두 번째 입력이 일치하면 등록됩니다.'],
    cancelling: ['등록을 취소하고 있습니다', '센서 정리가 끝날 때까지 USB를 연결해두세요.'] };
let csrf, bootstrap, current, selectedDate, activePane = 'attendance', working = false, pollWorking = false,
    reasonTarget, manualTarget, enrollTarget, activeJobId, confirmation, lastEventId, lastJobNoticeId, clockAnchor, toastTimer, historyTarget, idTarget;
const koreaTime = value => value ? new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(value)) : '—';
let previewPeople = null;
const koreaDate = value => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).format(new Date(value));
const dateLabel = day => day.replaceAll('-', '. ');
function toast(message, tone = 'info') {
    const notice = $('toast'); clearTimeout(toastTimer);
    notice.classList.remove('visible'); notice.textContent = message; notice.dataset.tone = tone;
    void notice.offsetWidth; notice.classList.add('visible');
    toastTimer = setTimeout(() => notice.classList.remove('visible'), 5500);
}
function showPane(name) { activePane = name; $('attendance-pane').hidden = name !== 'attendance'; $('fingerprint-pane').hidden = name !== 'fingerprint'; $('attendance-tab').classList.toggle('active', name === 'attendance'); $('fingerprint-tab').classList.toggle('active', name === 'fingerprint'); }
async function api(path, body) {
    if (body?.studentId && current) body = { expectedPeopleRevision: current.peopleRevision, ...body };
    const response = await fetch(path, { cache: 'no-store', ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-FingerRoll-CSRF': csrf ?? '' }, body: JSON.stringify(body) }) });
    const value = await response.json();
    if (!response.ok) {
        if (response.status === 401 && value.code === 'LOGIN_REQUIRED') { $('app-shell').hidden = true; $('login-screen').hidden = false; }
        throw new Error(value.error ?? '요청을 완료하지 못했습니다.');
    }
    return value;
}
async function refresh() {
    if (pollWorking || $('app-shell').hidden) return;
    pollWorking = true;
    const requestedDate = selectedDate;
    try {
        const data = await api('/api/state' + (selectedDate ? '?date=' + encodeURIComponent(selectedDate) : ''));
        if (requestedDate === selectedDate) render(data);
    } catch (error) {
        $('connection').textContent = '연결을 확인할 수 없습니다. 최신 기록을 확인한 뒤 처리해주세요.';
        $('start-scan').disabled = true; $('enroll-start').disabled = true;
    } finally { pollWorking = false; }
}
async function mutate(path, body, message) {
    if (working) return null;
    working = true;
    try { const reply = await api(path, body); if (message) toast(message); await refresh(); return reply; }
    catch (error) { toast(error.message); return null; }
    finally { working = false; }
}
function button(label, action, className = 'secondary', disabled = false) {
    const element = Object.assign(document.createElement('button'), { type: 'button', textContent: label, className, disabled });
    element.addEventListener('click', action); return element;
}
function badge(value, label = statusNames[value] ?? value) { return Object.assign(document.createElement('span'), { className: 'status ' + value, textContent: label }); }
function personCell(person) {
    const cell = document.createElement('td');
    cell.append(Object.assign(document.createElement('strong'), { textContent: person.label }), Object.assign(document.createElement('small'), { textContent: person.studentId ?? person.id }));
    return cell;
}
function confirmAction(title, description, expected, action) {
    confirmation = { expected, action }; $('confirm-title').textContent = title; $('confirm-description').textContent = description;
    $('confirm-label').textContent = `확인을 위해 ${expected}을(를) 입력해주세요.`; $('confirm-value').value = ''; $('confirm-dialog').showModal();
}
function personRosterAction(id, action, attendanceDate = current.selectedJournal.day) {
    confirmAction(action === 'delete' ? '명단 삭제' : '명단 복원', action === 'delete' ?
        `${dateLabel(attendanceDate)} 출석 명단에서 제외합니다. 지문 등록은 유지하고, 원 출석 시각·이력은 보관합니다. 삭제한 명단에서 복원할 수 있습니다.` :
        `${dateLabel(attendanceDate)} 명단에 복원합니다. 기존 첫 출석과 지문 등록은 그대로 유지합니다.`, id,
        async () => !!await mutate('/api/people/roster', { studentId: id, confirmation: id, action, attendanceDate }, action === 'delete' ? '출석 명단에서 삭제했습니다. 지문은 그대로 유지됩니다.' : '명단을 복원했습니다.'));
}
function changeAttendanceStatus(row, attendanceDate, action) {
    const titles = { unconfirmed: '미확인으로 변경', restore: '출석 상태 복원', confirmed: '확인됨으로 변경', review_required: '지각 여부 확인으로 변경' };
    confirmAction(titles[action], ['confirmed', 'review_required'].includes(action) ?
        '담당자가 출석을 수기로 확인하는 작업입니다. 오늘 최초 기록이 없으면 현재 한국 시각으로 저장하고, 이미 있으면 최초 시각을 보존합니다. 확인 이력에 수기 작업으로 남깁니다.' : action === 'unconfirmed' ?
        '현재 출석 상태를 미확인으로 변경합니다. 원 인식 시각과 사유는 보관하고 변경 이력을 남깁니다. 반복 인식으로 정정 상태를 덮어쓰지 않으며 출석 상태 복원으로 되돌릴 수 있습니다.' :
        '미확인 정정을 해제하고 원 출석·사유에 따른 상태를 복원합니다. 최초 인식 시각은 변경하지 않습니다.', row.studentId,
        async () => {
            const reply = await mutate('/api/attendance/status', { attendanceDate, studentId: row.studentId, action, expectedCorrectionId: row.correctionRevision }, '출석 상태 변경 이력을 저장했습니다.');
            if (reply && historyTarget?.id === row.studentId && historyTarget.day === attendanceDate) await showHistory(attendanceDate, row.studentId, row.label);
            return !!reply;
        });
}
function openStudentId(person) {
    idTarget = { studentId: person.studentId ?? person.id, expectedPeopleRevision: current.peopleRevision };
    $('id-student').textContent = `${person.label} · ${idTarget.studentId}`;
    $('new-student-id').value = ''; updateIdPreview(); $('id-dialog').showModal(); $('new-student-id').focus();
}
function updateIdPreview() {
    const next = $('new-student-id').value.trim();
    const other = current?.people.find(person => person.id === next);
    $('id-preview').textContent = !next ? '새 ID를 입력해주세요.' : next === idTarget?.studentId ? '현재 ID와 다른 ID를 입력해주세요.' : other ?
        `${other.label} (${next}) 학생과 ID를 서로 바꿉니다. ${idTarget.studentId} ↔ ${next}` : `${idTarget?.studentId} → ${next}로 변경합니다.`;
    $('id-save').disabled = !next || next === idTarget?.studentId;
}
function render(data) {
    if (current && current.peopleRevision !== data.peopleRevision) {
        for (const id of ['id-dialog', 'reason-dialog', 'manual-dialog', 'confirm-dialog']) $(id).close();
        if (data.device.job?.status !== 'running') { $('enroll-dialog').close(); activeJobId = null; }
        historyTarget = null; idTarget = null; confirmation = null;
        $('history').replaceChildren(); $('audit-label').textContent = '학생의 ‘이력’을 눌러 확인해주세요.';
    }
    current = data; clockAnchor = { time: Date.parse(data.now), tick: performance.now() };
    $('connection').textContent = `서버 연결됨 · ${koreaTime(data.now)} 갱신 · 센서 연결 노트북에 자동 저장`;
    $('policy-banner').hidden = !!data.policy;
    const access = data.remoteAccess;
    $('remote-message').textContent = access?.message ?? '다른 기기 접속 설정을 확인해주세요.';
    $('remote-link').hidden = !access?.url && !access?.setupUrl;
    if (access?.ready && access.url) { $('remote-link').href = access.url; $('remote-link').textContent = access.url; }
    else if (access?.setupUrl) { $('remote-link').href = access.setupUrl; $('remote-link').textContent = '최초 HTTPS 연결 설정 열기'; }
    const d = data.device;
    $('device-chip').textContent = data.verificationOnly ? '검증 환경 · 가상 센서' : d.connecting ? '센서 연결 중' : d.connected ? '센서 연결됨' : '센서 미연결';
    $('device-chip').classList.toggle('offline', !d.connected);
    $('sensor-title').textContent = d.busy ? '센서 작업 중' : d.scanning ? '출석 인식 중' : d.connected ? '센서 연결됨' : '센서를 연결해주세요';
    $('sensor-message').textContent = d.error || (d.unmanaged || d.missing ? '센서와 사이트의 등록 목록이 다릅니다. 지문 관리에서 확인해주세요.' : d.lastEvent?.message) ||
        (d.connected ? '지문 등록 또는 출석 인식을 시작할 수 있습니다.' : 'USB로 연결한 뒤 센서 연결을 눌러주세요.');
    $('connect-device').textContent = d.connecting ? '연결 중…' : d.connected ? '센서 연결 해제' : '센서 연결';
    $('connect-device').disabled = d.connecting || d.busy;
    $('start-scan').hidden = d.scanning; $('stop-scan').hidden = !d.scanning;
    $('start-scan').disabled = !d.connected || d.busy || !data.policy || data.todayJournalState !== 'active';
    if (d.lastEvent && lastEventId !== d.lastEvent.id) { lastEventId = d.lastEvent.id; toast(d.lastEvent.message, ['unknown', 'damaged'].includes(d.lastEvent.kind) ? 'warning' : 'info'); }
    renderJournals(data);
    const snapshot = data.summary;
    const day = data.selectedJournal.day;
    $('journal-date').textContent = dateLabel(day) + (day === data.today ? ' · 오늘' : '');
    $('journal-note').textContent = day === data.today ? '현재 한국 시간으로 기록하고 있습니다.' : '저장된 날짜의 기록입니다. 출석 시각은 변경하지 않습니다.';
    $('find-date').max = data.today; $('find-date').value = day;
    $('delete-journal').disabled = !snapshot || d.busy;
    $('deleted-notice').hidden = !!snapshot;
    $('recorded').replaceChildren(document.createTextNode((snapshot?.counts.recorded ?? 0) + ' '), Object.assign(document.createElement('small'), { textContent: '/ ' + (snapshot?.counts.expected ?? 0) }));
    $('confirmed').textContent = snapshot ? snapshot.counts.present + snapshot.counts.excused : 0;
    $('review').textContent = snapshot?.counts.reviewRequired ?? 0;
    $('unconfirmed').textContent = snapshot && (snapshot.checklistOpen || snapshot.rows.some(row => row.manuallyUnconfirmed)) ? snapshot.counts.unconfirmed : '—';
    $('checklist').textContent = !snapshot ? '삭제된 기록 일지' : snapshot.checklistOpen ? `미확인 ${snapshot.counts.unconfirmed}명 · 사유 확인 후 출석 대기 ${snapshot.counts.reasonConfirmedAwaitingCheckIn}명` : '18:25부터 미확인 명단을 확인합니다.';
    const focus = document.activeElement?.closest('#roster button, #fingerprints button');
    const focusKey = focus && { id: focus.dataset.person, label: focus.textContent, table: focus.closest('tbody').id };
    const rows = (snapshot?.rows ?? []).map(row => {
        const tr = document.createElement('tr'); tr.append(personCell(row));
        if (row.fingerprintDamaged) tr.firstElementChild.append(badge('damaged', day === data.today ? '지문 손상' : '현재 지문 손상'));
        const status = document.createElement('td'); status.append(badge(row.status)); tr.append(status);
        tr.append(Object.assign(document.createElement('td'), { textContent: (row.manuallyUnconfirmed && row.firstRecognizedAt ? '원기록 ' : '') + koreaTime(row.firstRecognizedAt) }), Object.assign(document.createElement('td'), { textContent: row.reasonConfirmed ? reasonNames[row.reasonCode] : '확인 없음' }));
        const controls = Object.assign(document.createElement('div'), { className: 'row-actions' });
        controls.append(button('ID 변경', () => openStudentId(row), 'secondary', data.device.busy || data.device.connecting || !data.policy));
        if (day === data.today) controls.append(button('수기 출석', () => { manualTarget = row.studentId; $('manual-student').textContent = row.label + ' · ' + row.studentId; $('manual-dialog').showModal(); }, 'secondary', !data.policy));
        controls.append(button('사유 확인', () => { reasonTarget = { studentId: row.studentId, attendanceDate: day, expectedReviewId: row.reviewId }; $('reason-student').textContent = `${row.label} · ${dateLabel(day)}`; $('reason-code').value = row.reasonCode ?? 'reported_reason'; $('reason-dialog').showModal(); }));
        if (row.status === 'review_required' && row.reasonConfirmed) controls.append(button('지각 면제', () => mutate('/api/review', { studentId: row.studentId, attendanceDate: day, action: 'waive_lateness', expectedReviewId: row.reviewId }, '지각 면제 이력을 저장했습니다.')));
        if (row.reasonConfirmed) controls.append(button('사유 취소', () => mutate('/api/review', { studentId: row.studentId, attendanceDate: day, action: 'clear_reason', expectedReviewId: row.reviewId }, '사유 확인 취소 이력을 저장했습니다.')));
        controls.append(button('이력', () => showHistory(day, row.studentId, row.label), 'text-button'));
        if (['pending', 'unconfirmed', 'reason_confirmed'].includes(row.status)) {
            const canConfirm = day === data.today || !!row.firstRecognizedAt;
            controls.append(button('확인됨으로 변경', () => changeAttendanceStatus(row, day, 'confirmed'), 'secondary', !canConfirm));
            controls.append(button('지각 여부 확인으로 변경', () => changeAttendanceStatus(row, day, 'review_required'), 'secondary', !canConfirm));
        }
        if (['present', 'confirmed', 'excused', 'review_required', 'reason_confirmed'].includes(row.status)) controls.append(button('미확인으로 변경', () => changeAttendanceStatus(row, day, 'unconfirmed'), 'secondary'));
        if (row.hasStatusCorrection) controls.append(button('출석 상태 복원', () => changeAttendanceStatus(row, day, 'restore'), 'secondary'));
        controls.append(button('명단 삭제', () => personRosterAction(row.studentId, 'delete', day), 'danger-outline'));
        for (const control of controls.children) control.dataset.person = row.studentId;
        const cell = document.createElement('td'); cell.append(controls); tr.append(cell); return tr;
    });
    $('roster').replaceChildren(...rows); $('roster-empty').hidden = !snapshot || rows.length > 0;
    renderPeople(data);
    const removed = data.removedPeople ?? [];
    $('attendance-removed-title').textContent = `${dateLabel(day)} 삭제한 명단 ${removed.length}명`;
    $('attendance-removed-list').replaceChildren(...removed.map(person => {
        const item = document.createElement('li'); item.append(document.createTextNode(`${person.label} · ${person.id} `), button('명단 복원', () => personRosterAction(person.id, 'restore', day), 'secondary')); return item;
    }));
    if (focusKey) [...$(focusKey.table).querySelectorAll('button')].find(b => b.dataset.person === focusKey.id && b.textContent === focusKey.label)?.focus({ preventScroll: true });
    renderJob(d.job);
}
function renderJournals(data) {
    $('journal-list').replaceChildren(...data.journals.map(journal => {
        const item = button('', () => { selectedDate = journal.day; historyTarget = null; $('history').replaceChildren(); showPane('attendance'); refresh(); }, 'journal-item' + (data.selectedJournal.day === journal.day ? ' active' : ''));
        item.append(Object.assign(document.createElement('strong'), { textContent: dateLabel(journal.day) + (journal.day === data.today ? ' · 오늘' : '') }), Object.assign(document.createElement('small'), { textContent: `출석 ${journal.recorded} / ${journal.expected}` })); return item;
    }));
    $('trash-toggle').textContent = `휴지통 ${data.trash.length}개 ${$('trash-list').hidden ? '보기' : '닫기'}`;
    $('trash-list').replaceChildren(...data.trash.map(journal => {
        const div = Object.assign(document.createElement('div'), { className: 'trash-item' });
        div.append(Object.assign(document.createElement('p'), { textContent: dateLabel(journal.day) }),
            button('복원', () => journalAction(journal, 'restore'), 'secondary'), button('영구 삭제', () => journalAction(journal, 'purge'), 'danger-outline'));
        return div;
    }));
}
function journalAction(journal, action) {
    const texts = { trash: ['기록 일지 삭제', '휴지통으로 이동하며 복원할 수 있습니다. 오늘 일지를 삭제하면 복원하기 전까지 오늘의 출석 기록을 받지 않습니다.'], restore: ['기록 일지 복원', '최초 출석 시각과 확인 이력을 함께 복원합니다.'], purge: ['기록 일지 영구 삭제', '이 날짜의 출석·사유·명단 기록을 영구 삭제합니다. 복원할 수 없으며, 삭제한 날짜는 자동으로 다시 만들지 않습니다.'] };
    confirmAction(texts[action][0], texts[action][1], journal.day, async () => {
        const reply = await mutate('/api/journals', { date: journal.day, revision: journal.revision, action, confirmation: journal.day }, '일지 작업을 완료했습니다.');
        return !!reply;
    });
}
function renderPeople(data) {
    const all = data.people.filter(p => p.active);
    const query = $('people-search').value.trim().toLocaleLowerCase();
    const filter = $('people-filter').value;
    const active = all.filter(p => (!query || `${p.id} ${p.label}`.toLocaleLowerCase().includes(query)) &&
        (filter === 'all' || (filter === 'unregistered' && !p.fingerprint) || (filter === 'active' && p.fingerprint?.state === 'active' && !p.fingerprintDamaged) || (filter === 'damaged' && p.fingerprintDamaged) ||
        (filter === 'attention' && p.fingerprint && p.fingerprint.state !== 'active')));
    const registered = all.filter(p => p.fingerprint?.state === 'active').length;
    $('people-summary').textContent = `전체 ${all.length}명 · 등록됨 ${registered}명 · 미등록 ${all.filter(p => !p.fingerprint).length}명 · 검색 결과 ${active.length}명`;
    $('people-empty').hidden = active.length > 0;
    $('fingerprints').replaceChildren(...active.map(person => {
        const row = document.createElement('tr'); row.append(personCell(person));
        const state = document.createElement('td'); state.append(person.fingerprint ? badge(person.fingerprint.state) : badge('pending', '미등록')); row.append(state);
        if (person.fingerprintDamaged) state.append(document.createElement('br'), badge('damaged'));
        row.append(Object.assign(document.createElement('td'), { textContent: person.fingerprint ? koreaDate(person.fingerprint.expiresAt) + '까지' : '—' }));
        const actions = Object.assign(document.createElement('div'), { className: 'row-actions' });
        actions.append(button('ID 변경', () => openStudentId(person), 'secondary', data.device.busy || data.device.connecting || !data.policy));
        if (!person.fingerprint) actions.append(button('지문 등록', () => {
            enrollTarget = person.id; activeJobId = null; $('enroll-student').textContent = `${person.label} · ${person.id}`;
            $('enroll-consent').checked = false; $('enroll-before').hidden = false; $('enroll-progress').hidden = true;
            $('enroll-start').disabled = false; $('enroll-dialog').showModal();
        }, '', !data.device.connected || data.device.busy || !data.policy));
        else actions.append(button(person.fingerprint.state === 'active' ? '지문 삭제' : '센서 기록 정리', () => {
            confirmAction('지문 삭제', '센서에 저장된 이 학생의 지문을 삭제합니다. 출석 기록은 별도로 유지합니다. 실제 센서 삭제를 확인한 뒤 사이트의 연결 정보를 지웁니다.', person.id,
                async () => { const reply = await mutate('/api/fingerprints/delete', { studentId: person.id, confirmation: person.id }, '센서 삭제 확인을 진행합니다.'); return !!reply; });
        }, 'danger-outline', !data.device.connected || data.device.busy));
        if (person.fingerprint?.state === 'active' || person.fingerprintDamaged) actions.append(button(person.fingerprintDamaged ? '지문 사용 재개' : '지문 손상으로 표시', () => {
            confirmAction(person.fingerprintDamaged ? '지문 사용 재개' : '지문 손상 상태', person.fingerprintDamaged ?
                '등록 지문을 다시 자동 출석에 사용할 수 있게 합니다. 지문 등록 자체는 변경하지 않습니다.' :
                '이 학생의 지문 인식 결과를 자동 출석에 반영하지 않고 수기로 확인합니다. 지문을 삭제하지 않으며 손상 상세 사유는 저장하지 않습니다.', person.id,
                async () => !!await mutate('/api/fingerprints/damage', { studentId: person.id, damaged: !person.fingerprintDamaged }, '지문 사용 상태를 저장했습니다.'));
        }, 'secondary'));
        const removed = data.removedPeople?.some(p => p.id === person.id);
        const member = data.summary?.rows.some(row => row.studentId === person.id);
        actions.append(button(removed ? '명단 복원' : '명단 삭제', () => personRosterAction(person.id, removed ? 'restore' : 'delete'), removed ? 'secondary' : 'danger-outline', !data.summary || (!removed && !member)));
        for (const action of actions.children) action.dataset.person = person.id;
        const cell = document.createElement('td'); cell.append(actions); row.append(cell); return row;
    }));
    $('person-form').querySelector('button').disabled = !data.policy || data.device.busy;
    $('bulk-preview').disabled = !data.policy || data.device.busy;
    $('bulk-save').disabled = !previewPeople || !data.policy || data.device.busy;
    const removed = data.removedPeople ?? [];
    $('removed-people-title').textContent = `${dateLabel(data.selectedJournal.day)} 삭제한 명단 ${removed.length}명`;
    $('removed-people').replaceChildren(...removed.map(person => {
        const item = document.createElement('li'); item.append(document.createTextNode(`${person.label} · ${person.id} `),
            button('명단 복원', () => personRosterAction(person.id, 'restore'), 'secondary')); return item;
    }));
}
function renderJob(job) {
    if (!job) return;
    if (job.kind === 'delete' && job.status !== 'running' && lastJobNoticeId !== job.id) { lastJobNoticeId = job.id; toast(job.message); }
    if (!activeJobId || job.id !== activeJobId) return;
    const done = job.status !== 'running';
    const [title, detail] = stages[job.stage] ?? ['처리 중입니다', 'USB를 연결한 상태로 기다려주세요.'];
    $('enroll-stage').textContent = done ? job.status === 'done' ? '지문 등록 완료' : '등록을 완료하지 못했습니다' : title;
    $('enroll-detail').textContent = done ? job.message : detail;
    $('enroll-cancel').hidden = done; $('enroll-done').hidden = !done;
    $('enroll-cancel').disabled = job.stage === 'cancelling';
}
async function showHistory(day, id, label) {
    const revision = current.peopleRevision;
    historyTarget = { day, id }; $('audit-label').textContent = `${label} · ${dateLabel(day)}`;
    try {
        const events = await api(`/api/history?date=${encodeURIComponent(day)}&studentId=${encodeURIComponent(id)}`);
        if (revision !== current.peopleRevision || historyTarget?.day !== day || historyTarget?.id !== id) return;
        $('history').replaceChildren(...events.map(event => Object.assign(document.createElement('li'), { textContent: `${koreaDate(event.reviewedAt)} ${koreaTime(event.reviewedAt)} · ${event.action === 'student_id_changed' ? `학생 ID 변경 ${event.from} → ${event.to}${event.swapped ? ' (맞교환)' : ''}` : actionNames[event.action]}${event.reasonCode ? ' / ' + reasonNames[event.reasonCode] : ''}` })));
        if (!events.length) $('history').append(Object.assign(document.createElement('li'), { textContent: '확인 이력이 없습니다.' }));
    } catch (e) { toast(e.message); }
}
async function openSettings() {
    const policy = current?.policy;
    $('responsible-role').value = policy?.responsibleRole ?? ''; $('retention-days').value = policy?.retentionDays ?? 30;
    for (const key of ['approval-confirmed', 'separate-consent', 'alternative-attendance', 'restricted-access', 'deletion-procedure']) $(key).checked = !!policy;
    $('settings-error').textContent = ''; $('settings-dialog').showModal();
}
async function boot() {
    if (['http:', 'https:'].includes(location.protocol)) $('startup-link').href = location.origin + '/';
    if (location.protocol === 'file:') {
        $('startup-help').hidden = false; $('login-form').hidden = true;
        $('startup-message').textContent = '지금은 사이트가 아닌 HTML 파일을 열었습니다. 아래 실행 주소로 접속해주세요. 비밀번호는 실행된 사이트에서 입력합니다.';
        return;
    }
    try {
        bootstrap = await api('/api/bootstrap'); csrf = bootstrap.csrf;
        $('startup-help').hidden = true; $('login-form').hidden = false;
        $('login-form').querySelector('small').textContent = bootstrap.remoteAccess ? '관리자 전용 · 센서 연결 노트북이 켜져 있어야 합니다.' : '센서가 연결된 노트북의 관리 화면입니다.';
        $('login-title').textContent = bootstrap.needsSetup ? '처음 시작하기' : '관리자 로그인';
        $('login-help').textContent = bootstrap.needsSetup ? '출석·지문 관리를 보호할 관리자 비밀번호를 12자 이상으로 설정해주세요.' : '출석과 지문 정보를 관리하려면 로그인해주세요.';
        $('login-submit').textContent = bootstrap.needsSetup ? '관리자 설정하고 시작' : '로그인';
        $('password').autocomplete = bootstrap.needsSetup ? 'new-password' : 'current-password';
        $('app-shell').hidden = !bootstrap.authenticated; $('login-screen').hidden = bootstrap.authenticated;
        if (bootstrap.authenticated) await refresh();
    } catch (error) {
        $('login-form').hidden = true; $('startup-help').hidden = false;
        $('startup-message').textContent = '서버에 연결하지 못했습니다. 센서 연결 노트북에서 사이트가 실행 중인지 확인하고 실행 주소로 다시 접속해주세요.';
    }
}
$('login-form').addEventListener('submit', async event => {
    event.preventDefault(); $('login-submit').disabled = true; $('login-error').textContent = '';
    try { const result = await api(bootstrap.needsSetup ? '/api/setup' : '/api/login', { password: $('password').value }); csrf = result.csrf; $('password').value = ''; $('login-screen').hidden = true; $('app-shell').hidden = false; await refresh(); }
    catch (e) { $('login-error').textContent = e.message; } finally { $('login-submit').disabled = false; }
});
$('logout').addEventListener('click', async () => { if (await mutate('/api/logout', {})) { csrf = null; current = null; selectedDate = undefined; await boot(); } });
$('attendance-tab').addEventListener('click', () => showPane('attendance'));
$('fingerprint-tab').addEventListener('click', () => showPane('fingerprint'));
$('empty-manage').addEventListener('click', () => showPane('fingerprint'));
$('today-button').addEventListener('click', () => { selectedDate = undefined; showPane('attendance'); refresh(); });
$('find-button').addEventListener('click', async () => { const candidate = $('find-date').value; if (!candidate) return; try { const data = await api('/api/state?date=' + candidate); selectedDate = candidate; showPane('attendance'); render(data); } catch (e) { toast(e.message); } });
$('trash-toggle').addEventListener('click', () => { $('trash-list').hidden = !$('trash-list').hidden; if (current) renderJournals(current); });
$('delete-journal').addEventListener('click', () => journalAction(current.selectedJournal, 'trash'));
for (const id of ['settings-open', 'policy-open']) $(id).addEventListener('click', openSettings);
document.querySelectorAll('[data-close]').forEach(element => element.addEventListener('click', () => $(element.dataset.close).close()));
$('settings-form').addEventListener('submit', async event => {
    event.preventDefault(); const reply = await mutate('/api/policy', { responsibleRole: $('responsible-role').value, retentionDays: Number($('retention-days').value),
        approvalConfirmed: $('approval-confirmed').checked, separateConsent: $('separate-consent').checked, alternativeAttendance: $('alternative-attendance').checked,
        restrictedAccess: $('restricted-access').checked, deletionProcedure: $('deletion-procedure').checked }, '운영 설정을 저장했습니다.');
    if (reply) $('settings-dialog').close();
});
$('person-form').addEventListener('submit', async event => { event.preventDefault(); if (await mutate('/api/people', { studentId: $('student-id').value.trim(), label: $('student-label').value.trim() }, '학생을 추가했습니다.')) $('person-form').reset(); });
for (const id of ['people-search', 'people-filter']) $(id).addEventListener('input', () => { if (current) renderPeople(current); });
function clearBulkPreview() { previewPeople = null; $('bulk-save').disabled = true; $('bulk-result').textContent = ''; }
function bulkEntries() {
    return [...$('bulk-rows').children].map(row => ({ studentId: row.querySelector('.bulk-id').value.trim(), label: row.querySelector('.bulk-label').value.trim() })).filter(p => p.studentId || p.label);
}
function labelBulkRows() {
    [...$('bulk-rows').children].forEach((row, index) => {
        row.querySelector('.bulk-id').setAttribute('aria-label', `학생 ID ${index + 1}`);
        row.querySelector('.bulk-label').setAttribute('aria-label', `이름/표시 이름 ${index + 1}`);
        row.querySelector('button').setAttribute('aria-label', `입력 행 ${index + 1} 삭제`);
    });
}
function addBulkRow(person = {}) {
    if ($('bulk-rows').children.length >= 200) { toast('한 번에 최대 200명까지 입력할 수 있습니다.'); return; }
    const row = document.createElement('tr');
    for (const [key, className, placeholder, maxLength] of [['studentId', 'bulk-id', '예: S001', 64], ['label', 'bulk-label', '이름 또는 표시 이름', 40]]) {
        const input = Object.assign(document.createElement('input'), { type: 'text', className, placeholder, maxLength, value: person[key] ?? '', autocomplete: 'off' });
        if (key === 'studentId') { input.pattern = '[A-Za-z0-9][A-Za-z0-9_-]*'; input.spellcheck = false; }
        input.addEventListener('input', clearBulkPreview);
        const cell = document.createElement('td'); cell.append(input); row.append(cell);
    }
    const cell = document.createElement('td'); cell.append(button('행 삭제', () => { row.remove(); if (!$('bulk-rows').children.length) addBulkRow(); labelBulkRows(); clearBulkPreview(); }, 'text-button'));
    row.append(cell); $('bulk-rows').append(row); labelBulkRows(); clearBulkPreview();
}
$('bulk-add-row').addEventListener('click', () => addBulkRow());
$('bulk-load-paste').addEventListener('click', () => {
    const raw = $('bulk-people').value;
    const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim());
    const people = [];
    for (let index = 0; index < lines.length; index++) {
        const columns = lines[index].split(lines[index].includes('\t') ? '\t' : ',');
        if (index === 0 && ['학생 ID', 'studentId'].includes(columns[0]?.trim()) && ['표시 이름', '이름', '이름/표시 이름', 'label'].includes(columns[1]?.trim())) continue;
        if (columns.length !== 2) { $('bulk-result').textContent = `${index + 1}줄: 학생 ID와 표시 이름 두 열만 붙여넣어주세요.`; return; }
        people.push({ studentId: columns[0].trim(), label: columns[1].trim() });
    }
    if (!people.length || people.length > 200) { $('bulk-result').textContent = '한 번에 1~200명을 붙여넣어주세요.'; return; }
    $('bulk-rows').replaceChildren(); people.forEach(addBulkRow); $('bulk-people').value = '';
    $('bulk-result').textContent = `${people.length}명을 입력칸에 불러왔습니다. 수정 후 명단 확인을 눌러주세요.`;
});
$('bulk-preview').addEventListener('click', async () => {
    clearBulkPreview(); const people = bulkEntries();
    const raw = JSON.stringify(people);
    const reply = await mutate('/api/people/import', { people, previewOnly: true });
    if (raw !== JSON.stringify(bulkEntries())) return;
    if (reply) { previewPeople = people; $('bulk-result').textContent = `${reply.result.count}명 확인 완료. 내용을 검토한 뒤 ‘확인한 명단 추가’를 누르세요. 지문은 아직 등록되지 않습니다.`; $('bulk-save').disabled = false; }
    else $('bulk-result').textContent = '명단을 추가하지 않았습니다. 입력 내용과 중복 ID를 확인해주세요.';
});
$('bulk-save').addEventListener('click', async () => {
    if (!previewPeople) return;
    const people = previewPeople;
    const reply = await mutate('/api/people/import', { people, previewOnly: false });
    previewPeople = null; $('bulk-save').disabled = true;
    if (reply) { $('bulk-people').value = ''; $('bulk-rows').replaceChildren(); addBulkRow(); $('bulk-result').textContent = `${reply.result.count}명을 추가했습니다. 학생별 ‘지문 등록’을 진행해주세요.`; }
    else $('bulk-result').textContent = '명단을 추가하지 않았습니다. 다시 확인해주세요.';
});
$('connect-device').addEventListener('click', async () => {
    if (current?.device.connected) await mutate('/api/device/disconnect', {}, '센서 연결을 해제했습니다.');
    else { $('connect-device').disabled = true; $('connect-device').textContent = '연결 중…'; await mutate('/api/device/connect', {}, '센서가 연결됐습니다.'); await refresh(); }
});
$('start-scan').addEventListener('click', () => mutate('/api/device/start', {}, '출석 인식을 시작했습니다.'));
$('stop-scan').addEventListener('click', () => mutate('/api/device/stop', {}, '출석 인식을 중지했습니다.'));
$('reason-form').addEventListener('submit', async event => { event.preventDefault(); if (await mutate('/api/review', { ...reasonTarget, action: 'confirm_reason', reasonCode: $('reason-code').value }, '사유 확인을 기록했습니다.')) { $('reason-dialog').close(); if (historyTarget) showHistory(historyTarget.day, historyTarget.id, historyTarget.id); } });
$('manual-form').addEventListener('submit', async event => { event.preventDefault(); if (await mutate('/api/manual', { studentId: manualTarget, reason: $('manual-reason').value }, '오늘의 최초 출석 기록을 확인했습니다.')) $('manual-dialog').close(); });
$('new-student-id').addEventListener('input', updateIdPreview);
$('id-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!idTarget) return;
    const target = { ...idTarget, newStudentId: $('new-student-id').value.trim() };
    const reply = await mutate('/api/people/id', target, '학생 ID와 연결 기록을 함께 변경했습니다.');
    if (reply) $('id-dialog').close();
});
$('confirm-form').addEventListener('submit', async event => { event.preventDefault(); if ($('confirm-value').value !== confirmation.expected) { toast('확인 내용을 정확히 입력해주세요.'); return; } if (await confirmation.action()) $('confirm-dialog').close(); });
$('enroll-start').addEventListener('click', async () => {
    if (!$('enroll-consent').checked) { toast('등록 대상자의 동의와 보관 조건을 확인해주세요.'); return; }
    $('enroll-start').disabled = true;
    const reply = await mutate('/api/fingerprints/enroll', { studentId: enrollTarget, consentConfirmed: true });
    if (reply) { activeJobId = reply.result.id; $('enroll-before').hidden = true; $('enroll-progress').hidden = false; renderJob(reply.result); }
    else $('enroll-start').disabled = false;
});
$('enroll-cancel').addEventListener('click', () => mutate('/api/device/cancel', {}, '등록 취소와 센서 정리를 요청했습니다.'));
$('enroll-done').addEventListener('click', () => { $('enroll-dialog').close(); activeJobId = null; });
$('enroll-dialog').addEventListener('cancel', event => { if (current?.device.job?.id === activeJobId && current.device.job.status === 'running') { event.preventDefault(); toast('등록 취소 버튼으로 센서 정리를 완료해주세요.'); } });
setInterval(() => { if (clockAnchor) { const time = clockAnchor.time + performance.now() - clockAnchor.tick; $('real-clock').textContent = koreaTime(time); $('real-date').textContent = koreaDate(time); } }, 250);
addBulkRow(); boot(); setInterval(refresh, 1000);
