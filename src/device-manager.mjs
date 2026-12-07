// AI-authored application/device state machine. Mapping failures never create attendance.
import { randomUUID } from 'node:crypto';
import { SerialDevice } from './serial-device.mjs';
const messages = {
    device_not_found: '센서 보드를 USB로 연결해주세요.', multiple_devices: '센서 보드를 하나만 연결해주세요.',
    device_disconnected: '센서 연결이 끊겼습니다.', cancelled: '등록을 취소했습니다.', finger_timeout: '입력 시간이 지났습니다. 다시 시도해주세요.',
    slot_occupied: '이미 사용 중인 등록 위치입니다.', cleanup_not_confirmed: '센서 정리를 확인하지 못했습니다. 연결 후 해당 지문을 삭제해주세요.',
};
export function createDeviceManager(store, { transport = new SerialDevice(), now = Date.now } = {}) {
    let ready = null, connecting = false, scanning = false, busy = false, error = '', job = null, lastEvent = null, closed = false;
    const retentionAttempted = new Set();
    let workPending = Promise.resolve();
    const notice = (kind, message) => { lastEvent = { id: randomUUID(), kind, message, at: store.timestamp() }; };
    function matchingMappings() { return store.mappings().filter(m => m.deviceKey === ready?.deviceKey); }
    function issues() {
        if (!ready) return { unmanaged: 0, missing: 0 };
        const mappings = matchingMappings();
        return { unmanaged: ready.slots.filter(slot => !mappings.some(m => m.slot === slot)).length,
            missing: mappings.filter(m => !ready.slots.includes(m.slot)).length };
    }
    const state = () => ({ connected: !!ready && !!transport.ready, connecting, scanning, busy, error,
        capacity: ready?.capacity ?? null, ...issues(), job, lastEvent });
    async function syncInventory() {
        const inventory = await transport.rpc('inventory');
        if (!Array.isArray(inventory.slots)) throw new Error('device_invalid_reply');
        ready.slots = inventory.slots; return inventory.slots;
    }
    function requireDevice() {
        if (!ready || !transport.ready) throw new Error('device_disconnected');
        if (busy) throw new Error('device_busy');
    }
    async function runJob(kind, id, actor, work) {
        busy = true; scanning = false;
        job = { id: randomUUID(), kind, studentId: id, status: 'running', stage: 'preparing', message: '', startedAt: store.timestamp() };
        const current = job;
        workPending = (async () => {
            try { await work(current); current.status = 'done'; current.stage = 'done'; current.message = kind === 'enroll' ? '지문이 등록됐습니다.' : '센서의 지문 삭제를 확인했습니다.'; }
            catch (e) { current.status = 'failed'; current.message = messages[e.message] ?? '센서 작업을 완료하지 못했습니다. 연결 상태와 지문 관리 목록을 확인해주세요.'; error = current.message; }
            finally { busy = false; current.completedAt = store.timestamp(); }
        })();
        return current;
    }
    const manager = {
        state,
        async connect() {
            if (connecting || busy || ready) throw new Error('device_busy');
            connecting = true; error = '';
            try {
                ready = await transport.connect();
                retentionAttempted.clear();
                for (const mapping of matchingMappings()) {
                    if (mapping.state === 'enrolling') store.setFingerprintState(mapping.studentId, 'reconcile', 'SYSTEM');
                    if (mapping.state === 'active' && !ready.slots.includes(mapping.slot)) store.setFingerprintState(mapping.studentId, 'reconcile', 'SYSTEM');
                }
                return state();
            } catch (e) { error = messages[e.message] ?? '센서를 연결하지 못했습니다.'; ready = null; throw new Error(error); }
            finally { connecting = false; }
        },
        async disconnect() {
            if (busy) throw new Error('진행 중인 등록을 먼저 취소하고 완료 상태를 확인해주세요.');
            scanning = false; await transport.disconnect(); ready = null;
        },
        scanStart() {
            requireDevice(); store.requirePolicy();
            if (store.journal(store.ensureToday()).state !== 'active') throw new Error('오늘 일지를 먼저 복원해주세요.');
            const problem = issues();
            if (problem.unmanaged || problem.missing || matchingMappings().some(m => m.state !== 'active')) throw new Error('지문 목록에 확인이 필요한 기록이 있습니다. 먼저 정리해주세요.');
            if (!matchingMappings().some(m => m.state === 'active' && Date.parse(m.expiresAt) > now())) throw new Error('사용 가능한 지문을 먼저 등록해주세요.');
            scanning = true; error = ''; notice('ready', '손가락을 뗀 뒤 센서에 올려주세요.');
        },
        scanStop() { scanning = false; },
        async enroll(id, consentConfirmed, actor) {
            requireDevice(); store.requirePolicy(); store.requirePerson(id);
            if (consentConfirmed !== true) throw new Error('등록 대상자의 별도 동의 절차를 확인해주세요.');
            if (store.mappings().some(m => m.studentId === id)) throw new Error('기존 지문을 삭제한 뒤 다시 등록해주세요.');
            busy = true;
            let slot;
            try {
                await syncInventory();
                if (issues().unmanaged || issues().missing) throw new Error('센서와 사이트의 등록 목록을 먼저 확인해주세요.');
                slot = Array.from({ length: ready.capacity - 1 }, (_, i) => i + 1).find(n => !ready.slots.includes(n) && !matchingMappings().some(m => m.slot === n));
                if (!slot) throw new Error('센서 저장 공간이 부족합니다.');
                store.reserveFingerprint(id, ready.deviceKey, slot, actor);
            } finally { busy = false; }
            return runJob('enroll', id, actor, async current => {
                try {
                    const reply = await transport.rpc('enroll', { slot }, stage => { current.stage = stage; });
                    if (reply.stored !== true || reply.slot !== slot || !reply.slots?.includes(slot)) throw new Error('store_not_confirmed');
                    ready.slots = reply.slots; store.setFingerprintState(id, 'active', actor);
                } catch (e) {
                    try {
                        const slots = await syncInventory();
                        if (slots.includes(slot)) store.setFingerprintState(id, 'reconcile', actor);
                        else store.removeMapping(id, actor);
                    } catch { store.setFingerprintState(id, 'reconcile', actor); }
                    throw e;
                }
            });
        },
        async remove(id, actor) {
            requireDevice();
            const mapping = store.mappings().find(m => m.studentId === id);
            if (!mapping || mapping.deviceKey !== ready.deviceKey) throw new Error('등록할 때 사용한 센서를 연결해주세요.');
            store.setFingerprintState(id, 'delete_pending', actor);
            return runJob('delete', id, actor, async () => {
                const reply = await transport.rpc('delete', { slot: mapping.slot });
                if (reply.deleted !== true || !Array.isArray(reply.slots) || reply.slots.includes(mapping.slot)) throw new Error('delete_not_confirmed');
                ready.slots = reply.slots; store.removeMapping(id, actor);
            });
        },
        async cancel() {
            if (!job || job.status !== 'running' || job.kind !== 'enroll') throw new Error('취소할 등록 작업이 없습니다.');
            job.stage = 'cancelling'; return transport.rpc('cancel');
        },
        async close() {
            closed = true; scanning = false; clearInterval(timer);
            if (busy && job?.kind === 'enroll') { try { await manager.cancel(); } catch {} }
            if (busy) await new Promise(resolve => {
                const deadline = setTimeout(resolve, 15000);
                workPending.finally(() => { clearTimeout(deadline); resolve(); });
            });
            // Firmware has its own lease/cleanup; pending mappings survive an interrupted host.
            await transport.disconnect();
            await workPending;
        },
    };
    let ticking = false;
    const timer = setInterval(async () => {
        if (closed || ticking || connecting || busy || !ready || !transport.ready) {
            if (ready && !transport.ready) { ready = null; scanning = false; error = '센서 연결이 끊겼습니다.'; }
            return;
        }
        ticking = true;
        try {
            const expired = matchingMappings().find(m => Date.parse(m.expiresAt) <= now() && !retentionAttempted.has(m.studentId));
            if (expired) { retentionAttempted.add(expired.studentId); scanning = false; await manager.remove(expired.studentId, 'SYSTEM_RETENTION'); return; }
            if (!scanning) return;
            const reply = await transport.rpc('scan', {}, undefined, 5000);
            if (reply.kind === 'match') {
                const mapping = matchingMappings().find(m => m.slot === reply.slot && m.state === 'active' && Date.parse(m.expiresAt) > now());
                if (!mapping) { notice('unknown', '사이트에 연결된 유효한 등록 정보가 없습니다. 담당자에게 확인해주세요.'); return; }
                const result = store.checkIn(mapping.studentId, 'SENSOR', 'fingerprint');
                if (result.damaged) { notice('damaged', '지문 손상 상태여서 자동 출석을 반영하지 않았습니다. 담당자가 수기로 확인해주세요.'); return; }
                if (result.excluded) { notice('excluded', '이 날짜 명단에서 제외된 학생입니다. 출석을 추가하지 않았습니다.'); return; }
                notice(result.created ? 'recorded' : 'duplicate', result.created ? `${mapping.studentId} 출석을 기록했습니다.` : `${mapping.studentId} 오늘 첫 출석 기록을 유지했습니다.`);
            } else if (reply.kind === 'unknown') notice('unknown', '등록되지 않은 지문입니다. 수기 출석이나 담당자 확인을 이용해주세요.');
        } catch (e) { if (e.code === 'PERSON_INACTIVE') { notice('excluded', '사용 중인 명단에서 제외된 학생입니다.'); return; } scanning = false; error = messages[e.message] ?? e.message; notice('error', error); }
        finally { ticking = false; }
    }, 350);
    timer.unref();
    return manager;
}
