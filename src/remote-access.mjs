// AI-authored opt-in HTTPS sharing. Runtime addresses/configuration stay in local/.
import { readFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
const exec = promisify(execFile);
export const tailscaleExecutable = process.platform === 'win32' ? join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe') : 'tailscale';
const failure = message => new Error(message);
export function validateRemoteConfig(config) {
    if (!config || config.provider !== 'tailscale' || Object.keys(config).sort().join(',') !== 'provider,publicOrigin' || typeof config.publicOrigin !== 'string') throw failure('외부 접속 설정을 확인해주세요.');
    let url; try { url = new URL(config.publicOrigin); } catch { throw failure('외부 접속 주소가 올바르지 않습니다.'); }
    if (url.protocol !== 'https:' || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/.test(url.hostname) || url.origin !== config.publicOrigin || url.pathname !== '/' || url.search || url.hash || url.username || url.password || url.port) throw failure('이 장치의 Tailscale HTTPS 주소만 사용할 수 있습니다.');
    return { provider: 'tailscale', publicOrigin: url.origin };
}
export async function readRemoteConfig(path) {
    try { return validateRemoteConfig(JSON.parse(await readFile(path, 'utf8'))); }
    catch (error) { if (error.code === 'ENOENT') return null; throw failure('외부 접속 설정 파일을 확인해주세요. 로컬 접속은 계속 사용할 수 있습니다.'); }
}
export async function getTailscaleOrigin({ run = exec, executable = tailscaleExecutable } = {}) {
    let stdout;
    try { ({ stdout } = await run(executable, ['status', '--json'], { timeout: 6000, windowsHide: true, maxBuffer: 1024 * 1024 })); }
    catch (error) { if (error.code === 'ENOENT') throw failure('Tailscale을 처음 한 번 설치하고 로그인해주세요.'); stdout = error.stdout; }
    let status; try { status = JSON.parse(stdout); } catch { throw failure('Tailscale 실행 상태를 확인해주세요.'); }
    if (status.BackendState !== 'Running') throw failure('Tailscale에 처음 한 번 로그인하고 이 노트북을 연결해주세요.');
    const name = typeof status.Self?.DNSName === 'string' ? status.Self.DNSName.replace(/\.$/, '').toLowerCase() : '';
    return validateRemoteConfig({ provider: 'tailscale', publicOrigin: 'https://' + name }).publicOrigin;
}
export async function startRemoteAccess({ config, localUrl, signal, run = exec, executable = tailscaleExecutable, spawnProcess = spawn, probe = fetch, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), attempts = 20, onFailure = () => {}, onSetup = () => {} } = {}) {
    const selected = validateRemoteConfig(config), target = new URL(localUrl);
    if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port || target.pathname !== '/' || target.search || target.hash || target.username || target.password) throw failure('외부 연결 대상은 이 노트북의 로컬 서버여야 합니다.');
    const activeOrigin = await getTailscaleOrigin({ run, executable });
    if (activeOrigin !== selected.publicOrigin) throw failure('Tailscale 계정 또는 장치 주소가 바뀌었습니다. 외부 접속 설정을 다시 확인해주세요.');
    let existing;
    try { const result = await run(executable, ['funnel', 'status', '--json'], { timeout: 6000, windowsHide: true, maxBuffer: 1024 * 1024 }); existing = JSON.parse(result.stdout); }
    catch { throw failure('기존 Tailscale 연결 설정을 조회하지 못했습니다.'); }
    if (['TCP', 'Web', 'AllowFunnel', 'Foreground'].some(key => Object.keys(existing?.[key] ?? {}).length)) throw failure('이미 사용 중인 Tailscale 공유 설정이 있습니다. 기존 연결을 변경하지 않았습니다.');
    if (signal?.aborted) throw failure('외부 연결 시작을 중지했습니다.');
    const child = spawnProcess(executable, ['funnel', '--https=443', localUrl], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let spawnError, stopped = false, ready = false;
    let setupText = '', lastSetup;
    const setupOutput = data => {
        setupText = (setupText + data.toString()).slice(-8192);
        const candidate = /https:\/\/login\.tailscale\.com\/[^\s<>"']+/.exec(setupText)?.[0];
        if (candidate && candidate !== lastSetup) { lastSetup = candidate; onSetup(candidate); }
    };
    child.stdout?.on('data', setupOutput); child.stderr?.on('data', setupOutput);
    child.on('error', () => { spawnError = true; });
    child.on('exit', () => { if (ready && !stopped) onFailure('외부 연결이 종료됐습니다. Tailscale 상태를 확인해주세요.'); });
    const stop = () => { stopped = true; if (child.exitCode === null) child.kill(); };
    try {
        for (let n = 0; n < attempts; n++) {
            if (signal?.aborted || spawnError || child.exitCode !== null) throw failure('외부 연결을 시작하지 못했습니다. Tailscale의 HTTPS·Funnel 허용 상태를 확인해주세요.');
            try {
                const response = await probe(selected.publicOrigin + '/api/bootstrap', { redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(2500), ...(signal ? [signal] : [])]) });
                const state = response.ok ? await response.json() : null;
                if (state?.remoteAccess === true && state.needsSetup === false && state.authenticated === false && child.exitCode === null && !signal?.aborted) { ready = true; return { url: selected.publicOrigin, stop }; }
            } catch { /* No raw network, login, account or device details are logged. */ }
            await pause(500);
        }
        throw failure('외부 HTTPS 연결을 확인하지 못했습니다. 처음 한 번 HTTPS·Funnel 허용 설정을 완료해주세요.');
    } catch (error) { stop(); throw error; }
}
