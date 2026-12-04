// AI-authored local real-clock application; private runtime files excluded from Git.
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startLiveServer } from '../src/live-server.mjs';
if (process.argv.length > 2) throw new Error('추가 실행 옵션은 지원하지 않습니다.');
const directory = new URL('../local/fingerroll-live/', import.meta.url);
await mkdir(directory, { recursive: true });
const app = await startLiveServer({ port: 4320, databasePath: fileURLToPath(new URL('fingerroll.sqlite', directory)), publicOrigin: process.env.FINGERROLL_PUBLIC_ORIGIN || null });
console.log(`FingerRoll 출석체크: ${app.url}`);
console.log('최초 접속 시 관리자 비밀번호와 운영 조건을 설정해주세요. 대한민국 실제 시간을 사용합니다.');
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (stopping) return; stopping = true; await app.close(); });
