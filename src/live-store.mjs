// AI-authored real-clock local application store. All runtime data stays in local/.
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { openAttendanceStore } from './daily-attendance.mjs';
import { koreanContext, validateDate, validateStudentId } from './attendance-rules.mjs';
import { validatePeopleBatch } from './roster-import.mjs';

const fail = (message, code = 'INVALID_INPUT', status = 400) => { throw Object.assign(new Error(message), { code, status }); };
export function openLiveStore(path, now = Date.now) {
    const attendance = openAttendanceStore(path, { allowLaterReviews: true });
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS live_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY,label TEXT NOT NULL,active INTEGER NOT NULL,created_at TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS journals(day TEXT PRIMARY KEY,state TEXT NOT NULL DEFAULT 'active',revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS journal_members(day TEXT NOT NULL,student_id TEXT NOT NULL,label TEXT NOT NULL,PRIMARY KEY(day,student_id)) STRICT;
      CREATE TABLE IF NOT EXISTS fingerprints(student_id TEXT PRIMARY KEY,device_key TEXT NOT NULL,slot INTEGER NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,UNIQUE(device_key,slot)) STRICT;
      CREATE TABLE IF NOT EXISTS operations(id INTEGER PRIMARY KEY,at TEXT NOT NULL,actor TEXT NOT NULL,kind TEXT NOT NULL,day TEXT,student_id TEXT,detail TEXT) STRICT;`);
    if (!db.prepare('PRAGMA table_info(journal_members)').all().some(column => column.name === 'removed_at')) db.exec('ALTER TABLE journal_members ADD COLUMN removed_at TEXT');
    if (!db.prepare('PRAGMA table_info(people)').all().some(column => column.name === 'fingerprint_damaged')) db.exec('ALTER TABLE people ADD COLUMN fingerprint_damaged INTEGER NOT NULL DEFAULT 0');
    const timestamp = () => new Date(now()).toISOString();
    const today = () => koreanContext(now()).attendanceDate;
    const getSetting = key => { const row = db.prepare('SELECT value FROM live_settings WHERE key=?').get(key); return row ? JSON.parse(row.value) : null; };
    const setSetting = (key, value) => db.prepare('INSERT INTO live_settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
    const audit = (actor, kind, day = null, studentId = null, detail = null) => db.prepare('INSERT INTO operations(at,actor,kind,day,student_id,detail) VALUES(?,?,?,?,?,?)').run(timestamp(), actor, kind, day, studentId, detail);
    const transaction = work => { db.exec('BEGIN IMMEDIATE'); try { const result = work(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; } };
    const people = () => db.prepare('SELECT id,label,active,created_at AS createdAt,fingerprint_damaged AS fingerprintDamaged FROM people ORDER BY id').all();
    const peopleRevision = () => getSetting('peopleRevision') ?? 0;
    const journal = day => db.prepare('SELECT day,state,revision,updated_at AS updatedAt FROM journals WHERE day=?').get(day);
    const touch = day => db.prepare('UPDATE journals SET revision=revision+1,updated_at=? WHERE day=?').run(timestamp(), day);
    function ensureToday() {
        const day = today();
        if (!journal(day)) transaction(() => {
            db.prepare('INSERT INTO journals(day,updated_at) VALUES(?,?)').run(day, timestamp());
            db.prepare('INSERT INTO journal_members(day,student_id,label) SELECT ?,id,label FROM people WHERE active=1').run(day);
        });
        return day;
    }
    function requireActive(day) {
        validateDate(day);
        const row = journal(day);
        if (!row) fail('저장된 기록 일지가 없습니다.', 'NO_JOURNAL', 404);
        if (row.state !== 'active') fail('삭제된 날짜입니다. 휴지통에서 복원한 뒤 다시 처리해주세요.', 'JOURNAL_DELETED', 409);
        return row;
    }
    function requirePerson(id) {
        validateStudentId(id);
        const row = db.prepare('SELECT * FROM people WHERE id=? AND active=1').get(id);
        if (!row) fail('사용 중인 학생 ID를 확인해주세요.', 'PERSON_INACTIVE');
        return row;
    }
    function savePolicy(input, actor) {
        if (!input || typeof input.responsibleRole !== 'string' || input.responsibleRole.trim().length < 2 || input.responsibleRole.length > 60 ||
            !Number.isInteger(input.retentionDays) || input.retentionDays < 1 || input.retentionDays > 365 ||
            !['approvalConfirmed', 'separateConsent', 'alternativeAttendance', 'restrictedAccess', 'deletionProcedure'].every(key => input[key] === true)) {
            fail('담당 역할, 보유기간과 운영 준비 항목을 모두 확인해주세요.');
        }
        const policy = { responsibleRole: input.responsibleRole.trim(), retentionDays: input.retentionDays,
            approvalConfirmed: true, separateConsent: true, alternativeAttendance: true, restrictedAccess: true,
            deletionProcedure: true, confirmedAt: timestamp(), confirmedBy: actor };
        transaction(() => { setSetting('policy', policy); audit(actor, 'policy_confirmed'); });
        return policy;
    }
    function requirePolicy() { const policy = getSetting('policy'); if (!policy) fail('운영 설정에서 승인·동의·대체 출석·보관 조건을 먼저 확인해주세요.', 'POLICY_REQUIRED', 409); return policy; }
    return {
        timestamp, today, ensureToday, people, peopleRevision, journal, getSetting, savePolicy, requirePolicy, requirePerson,
        changeStudentId({ studentId, newStudentId, expectedPeopleRevision }, actor) {
            requirePolicy(); validateStudentId(studentId); validateStudentId(newStudentId);
            if (studentId === newStudentId) fail('현재 ID와 다른 ID를 입력해주세요.');
            return transaction(() => {
                if (!Number.isSafeInteger(expectedPeopleRevision) || expectedPeopleRevision !== peopleRevision()) fail('학생 ID가 바뀌었습니다. 최신 명단을 확인한 뒤 다시 시도해주세요.', 'STALE_PEOPLE', 409);
                if (!db.prepare('SELECT 1 FROM people WHERE id=?').get(studentId)) fail('학생 ID를 확인해주세요.');
                const swapped = !!db.prepare('SELECT 1 FROM people WHERE id=?').get(newStudentId);
                // Move each complete identity, including removed/trash journals, in one SQLite transaction.
                // No template bytes, slot numbers, timestamps, statuses or review links are changed.
                const columns = [['people', 'id'], ['journal_members', 'student_id'], ['fingerprints', 'student_id'],
                    ['daily_attendance', 'student_id'], ['reason_reviews', 'student_id'], ['operations', 'student_id']];
                const temporary = '__id_change_' + randomBytes(24).toString('hex');
                for (const [table, column] of columns) {
                    if (db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`).get(temporary)) fail('ID 변경을 다시 시도해주세요.', 'ID_CONFLICT', 409);
                    if (!swapped && db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`).get(newStudentId)) fail('새 ID에 연결된 기존 기록을 먼저 확인해주세요.', 'ID_CONFLICT', 409);
                }
                const days = db.prepare('SELECT DISTINCT day FROM journal_members WHERE student_id IN (?,?)').all(studentId, newStudentId);
                const move = (from, to) => { for (const [table, column] of columns) db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`).run(to, from); };
                move(studentId, temporary);
                if (swapped) move(newStudentId, studentId);
                move(temporary, newStudentId);
                const revision = peopleRevision() + 1;
                setSetting('peopleRevision', revision);
                for (const { day } of days) touch(day);
                audit(actor, 'student_id_changed', null, newStudentId, JSON.stringify({ from: studentId, to: newStudentId, swapped }));
                if (swapped) audit(actor, 'student_id_changed', null, studentId, JSON.stringify({ from: newStudentId, to: studentId, swapped }));
                return { studentId: newStudentId, swapped, peopleRevision: revision };
            });
        },
        hasAdmin: () => !!getSetting('admin'),
        setupAdmin(password) {
            if (getSetting('admin')) fail('관리자가 이미 설정되어 있습니다.', 'SETUP_COMPLETE', 409);
            if (typeof password !== 'string' || password.length < 12 || password.length > 128) fail('관리자 비밀번호는 12~128자로 설정해주세요.');
            const salt = randomBytes(16).toString('hex');
            setSetting('admin', { salt, hash: scryptSync(password, salt, 64).toString('hex') });
        },
        checkPassword(password) {
            const admin = getSetting('admin');
            if (!admin || typeof password !== 'string' || password.length > 128) return false;
            return timingSafeEqual(scryptSync(password, admin.salt, 64), Buffer.from(admin.hash, 'hex'));
        },
        addPerson(id, label, actor) {
            requirePolicy(); validateStudentId(id);
            if (typeof label !== 'string' || label.trim().length < 1 || label.length > 40 || /[\x00-\x1f]/.test(label)) fail('표시 이름은 1~40자로 입력해주세요.');
            const day = ensureToday(); requireActive(day);
            transaction(() => {
                if (db.prepare('SELECT 1 FROM people WHERE id=?').get(id)) fail('이미 사용한 ID입니다. 다른 ID를 입력해주세요.');
                db.prepare('INSERT INTO people(id,label,active,created_at) VALUES(?,?,1,?)').run(id, label.trim(), timestamp());
                db.prepare('INSERT INTO journal_members(day,student_id,label) VALUES(?,?,?)').run(day, id, label.trim());
                setSetting('peopleRevision', peopleRevision() + 1);
                touch(day); audit(actor, 'person_added', day, id);
            });
        },
        importPeople(people, actor, previewOnly = true) {
            requirePolicy();
            const entries = validatePeopleBatch(people);
            const validateExisting = () => {
                const exists = db.prepare('SELECT 1 FROM people WHERE id=?');
                entries.forEach((person, index) => { if (exists.get(person.studentId)) fail(`${index + 1}번째 학생: 이미 사용한 ID입니다. 기존 학생을 덮어쓰지 않습니다.`, 'PERSON_EXISTS', 409); });
            };
            if (previewOnly) { validateExisting(); return { preview: true, count: entries.length }; }
            const day = ensureToday();
            return transaction(() => {
                requireActive(day); validateExisting();
                const person = db.prepare('INSERT INTO people(id,label,active,created_at) VALUES(?,?,1,?)');
                const member = db.prepare('INSERT INTO journal_members(day,student_id,label) VALUES(?,?,?)');
                for (const entry of entries) {
                    person.run(entry.studentId, entry.label, timestamp()); member.run(day, entry.studentId, entry.label);
                    audit(actor, 'person_added', day, entry.studentId);
                }
                setSetting('peopleRevision', peopleRevision() + 1);
                touch(day);
                return { preview: false, count: entries.length };
            });
        },
        removedPeople(day = ensureToday()) {
            validateDate(day);
            if (journal(day)?.state !== 'active') return [];
            const removed = db.prepare('SELECT student_id AS id,label FROM journal_members WHERE day=? AND removed_at IS NOT NULL').all(day);
            if (day === today()) for (const person of people().filter(p => !p.active)) if (!removed.some(p => p.id === person.id)) removed.push(person);
            return removed.sort((a, b) => a.id.localeCompare(b.id));
        },
        changePersonRoster(id, action, actor, attendanceDate = ensureToday()) {
            requirePolicy(); validateStudentId(id);
            if (!['delete', 'restore'].includes(action)) fail('명단 작업을 확인해주세요.');
            const day = attendanceDate;
            return transaction(() => {
                requireActive(day);
                const person = db.prepare('SELECT * FROM people WHERE id=?').get(id);
                if (!person) fail('학생 ID를 확인해주세요.');
                if (!db.prepare('SELECT 1 FROM journal_members WHERE day=? AND student_id=?').get(day, id) && (action === 'delete' || day !== today())) fail('해당 날짜 명단의 학생이 아닙니다.');
                if (action === 'delete') {
                    db.prepare('UPDATE journal_members SET removed_at=? WHERE day=? AND student_id=? AND removed_at IS NULL').run(timestamp(), day, id);
                } else {
                    if (day === today()) db.prepare('UPDATE people SET active=1 WHERE id=?').run(id);
                    db.prepare('INSERT INTO journal_members(day,student_id,label) VALUES(?,?,?) ON CONFLICT(day,student_id) DO UPDATE SET removed_at=NULL').run(day, id, person.label);
                }
                touch(day); audit(actor, 'person_roster_' + action, day, id);
                return { action, attendanceDate: day };
            });
        },
        deactivate(id, actor) {
            requirePerson(id);
            if (db.prepare('SELECT 1 FROM fingerprints WHERE student_id=?').get(id)) fail('센서의 지문을 먼저 삭제해주세요.', 'FINGERPRINT_EXISTS', 409);
            transaction(() => { db.prepare('UPDATE people SET active=0 WHERE id=?').run(id); audit(actor, 'person_deactivated', null, id); });
        },
        listJournals(state = 'active') {
            ensureToday();
            return db.prepare(`SELECT j.day,j.state,j.revision,j.updated_at AS updatedAt,
                (SELECT count(*) FROM daily_attendance d JOIN journal_members m ON m.day=d.attendance_date AND m.student_id=d.student_id WHERE d.attendance_date=j.day AND m.removed_at IS NULL AND COALESCE((SELECT kind FROM operations o WHERE o.day=d.attendance_date AND o.student_id=d.student_id AND o.kind IN ('attendance_unconfirmed','attendance_restored','attendance_confirmed','attendance_review_required') ORDER BY id DESC LIMIT 1),'')<>'attendance_unconfirmed') AS recorded,
                (SELECT count(*) FROM journal_members m WHERE m.day=j.day AND m.removed_at IS NULL) AS expected
                FROM journals j WHERE j.state=? ORDER BY day DESC`).all(state);
        },
        summary(day = ensureToday()) {
            requireActive(day);
            const members = db.prepare('SELECT student_id AS studentId,label FROM journal_members WHERE day=? AND removed_at IS NULL ORDER BY student_id').all(day);
            const current = timestamp();
            const asOf = day === today() ? current : new Date(Date.parse(day + 'T23:59:59.999+09:00')).toISOString();
            const snapshot = attendance.getRosterSummary({ attendanceDate: day, expectedStudentIds: members.map(p => p.studentId), asOf }, { reviewAsOf: current });
            const labels = new Map(members.map(p => [p.studentId, p.label]));
            const corrections = new Map(db.prepare("SELECT id,student_id,kind FROM operations WHERE day=? AND kind IN ('attendance_unconfirmed','attendance_restored','attendance_confirmed','attendance_review_required') ORDER BY id").all(day).map(event => [event.student_id, event]));
            const damage = new Map(people().map(person => [person.id, !!person.fingerprintDamaged]));
            const rows = snapshot.rows.map(row => {
                const correction = corrections.get(row.studentId);
                const manuallyUnconfirmed = correction?.kind === 'attendance_unconfirmed';
                const manualStatus = { attendance_confirmed: 'confirmed', attendance_review_required: 'review_required' }[correction?.kind];
                return { ...row, label: labels.get(row.studentId), correctionRevision: correction?.id ?? 0, manuallyUnconfirmed, hasStatusCorrection: !!correction && correction.kind !== 'attendance_restored', fingerprintDamaged: damage.get(row.studentId) ?? false,
                    ...(manualStatus ? { status: manualStatus } : {}),
                    ...(manuallyUnconfirmed ? { status: 'unconfirmed', hasAttendance: false } : {}) };
            });
            const filtered = status => rows.filter(row => row.status === status);
            return { ...snapshot, rows, unconfirmed: filtered('unconfirmed'), awaitingCheckInWithReason: filtered('reason_confirmed'), needsReview: filtered('review_required'),
                counts: { expected: rows.length, recorded: rows.filter(row => row.hasAttendance).length, present: filtered('present').length + filtered('confirmed').length, excused: filtered('excused').length,
                    reviewRequired: filtered('review_required').length, unconfirmed: filtered('unconfirmed').length, pending: filtered('pending').length, reasonConfirmedAwaitingCheckIn: filtered('reason_confirmed').length }, revision: journal(day).revision };
        },
        setAttendanceStatus({ attendanceDate, studentId, action, expectedCorrectionId }, actor) {
            requirePolicy(); validateStudentId(studentId);
            const actionAt = timestamp(), actionDay = koreanContext(Date.parse(actionAt)).attendanceDate;
            if (!['unconfirmed', 'restore', 'confirmed', 'review_required'].includes(action) || !Number.isSafeInteger(expectedCorrectionId) || expectedCorrectionId < 0) fail('상태 변경 내용을 확인해주세요.');
            requireActive(attendanceDate);
            const before = this.summary(attendanceDate).rows.find(row => row.studentId === studentId);
            if (!before) fail('해당 날짜 명단의 학생이 아닙니다.');
            if (before.correctionRevision !== expectedCorrectionId) fail('상태가 바뀌었습니다. 최신 내용을 다시 확인해주세요.', 'STALE_CORRECTION', 409);
            if (['confirmed', 'review_required'].includes(action)) {
                if (!['pending', 'unconfirmed', 'reason_confirmed'].includes(before.status)) fail('미확인 상태에서 수기로 확인해주세요.');
                if (!before.firstRecognizedAt) {
                    if (attendanceDate !== actionDay) fail('인식 기록이 없는 과거 날짜에는 출석 시각을 만들 수 없습니다.');
                    requirePerson(studentId);
                    const checkIn = attendance.recordCheckIn({ studentId, recognizedAt: actionAt });
                    if (checkIn.created) { touch(attendanceDate); audit(actor, 'check_in', attendanceDate, studentId, 'staff_confirmed'); }
                }
            }
            return transaction(() => {
                requireActive(attendanceDate);
                const row = this.summary(attendanceDate).rows.find(row => row.studentId === studentId);
                if (!row) fail('해당 날짜 명단의 학생이 아닙니다.');
                if (row.correctionRevision !== expectedCorrectionId) fail('상태가 바뀌었습니다. 최신 내용을 다시 확인해주세요.', 'STALE_CORRECTION', 409);
                if (action === 'unconfirmed' && !['present', 'confirmed', 'excused', 'review_required', 'reason_confirmed'].includes(row.status)) fail('확인된 상태에서 미확인으로 변경할 수 있습니다.');
                if (action === 'restore' && !row.hasStatusCorrection) fail('수기로 정정한 상태가 아닙니다.');
                const kind = { unconfirmed: 'attendance_unconfirmed', restore: 'attendance_restored', confirmed: 'attendance_confirmed', review_required: 'attendance_review_required' }[action];
                audit(actor, kind, attendanceDate, studentId); touch(attendanceDate);
                return { action };
            });
        },
        checkIn(id, actor, source = 'fingerprint') {
            requirePolicy(); const person = requirePerson(id);
            const day = ensureToday(); requireActive(day);
            const member = db.prepare('SELECT removed_at FROM journal_members WHERE day=? AND student_id=?').get(day, id);
            if (!member || member.removed_at) return { created: false, excluded: true };
            if (source === 'fingerprint' && person.fingerprint_damaged) return { created: false, damaged: true };
            const result = attendance.recordCheckIn({ studentId: id, recognizedAt: timestamp() });
            if (result.created) { touch(day); audit(actor, 'check_in', day, id, source); }
            return result;
        },
        review(input, actor) {
            requireActive(input.attendanceDate);
            if (!db.prepare('SELECT 1 FROM journal_members WHERE day=? AND student_id=? AND removed_at IS NULL').get(input.attendanceDate, input.studentId)) fail('해당 날짜 명단의 학생이 아닙니다.');
            const result = attendance.recordReview({ ...input, reviewerId: actor, reviewedAt: timestamp() });
            touch(input.attendanceDate); audit(actor, 'review', input.attendanceDate, input.studentId, input.action); return result;
        },
        history(input) {
            const reviews = attendance.listReviewHistory(input);
            const corrections = db.prepare("SELECT at AS reviewedAt,kind AS action,actor AS reviewerId FROM operations WHERE day=? AND student_id=? AND kind IN ('attendance_unconfirmed','attendance_restored','attendance_confirmed','attendance_review_required','person_roster_delete','person_roster_restore') ORDER BY id").all(input.attendanceDate, input.studentId);
            const identityChanges = db.prepare("SELECT at AS reviewedAt,kind AS action,actor AS reviewerId,detail FROM operations WHERE student_id=? AND kind='student_id_changed' ORDER BY id").all(input.studentId).map(event => ({ ...event, ...JSON.parse(event.detail), detail: undefined }));
            return [...reviews, ...corrections, ...identityChanges].sort((a, b) => Date.parse(a.reviewedAt) - Date.parse(b.reviewedAt));
        },
        changeJournal(day, action, revision, actor) {
            validateDate(day);
            return transaction(() => {
                const row = journal(day);
                if (!row || row.revision !== revision) fail('일지가 바뀌었습니다. 최신 내용을 다시 확인해주세요.', 'STALE_JOURNAL', 409);
                if (action === 'trash' && row.state === 'active') db.prepare("UPDATE journals SET state='trash' WHERE day=?").run(day);
                else if (action === 'restore' && row.state === 'trash') db.prepare("UPDATE journals SET state='active' WHERE day=?").run(day);
                else if (action === 'purge' && row.state === 'trash') {
                    db.prepare('DELETE FROM daily_attendance WHERE attendance_date=?').run(day);
                    db.prepare('DELETE FROM reason_reviews WHERE attendance_date=?').run(day);
                    db.prepare('DELETE FROM journal_members WHERE day=?').run(day);
                    db.prepare("UPDATE journals SET state='purged' WHERE day=?").run(day);
                    // Remove identifying audit details for this date; retain only deletion metadata.
                    db.prepare('DELETE FROM operations WHERE day=?').run(day);
                } else fail('현재 일지 상태에서는 처리할 수 없습니다.');
                touch(day); audit(actor, 'journal_' + action, day);
            });
        },
        mappings: () => db.prepare('SELECT student_id AS studentId,device_key AS deviceKey,slot,state,created_at AS createdAt,expires_at AS expiresAt FROM fingerprints ORDER BY student_id').all(),
        reserveFingerprint(id, deviceKey, slot, actor) {
            const policy = requirePolicy(); requirePerson(id);
            if (!Number.isSafeInteger(slot) || slot < 1 || slot > 2047) fail('등록 위치가 올바르지 않습니다.');
            if (db.prepare('SELECT 1 FROM fingerprints WHERE student_id=? OR (device_key=? AND slot=?)').get(id, deviceKey, slot)) fail('등록 또는 정리 중인 지문이 있습니다.', 'FINGERPRINT_EXISTS', 409);
            const expires = new Date(now() + policy.retentionDays * 86400000).toISOString();
            db.prepare("INSERT INTO fingerprints VALUES(?,?,?,'enrolling',?,?)").run(id, deviceKey, slot, timestamp(), expires);
            audit(actor, 'fingerprint_reserved', null, id);
        },
        setFingerprintState(id, state, actor) {
            if (!['active', 'enrolling', 'delete_pending', 'reconcile'].includes(state)) fail('잘못된 지문 상태입니다.');
            db.prepare('UPDATE fingerprints SET state=? WHERE student_id=?').run(state, id); audit(actor, 'fingerprint_' + state, null, id);
        },
        setFingerprintDamage(id, damaged, actor) {
            requirePolicy(); requirePerson(id);
            if (typeof damaged !== 'boolean') fail('지문 사용 상태를 확인해주세요.');
            return transaction(() => {
                if (damaged && !db.prepare("SELECT 1 FROM fingerprints WHERE student_id=? AND state='active'").get(id)) fail('등록이 완료된 지문에만 손상 상태를 표시할 수 있습니다.', 'NO_ACTIVE_FINGERPRINT', 409);
                db.prepare('UPDATE people SET fingerprint_damaged=? WHERE id=?').run(damaged ? 1 : 0, id);
                audit(actor, damaged ? 'fingerprint_damaged' : 'fingerprint_use_resumed', null, id);
                return { damaged };
            });
        },
        removeMapping(id, actor) { db.prepare('DELETE FROM fingerprints WHERE student_id=?').run(id); db.prepare('UPDATE people SET fingerprint_damaged=0 WHERE id=?').run(id); audit(actor, 'fingerprint_removed', null, id); },
        close() { attendance.close(); db.close(); },
    };
}
