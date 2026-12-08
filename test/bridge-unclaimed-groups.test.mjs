import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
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

function socketInfo(path, provider, session) {
  const request = provider === 'agy' ? { id: session.id, version: session._protocolVersion, method: 'info' }
    : provider === 'codex' ? { method: 'info' } : { op: 'info' };
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let data = '', finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    socket.setTimeout(3000, () => finish(new Error('Timed out reading session info')));
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('error', error => finish(error));
    socket.on('end', () => finish(new Error('Session socket closed without an info response')));
    socket.on('data', chunk => {
      data += chunk;
      const end = data.indexOf('\n');
      if (end < 0) return;
      try { finish(null, JSON.parse(data.slice(0, end))); } catch (error) { finish(error); }
    });
  });
}

function assertSessionInfo(provider, session, info) {
  if (provider === 'omp') {
    assert.equal(info.ok, true);
    assert.equal(info.id, session._runtimeId);
    assert.equal(info.pid, session.pid);
  } else if (provider === 'claude') {
    assert.equal(info.id, session.id.slice('claude:'.length));
    assert.equal(info.pid, session.pid);
    assert.equal(info.running, true);
  } else {
    assert.equal(info.result?.id, session.id);
    assert.equal(info.result?.pid, session.pid);
  }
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
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const { join } = require('node:path');
const trace = value => appendFileSync(process.env.FIXTURE_TRACE, value + '\n');
process.on('uncaughtException', error => { trace('provider-error:' + (typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : error.name)); process.exit(1); });
process.on('exit', code => trace('provider-exit:' + code));
trace('provider-started');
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
trace('helper-spawned');
writeFileSync(process.env.MARKER, JSON.stringify({ provider: identity(process.pid), helper: identity(helper.pid) }));
trace('marker-written');
const send = value => console.log(JSON.stringify(value));
if (process.env.PROVIDER === 'omp') {
  const sessionId = process.env.THREAD;
  const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
  send({ type: 'ready', supportedProtocolVersions: [1, 2] });
  createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line);
    if (['negotiate_protocol', 'get_state'].includes(req.type)) trace('request:' + req.type);
    const data = req.type === 'negotiate_protocol' ? { protocolVersion: 2 }
      : req.type === 'get_state' ? { sessionId, sessionFile: join(dir, 'session.jsonl'), messageCount: 0, isSettled: true } : {};
    send({ type: 'response', id: req.id, command: req.type, success: true, data });
  });
} else {
  createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line); if (!req.id) return;
    if (['initialize', 'thread/start'].includes(req.method)) trace('request:' + req.method);
    if (req.method === 'initialize') send({ id: req.id, result: {} });
    if (req.method === 'thread/start') send({ id: req.id, result: { thread: { id: process.env.THREAD, cwd: process.cwd() } } });
  });
}
`;

// 辅助进程自行记录自身及其父进程的启动身份；它不会持有桥的标准流。
const helperSource = String.raw`const {appendFileSync,readFileSync,writeFileSync,renameSync}=require('node:fs');const {execFileSync}=require('node:child_process');const trace=x=>appendFileSync(process.env.FIXTURE_TRACE,x+'\n');process.on('uncaughtException',e=>{trace('helper-error:'+(typeof e.code==='string'&&/^[A-Z0-9_]{1,32}$/.test(e.code)?e.code:e.name));process.exit(1)});process.on('exit',code=>trace('helper-exit:'+code));trace('helper-started');function identity(pid){if(process.platform==='linux'){const raw=readFileSync('/proc/'+pid+'/stat','utf8');return {pid,start:raw.slice(raw.lastIndexOf(')')+2).trim().split(/\s+/)[19]};}return {pid,start:execFileSync('/bin/ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',env:{LC_ALL:'C'}}).trim()};}const marker=process.env.MARKER;writeFileSync(marker+'.tmp',JSON.stringify({provider:identity(process.ppid),helper:identity(process.pid)}));renameSync(marker+'.tmp',marker);trace('marker-written');setInterval(()=>{},1000);setTimeout(()=>process.exit(0),60000);`;

const claudeSource = String.raw`
#include <fcntl.h>
#include <sys/types.h>
#include <stdlib.h>
#include <unistd.h>
int main(void) {
  pid_t child = fork();
  if (child < 0) return 1;
  if (child == 0) {
    int fd = open("/dev/null", O_RDWR);
    if (fd < 0) _exit(1);
    if (dup2(fd, 0) < 0 || dup2(fd, 1) < 0 || dup2(fd, 2) < 0) _exit(1);
    if (fd > 2) close(fd);
    const char *runtime = getenv("FIXTURE_RUNTIME");
    if (!runtime) _exit(1);
    execl(runtime, runtime, "-e", getenv("FIXTURE_HELPER"), getenv("HOME"), (char *)NULL);
    _exit(1);
  }
  char buffer[256];
  while (read(0, buffer, sizeof(buffer)) > 0) {}
  return 0;
}`;

for (const provider of ['omp', 'codex', 'agy', 'claude']) {
  for (const mode of [...(provider === 'agy' || provider === 'claude' ? ['disconnect'] : ['disconnect', 'rejected accept']), 'acknowledged', 'legacy']) {
    test(`${provider}: ${mode} ${mode === 'acknowledged' || mode === 'legacy' ? 'keeps the claimed session alive' : 'cleans the unclaimed process group only'}`, { skip: !supported, timeout: 45000 }, async () => {
      const home = await mkdtemp(join(tmpdir(), 'perch-unclaimed-'));
      const bin = join(home, 'bin');
      const markerPath = join(home, 'provider.json');
      const tracePath = join(home, 'fixture.trace');
      const agyLog = join(home, 'agy.log');
      let bridge, sibling, bridgeIdentity, siblingIdentity, bridgeGroupOwned = false, siblingGroupOwned = false, owned, socket, socketIdentity, socketDirIdentity, stopped = false;
      try {
        await mkdir(bin);
        const native = join(bin, 'claude');
        if (provider === 'claude') {
          const source = join(home, 'provider.c');
          await writeFile(source, claudeSource);
          await exec('/usr/bin/cc', [source, '-o', native], { env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 15000 });
        } else if (provider === 'agy') {
          const fixture = await readFile(join(root, 'fixtures/agy.mjs'), 'utf8');
          const setup = `#!${process.execPath}\nimport { spawn } from 'node:child_process';\nimport { appendFileSync as fixtureTrace } from 'node:fs';\nfixtureTrace(process.env.FIXTURE_TRACE, 'provider-started\\n');\nprocess.on('exit', code => fixtureTrace(process.env.FIXTURE_TRACE, 'provider-exit:' + code + '\\n'));\nspawn(process.execPath, ['-e', ${JSON.stringify(helperSource)}, process.env.HOME], { stdio: 'ignore' });`;
          await writeFile(join(bin, 'package.json'), '{"type":"module"}');
          await writeFile(join(bin, 'agy'), fixture.replace('#!/usr/bin/env node', setup), { mode: 0o700 });
        } else {
          await writeFile(join(bin, provider), `#!${process.execPath}\n${providerSource}`, { mode: 0o700 });
        }
        sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)', home], { detached: true, stdio: 'ignore' });
        siblingIdentity = await until(() => status(sibling.pid, home), 'sibling identity');
        siblingGroupOwned = privateLeader(siblingIdentity, sibling.pid);
        assert.ok(siblingIdentity.tagged);
        assert.equal(siblingIdentity.group, sibling.pid);
        if (process.platform === 'linux') assert.equal(siblingIdentity.session, sibling.pid);
        else assert.ok(siblingIdentity.state.includes('s'), 'sibling must be a session leader');
        const bridgeName = { omp: 'omp-rpc', codex: 'codex', agy: 'agy-acp', claude: 'claude' }[provider];
        const module = join(root, 'adapters', `${bridgeName}-bridge.mjs`);
        const args = provider === 'agy' ? ['new', `agy:${randomUUID()}`] : provider === 'claude' ? [native, '--managed'] : [];
        // 标记只出现在操作系统命令行，桥仍收到正常的入口及启动参数。
        const entry = `process.argv = [process.execPath, ${JSON.stringify(module)}, ...${JSON.stringify(args)}]; import(${JSON.stringify(module)});`;
        bridge = spawn(process.execPath, ['-e', entry, home], {
          cwd: home, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          env: { HOME: home, PATH: bin, TMPDIR: home, XDG_STATE_HOME: join(home, 'state'), CODEX_HOME: join(home, 'codex'),
            ...(mode === 'legacy' ? {} : { PERCH_LAUNCH_ACK: '1' }), PROVIDER: provider, MARKER: markerPath, THREAD: randomUUID(),
            FIXTURE_RUNTIME: process.execPath, FIXTURE_HELPER: helperSource, FIXTURE_TRACE: tracePath, AGY_FIXTURE_LOG: agyLog },
        });
        const messages = [];
        const stderrKinds = new Set();
        bridge.stderr.on('data', chunk => {
          for (const code of String(chunk).match(/\b(?:[A-Za-z]*Error|ERR_[A-Z0-9_]+|EACCES|EADDRINUSE|ENOENT|ENAMETOOLONG|EPIPE)\b/g) ?? []) stderrKinds.add(code);
        });
        bridge.on('message', message => messages.push(message));
        bridgeIdentity = await until(() => status(bridge.pid, home), 'bridge identity');
        bridgeGroupOwned = privateLeader(bridgeIdentity, bridge.pid);
        assert.ok(bridgeIdentity.tagged);
        assert.equal(bridgeIdentity.group, bridge.pid);
        if (process.platform === 'linux') assert.equal(bridgeIdentity.session, bridge.pid);
        else assert.ok(bridgeIdentity.state.includes('s'), 'bridge must be a session leader');
        assert.notEqual(siblingIdentity.group, bridgeIdentity.group);
        let offer;
        try {
          offer = await until(() => messages.find(message => message.ready !== undefined), 'bridge startup proposal', 10000);
          assert.equal(offer.ready, true, `bridge startup failed: ${offer.error}`);
        } catch (error) {
          const trace = await readFile(tracePath, 'utf8').catch(e => e.code === 'ENOENT' ? '' : Promise.reject(e));
          const agyRows = await readFile(agyLog, 'utf8').catch(e => e.code === 'ENOENT' ? '' : Promise.reject(e));
          const agyMethods = agyRows.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line).method; } catch { return null; } }).filter(method => ['initialize', 'session/new', 'session/set_config_option'].includes(method));
          assert.fail(`${error.message}; phases=${JSON.stringify(trace.trim().split('\n').filter(Boolean))}; agyMethods=${JSON.stringify(agyMethods)}; bridgeExit=${bridge.exitCode}; bridgeSignal=${bridge.signalCode}; ipc=${bridge.connected}; stderrKinds=${JSON.stringify([...stderrKinds])}`);
        }
        if (mode === 'legacy') assert.equal(offer.startupToken, undefined);
        else assert.ok(offer.startupToken);
        if (provider === 'claude') {
          assert.match(offer.session.id, /^claude:[0-9a-f-]{36}$/i);
          socket = join('/tmp', `agent-session-claude-${process.getuid()}`, `${offer.session.id.slice('claude:'.length)}.sock`);
        } else socket = provider === 'omp' ? offer.session._path : offer.session._socket;
        assert.ok(socket);
        socketIdentity = await lstat(socket);
        assert.ok(socketIdentity.isSocket(), 'proposed endpoint must be a socket');
        if (provider === 'codex' || provider === 'agy') socketDirIdentity = await lstat(dirname(socket));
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
        if (mode === 'acknowledged' || mode === 'legacy') {
          if (mode === 'acknowledged') {
            await new Promise((resolve, reject) => bridge.send({ accept: offer.startupToken }, error => error ? reject(error) : resolve()));
            await until(() => messages.some(message => message.accepted === offer.startupToken), 'startup acknowledgment');
          }
          // 回执可能先于桥内写入回调到达；info 成功证明桥已完成认领。
          const confirmed = await until(async () => {
            const response = await socketInfo(socket, provider, offer.session);
            return typeof response.error === 'string' && /starting/i.test(response.error) ? false : response;
          }, 'claimed session info');
          assertSessionInfo(provider, offer.session, confirmed);
          bridge.disconnect();
          await sleep(200);
          assert.ok(matches(await status(bridge.pid, home), bridgeIdentity), 'claimed bridge must remain alive');
          assert.ok(matches(await status(owned.provider.pid, home), owned.provider), 'claimed provider must remain alive');
          assert.ok(matches(await status(owned.helper.pid, home), owned.helper), 'claimed helper must remain alive');
          assert.ok(matches(await status(sibling.pid, home), siblingIdentity), 'unrelated sibling must remain alive');
          assertSessionInfo(provider, offer.session, await socketInfo(socket, provider, offer.session));
          if (mode === 'legacy') assert.equal(messages.some(message => message.accepted !== undefined), false);
          return;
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
