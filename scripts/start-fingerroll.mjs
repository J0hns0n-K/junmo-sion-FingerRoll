// AI-authored local real-clock application; private runtime files excluded from Git.
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startLiveServer } from '../src/live-server.mjs';
import { readRemoteConfig, startRemoteAccess } from '../src/remote-access.mjs';
if (process.argv.length > 2) throw new Error('추가 실행 옵션은 지원하지 않습니다.');
const directory = new URL('../local/fingerroll-live/', import.meta.url);
await mkdir(directory, { recursive: true });
let remoteConfig, remote;
const remoteInfo = { enabled: false, ready: false, url: null, message: '외부 접속은 처음 한 번 Tailscale 설치·로그인·주소 설정이 필요합니다.' };
try { remoteConfig = await readRemoteConfig(new URL('remote.json', directory)); } catch (error) { remoteInfo.message = error.message; }
remoteInfo.enabled = !!remoteConfig;
if (remoteConfig) remoteInfo.message = '외부 HTTPS 연결을 시작하고 있습니다.';
const controller = new AbortController();
const app = await startLiveServer({ port: 4320, databasePath: fileURLToPath(new URL('fingerroll.sqlite', directory)), publicOrigin: remoteConfig?.publicOrigin || process.env.FINGERROLL_PUBLIC_ORIGIN || null, remoteState: () => ({ ...remoteInfo }) });
console.log(`FingerRoll 출석체크: ${app.url}`);
console.log('최초 접속 시 관리자 비밀번호와 운영 조건을 설정해주세요. 대한민국 실제 시간을 사용합니다.');
let stopping = false;
const remoteTask = remoteConfig ? startRemoteAccess({ config: remoteConfig, localUrl: app.url, signal: controller.signal,
    onSetup: setupUrl => { remoteInfo.setupUrl = setupUrl; remoteInfo.message = '처음 한 번 Tailscale의 HTTPS·Funnel 허용을 직접 확인해주세요. 완료 후 서버를 다시 실행해주세요.'; },
    onFailure: message => { remoteInfo.ready = false; remoteInfo.url = null; remoteInfo.message = message; } }).then(value => {
        remote = value; if (stopping) { remote.stop(); return; }
        remoteInfo.ready = true; remoteInfo.url = value.url; remoteInfo.setupUrl = null; remoteInfo.message = '다른 기기에서 관리자 로그인으로 접속할 수 있습니다.';
        console.log('다른 기기 접속: ' + value.url);
    }).catch(error => { remoteInfo.message = error.message; console.log('외부 연결: ' + error.message); }) : Promise.resolve();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (stopping) return; stopping = true; controller.abort(); remote?.stop(); await remoteTask; await app.close(); });
