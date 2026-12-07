// AI-authored one-time configuration. Does not create accounts or accept terms.
import { mkdir, writeFile } from 'node:fs/promises';
import { getTailscaleOrigin, readRemoteConfig } from '../src/remote-access.mjs';
const directory = new URL('../local/fingerroll-live/', import.meta.url), path = new URL('remote.json', directory);
try {
    const publicOrigin = await getTailscaleOrigin();
    const prior = await readRemoteConfig(path);
    if (prior && prior.publicOrigin !== publicOrigin) throw new Error('기존 외부 주소와 현재 장치가 다릅니다. 설정 파일을 직접 확인해주세요.');
    await mkdir(directory, { recursive: true });
    if (!prior) await writeFile(path, JSON.stringify({ provider: 'tailscale', publicOrigin }, null, 2) + '\n', { flag: 'wx' });
    console.log('외부 주소 설정을 저장했습니다. 다음 서버 실행부터 HTTPS 연결을 함께 시작합니다.');
    console.log('최초 HTTPS·Funnel 허용이 필요하면 공식 Tailscale 설정에서 직접 완료해주세요.');
} catch (error) { console.error(error.message); process.exitCode = 1; }
