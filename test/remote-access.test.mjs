// AI-authored sharing checks. No external service, account, or real URL is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { validateRemoteConfig, readRemoteConfig, getTailscaleOrigin, startRemoteAccess } from '../src/remote-access.mjs';
const publicOrigin = 'https://fingerroll.synthetic-test.ts.net';
const config = { provider: 'tailscale', publicOrigin };
function fixture(options = {}) {
    const calls = [], child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.exitCode = null;
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0); calls.push('kill'); };
    const run = async (_file, args) => {
        calls.push(args);
        return { stdout: JSON.stringify(args[0] === 'status' ? { BackendState: 'Running', Self: { DNSName: 'fingerroll.synthetic-test.ts.net.' } } : options.existing ?? {}) };
    };
    return { calls, child, args: { config, localUrl: 'http://127.0.0.1:4320', run,
        spawnProcess: (_file, args, spawnOptions) => { calls.push({ args, spawnOptions }); return child; }, pause: async () => {}, attempts: 2,
        probe: async () => ({ ok: true, json: async () => ({ remoteAccess: true, needsSetup: false, authenticated: false }) }) } };
}
test('remote sharing accepts only explicit Tailscale HTTPS origins without credentials or paths', () => {
    assert.deepEqual(validateRemoteConfig(config), config);
    for (const value of ['http://fingerroll.synthetic-test.ts.net', 'https://other.example.com', publicOrigin + '/page', publicOrigin + '?token=private', 'https://user:pass@fingerroll.synthetic-test.ts.net', publicOrigin + ':8443']) assert.throws(() => validateRemoteConfig({ ...config, publicOrigin: value }));
    assert.throws(() => validateRemoteConfig({ ...config, token: 'never-needed' }));
});
test('remote status requires the logged-in device and never returns raw account errors', async () => {
    assert.equal(await getTailscaleOrigin({ run: fixture().args.run }), publicOrigin);
    await assert.rejects(getTailscaleOrigin({ run: async () => { throw Object.assign(new Error('private diagnostic'), { code: 'ENOENT' }); } }), /처음 한 번 설치/);
    await assert.rejects(getTailscaleOrigin({ run: async () => ({ stdout: JSON.stringify({ BackendState: 'NeedsLogin', Self: {} }) }) }), /로그인/);
});
test('absent remote config stays local and malformed configuration is rejected', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'fingerroll-remote-test-'));
    t.after(async () => { const target = resolve(folder); if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('fingerroll-remote-test-')) throw Error('Unsafe fixture cleanup'); await rm(target, { recursive: true, force: true }); });
    const path = join(folder, 'remote.json'); assert.equal(await readRemoteConfig(path), null);
    await writeFile(path, JSON.stringify(config)); assert.deepEqual(await readRemoteConfig(path), config);
    await writeFile(path, '{broken'); await assert.rejects(readRemoteConfig(path), /설정 파일/);
});
test('foreground sharing verifies an unauthenticated HTTPS bootstrap and stops only its own process', async () => {
    const f = fixture(); let requests = 0;
    const remote = await startRemoteAccess({ ...f.args, probe: async (url, options) => {
        assert.equal(url, publicOrigin + '/api/bootstrap'); assert.equal(options.redirect, 'error'); requests++;
        return requests === 1 ? { ok: false } : { ok: true, json: async () => ({ remoteAccess: true, needsSetup: false, authenticated: false }) };
    } });
    assert.equal(requests, 2); assert.equal(remote.url, publicOrigin);
    const spawn = f.calls.find(call => call.args); assert.deepEqual(spawn.args, ['funnel', '--https=443', 'http://127.0.0.1:4320']); assert.equal(spawn.spawnOptions.windowsHide, true);
    remote.stop(); assert.equal(f.calls.at(-1), 'kill'); assert.equal(f.calls.some(call => Array.isArray(call) && call.includes('reset')), false);
});
test('changed device identity or existing sharing configuration is never overwritten', async () => {
    const mismatch = fixture(); await assert.rejects(startRemoteAccess({ ...mismatch.args, config: { ...config, publicOrigin: 'https://different.synthetic-test.ts.net' } }), /주소가 바뀌/);
    assert.equal(mismatch.calls.some(call => call.args), false);
    const occupied = fixture({ existing: { TCP: { 443: { HTTPS: true } } } }); await assert.rejects(startRemoteAccess(occupied.args), /이미 사용 중/);
    assert.equal(occupied.calls.some(call => call.args), false);
});
test('unverified or unprotected remote bootstrap never reports a working link', async () => {
    for (const state of [{ remoteAccess: false, needsSetup: false }, { remoteAccess: true, needsSetup: true }, { remoteAccess: true, needsSetup: false, authenticated: true }]) {
        const f = fixture(); await assert.rejects(startRemoteAccess({ ...f.args, probe: async () => ({ ok: true, json: async () => state }) }), /確認|확인/);
        assert.equal(f.calls.at(-1), 'kill');
    }
});
test('shutdown abort and non-loopback destinations do not start public sharing', async () => {
    const f = fixture(), controller = new AbortController(); controller.abort();
    await assert.rejects(startRemoteAccess({ ...f.args, signal: controller.signal }), /중지/);
    assert.equal(f.calls.some(call => call.args), false);
    await assert.rejects(startRemoteAccess({ ...fixture().args, localUrl: 'http://192.168.1.5:4320' }), /로컬 서버/);
});
test('a stopped tunnel invalidates readiness and setup instructions stay scoped to the trusted provider', async () => {
    const f = fixture(); let failure, setup;
    const remote = await startRemoteAccess({ ...f.args, onFailure: value => { failure = value; }, onSetup: value => { setup = value; }, probe: async () => {
        f.child.stderr.emit('data', Buffer.from('Configure at https://login.tailscale.com/a/funnel?node=synthetic-only\n'));
        return { ok: true, json: async () => ({ remoteAccess: true, needsSetup: false, authenticated: false }) };
    } });
    assert.match(setup, /^https:\/\/login\.tailscale\.com\//);
    f.child.exitCode = 1; f.child.emit('exit', 1); assert.match(failure, /종료/); remote.stop();
});
