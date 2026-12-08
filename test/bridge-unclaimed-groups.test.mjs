import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);
const supported = ['linux', 'darwin'].includes(process.platform);

async function status(pid, token) {
  if (process.platform === 'linux') {
    let raw;
    try { raw = await readFile(`/proc/${pid}/stat`, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return null; throw error; }
    const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
    return { pid, state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), start: fields[19], tagged: true };
  }
  try {
    const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', 'pid=,ppid=,pgid=,stat=,lstart=,args='], { env: { LC_ALL: 'C' }, timeout: 2000 });
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*?)\s*$/.exec(stdout);
    if (!match) throw new Error(`Cannot parse process identity for ${pid}`);
    return { pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]), state: match[4], start: match[5], tagged: match[6].includes(token) };
  } catch (error) {
    if (error.code === 1 && !error.stdout?.trim()) return null;
    throw error;
  }
}

function matches(actual, expected) {
  return !!actual && !!expected && actual.pid === expected.pid && actual.start === expected.start && actual.tagged && !/^[ZX]/.test(actual.state);
}

function privateLeader(state, pid) {
  return !!state && state.tagged && state.group === pid && (process.platform === 'linux' ? state.session === pid : state.state.includes('s'));
}

async function until(check, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  do { const result = await check(); if (result) return result; await sleep(25); } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function marker(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function gone(path) {
  try { await lstat(path); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

function signal(pid, name) {
  try { process.kill(pid, name); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

// 使用仍存活且启动身份匹配的组成员作为锚点，避免向已复用的进程组发信号。
async function cleanupGroup(group, identities, token) {
  if (!Number.isSafeInteger(group) || group <= 0) return;
  for (const identity of identities.filter(Boolean)) {
    const current = await status(identity.pid, token);
    if (matches(current, identity) && current.group === group && (process.platform !== 'linux' || current.session === group)) {
      signal(-group, 'SIGKILL');
      await until(async () => (await Promise.all(identities.filter(Boolean).map(async item => !matches(await status(item.pid, token), item)))).every(Boolean), 'owned process group cleanup');
      return;
    }
  }
}

const providerSource = String.raw`
const { spawn, execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const { join } = require('node:path');
function identity(pid) {
  if (process.platform === 'linux') {
    const raw = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
    return { pid, start: fields[19] };
  }
  const row = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { LC_ALL: 'C' } }).trim();
  return { pid, start: row };
}
const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)', process.env.HOME], { stdio: 'ignore' });
writeFileSync(process.env.MARKER, JSON.stringify({ provider: identity(process.pid), helper: identity(helper.pid) }));
const send = value => console.log(JSON.stringify(value));
if (process.env.PROVIDER === 'omp') {
  const sessionId = process.env.THREAD;
  const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
  send({ type: 'ready', supportedProtocolVersions: [1, 2] });
  createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line);
    const data = req.type === 'negotiate_protocol' ? { protocolVersion: 2 }
      : req.type === 'get_state' ? { sessionId, sessionFile: join(dir, 'session.jsonl'), messageCount: 0, isSettled: true } : {};
    send({ type: 'response', id: req.id, command: req.type, success: true, data });
  });
} else {
  createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line); if (!req.id) return;
    if (req.method === 'initialize') send({ id: req.id, result: {} });
    if (req.method === 'thread/start') send({ id: req.id, result: { thread: { id: process.env.THREAD, cwd: process.cwd() } } });
  });
}
`;

for (const provider of ['omp', 'codex']) {
  for (const mode of ['disconnect', 'rejected accept']) {
    test(`${provider}: ${mode} cleans the unclaimed process group only`, { skip: !supported, timeout: 30000 }, async () => {
      const home = await mkdtemp(join(tmpdir(), 'perch-unclaimed-'));
      const bin = join(home, 'bin');
      const markerPath = join(home, 'provider.json');
      let bridge, sibling, bridgeIdentity, siblingIdentity, bridgeGroupOwned = false, siblingGroupOwned = false, owned, socket, socketIdentity, socketDirIdentity, stopped = false;
      try {
        await mkdir(bin);
        await writeFile(join(bin, provider), `#!${process.execPath}\n${providerSource}`, { mode: 0o700 });
        sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)', home], { detached: true, stdio: 'ignore' });
        siblingIdentity = await until(() => status(sibling.pid, home), 'sibling identity');
        siblingGroupOwned = privateLeader(siblingIdentity, sibling.pid);
        assert.ok(siblingIdentity.tagged);
        assert.equal(siblingIdentity.group, sibling.pid);
        if (process.platform === 'linux') assert.equal(siblingIdentity.session, sibling.pid);
        else assert.ok(siblingIdentity.state.includes('s'), 'sibling must be a session leader');
        const module = join(root, 'adapters', provider === 'omp' ? 'omp-rpc-bridge.mjs' : 'codex-bridge.mjs');
        // 标记仅保留在操作系统命令行，导入桥之前从 Node 的参数中移除。
        bridge = spawn(process.execPath, ['-e', 'process.argv.splice(2, 1); import(process.argv[1]);', module, home], {
          cwd: home, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          env: { HOME: home, PATH: bin, TMPDIR: home, XDG_STATE_HOME: join(home, 'state'), CODEX_HOME: join(home, 'codex'),
            PERCH_LAUNCH_ACK: '1', PROVIDER: provider, MARKER: markerPath, THREAD: randomUUID() },
        });
        const messages = [];
        bridge.on('message', message => messages.push(message));
        bridgeIdentity = await until(() => status(bridge.pid, home), 'bridge identity');
        bridgeGroupOwned = privateLeader(bridgeIdentity, bridge.pid);
        assert.ok(bridgeIdentity.tagged);
        assert.equal(bridgeIdentity.group, bridge.pid);
        if (process.platform === 'linux') assert.equal(bridgeIdentity.session, bridge.pid);
        else assert.ok(bridgeIdentity.state.includes('s'), 'bridge must be a session leader');
        assert.notEqual(siblingIdentity.group, bridgeIdentity.group);
        const offer = await until(() => messages.find(message => message.ready !== undefined), 'bridge startup proposal');
        assert.equal(offer.ready, true, `bridge startup failed: ${offer.error}`);
        assert.ok(offer.startupToken);
        socket = provider === 'omp' ? offer.session._path : offer.session._socket;
        assert.ok(socket);
        socketIdentity = await lstat(socket);
        assert.ok(socketIdentity.isSocket(), 'proposed endpoint must be a socket');
        if (provider === 'codex') socketDirIdentity = await lstat(dirname(socket));
        owned = await until(() => marker(markerPath), 'provider and helper marker');
        assert.equal(owned.provider.pid, offer.session.pid);
        const providerState = await status(owned.provider.pid, home);
        const helperState = await status(owned.helper.pid, home);
        assert.ok(matches(providerState, owned.provider), 'provider identity must match its marker');
        assert.ok(matches(helperState, owned.helper), 'helper identity must match its marker');
        assert.equal(providerState.parent, bridge.pid);
        assert.equal(helperState.parent, owned.provider.pid);
        for (const state of [providerState, helperState]) {
          assert.equal(state.group, bridge.pid);
          if (process.platform === 'linux') assert.equal(state.session, bridge.pid);
        }
        if (mode === 'disconnect') {
          bridge.disconnect();
        } else {
          // 暂停桥，确保 provider 退出和接管请求在桥处理任一事件前发生。
          signal(bridge.pid, 'SIGSTOP');
          stopped = true;
          signal(owned.provider.pid, 'SIGKILL');
          await until(async () => !matches(await status(owned.provider.pid, home), owned.provider), 'provider exit before accept');
          bridge.send({ accept: offer.startupToken }, () => {});
          signal(bridge.pid, 'SIGCONT');
          stopped = false;
        }
        let remaining, cleanupError;
        try {
          await until(async () => {
            remaining = await Promise.all([status(bridge.pid, home), status(owned.provider.pid, home), status(owned.helper.pid, home)]);
            return remaining.every((state, index) => !matches(state, [bridgeIdentity, owned.provider, owned.helper][index])) && await gone(socket);
          }, 'unclaimed bridge, provider, helper and socket cleanup');
        } catch (error) { cleanupError = error; }
        assert.ok(matches(await status(sibling.pid, home), siblingIdentity), 'unrelated sibling must remain alive');
        if (cleanupError) assert.fail(`${cleanupError.message}; remaining=${JSON.stringify(remaining)}; socketGone=${await gone(socket)}`);
        assert.equal(messages.some(message => message.accepted === offer.startupToken), false, 'unclaimed startup must not be accepted');
      } finally {
        if (stopped && matches(await status(bridge.pid, home), bridgeIdentity)) signal(bridge.pid, 'SIGCONT');
        // marker 由本用例启动的 provider 写入，包含创建时的进程启动身份。
        owned ??= await marker(markerPath);
        if (bridgeGroupOwned) await cleanupGroup(bridge?.pid, [bridgeIdentity, owned?.provider, owned?.helper], home);
        if (siblingGroupOwned) await cleanupGroup(sibling?.pid, [siblingIdentity], home);
        if (socket && socketIdentity) {
          try {
            const current = await lstat(socket);
            if (current.isSocket() && current.dev === socketIdentity.dev && current.ino === socketIdentity.ino) await unlink(socket);
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        if (socketDirIdentity) {
          try {
            const directory = dirname(socket);
            const current = await lstat(directory);
            if (current.isDirectory() && current.dev === socketDirIdentity.dev && current.ino === socketDirIdentity.ino) await rmdir(directory);
          } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
        }
        await rm(home, { recursive: true, force: true });
      }
    });
  }
}
