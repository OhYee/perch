import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);
const supported = ['linux', 'darwin'].includes(process.platform);

// 读取启动时间和进程组；macOS 还用命令行标记识别本测试进程。
async function status(pid, token) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  if (process.platform === 'linux') {
    let raw;
    try { raw = await readFile(`/proc/${pid}/stat`, 'utf8'); }
    catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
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

// 僵尸进程已退出，PID 被复用也不能视作原进程。
function matches(actual, expected) {
  return !!actual && !!expected && actual.pid === expected.pid && actual.start === expected.start && actual.tagged && !/^[ZX]/.test(actual.state);
}

// 在限定时间内等待具体的启动或回收条件。
async function until(check, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do { const result = await check(); if (result) return result; await sleep(25); } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

// 原子标记不存在时表示子进程尚未抵达该阶段。
async function marker(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// 检查特定路径是否已由桥清除。
async function gone(path) {
  try { await lstat(path); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

// 只向身份仍匹配的组成员所在的私有组发信号，避免误杀 PID 复用后的进程。
async function cleanupGroup(group, identities) {
  if (!Number.isSafeInteger(group) || group <= 1) return;
  for (const { identity, token } of identities.filter(item => item.identity)) {
    const current = await status(identity.pid, token);
    if (matches(current, identity) && current.group === group && (process.platform !== 'linux' || current.session === group)) {
      try { process.kill(-group, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await until(async () => (await Promise.all(identities.filter(item => item.identity).map(async item => !matches(await status(item.identity.pid, item.token), item.identity)))).every(Boolean), 'owned group cleanup');
      return;
    }
  }
}

// provider 和 helper 分别记录自身身份，helper 不继承桥的任何标准流。
const helperSource = String.raw`
const { readFileSync, writeFileSync, renameSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
function identity(pid) {
  if (process.platform === 'linux') {
    const raw = readFileSync('/proc/' + pid + '/stat', 'utf8');
    return { pid, start: raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)[19] };
  }
  return { pid, start: execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { LC_ALL: 'C' } }).trim() };
}
const path = process.env.HELPER_MARKER;
writeFileSync(path + '.tmp', JSON.stringify({ helper: identity(process.pid), provider: identity(process.ppid) }));
renameSync(path + '.tmp', path);
setInterval(() => {}, 1000);
setTimeout(() => process.exit(0), 60000);
`;

const providerSource = String.raw`
const { spawn, execFileSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync, renameSync } = require('node:fs');
const { createInterface } = require('node:readline');
function identity(pid) {
  if (process.platform === 'linux') {
    const raw = readFileSync('/proc/' + pid + '/stat', 'utf8');
    return { pid, start: raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)[19] };
  }
  return { pid, start: execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { LC_ALL: 'C' } }).trim() };
}
function publish(path, value) { writeFileSync(path + '.tmp', JSON.stringify(value)); renameSync(path + '.tmp', path); }
publish(process.env.PROVIDER_MARKER, { provider: identity(process.pid), bridge: identity(process.ppid) });
// 先让测试保存桥的身份，再允许创建可能脱离父进程的 helper。
const release = setInterval(() => {
  if (!existsSync(process.env.HELPER_RELEASE)) return;
  clearInterval(release);
  spawn(process.execPath, ['-e', process.env.HELPER_SOURCE, process.env.HOME], { stdio: 'ignore' });
}, 20);
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    const result = process.env.PROVIDER === 'agy' ? { protocolVersion: 1, agentCapabilities: {} } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
  } else if (request.method === (process.env.PROVIDER === 'agy' ? 'session/new' : 'thread/start')) {
    // 此请求不返回：桥已经完成初始化，但无法走到 ready 提议。
    publish(process.env.GATE_MARKER, { method: request.method });
  }
});
`;

const launcherSource = String.raw`
const { pathToFileURL } = require('node:url');
(async () => {
  const { launchBridge } = await import(pathToFileURL(process.env.LAUNCH_MODULE).href);
  try {
    const session = await launchBridge(pathToFileURL(process.env.BRIDGE_MODULE), { cwd: process.env.HOME, env: process.env, args: JSON.parse(process.env.BRIDGE_ARGS) });
    if (process.connected) process.send({ unexpectedSession: session.id });
  } catch (error) {
    if (process.connected) process.send({ error: error.message });
  }
})();
`;

// 原生入口仅 exec 合成 provider；不接触真实 Claude 安装或账号。
const claudeSource = String.raw`
#include <stdlib.h>
#include <unistd.h>
int main(void) {
  const char *runtime = getenv("FIXTURE_RUNTIME");
  if (!runtime) return 1;
  execl(runtime, runtime, "-e", getenv("FIXTURE_PROVIDER"), getenv("HOME"), (char *)NULL);
  return 1;
}`;

for (const provider of ['codex', 'agy', 'claude']) {
  test(`${provider}: launcher SIGKILL before proposal cleans the startup group`, { skip: !supported, timeout: 45000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'perch-parent-exit-'));
    const bin = join(home, 'bin');
    const providerMarker = join(home, 'provider.json');
    const helperMarker = join(home, 'helper.json');
    const gateMarker = join(home, 'gate.json');
    const id = randomUUID();
    const module = provider === 'claude' ? join(home, 'claude-entry.mjs') : join(root, 'adapters', provider === 'agy' ? 'agy-acp-bridge.mjs' : 'codex-bridge.mjs');
    const hashInput = provider === 'agy' ? home : join(home, 'codex');
    const hash = createHash('sha256').update(hashInput).digest('hex').slice(0, 12);
    const socketDir = join('/tmp', provider === 'claude' ? `agent-session-claude-${process.getuid()}` : `agent-session-${provider}-${process.getuid()}-${hash}`);
    let socket = join(socketDir, `${id}.sock`);
    const recordDir = join(home, 'state', 'agent-session', 'agy', id);
    let launcher, sibling, launcherIdentity, siblingIdentity, bridgeIdentity, owned, helper, socketIdentity, socketDirIdentity;
    const messages = [];
    try {
      await mkdir(bin);
      if (provider === 'claude') {
        const source = join(home, 'provider.c');
        await writeFile(source, claudeSource);
        await exec('/usr/bin/cc', [source, '-o', join(bin, provider)], { env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 15000 });
        // 保留真正的 listen/close，仅扣住通知桥的回调；gate 证明尚未 reportReady。
        await writeFile(module, `import net from 'node:net';
import { writeFileSync, renameSync } from 'node:fs';
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function(path, callback) {
  return listen.call(this, path, () => {
    writeFileSync(process.env.GATE_MARKER + '.tmp', JSON.stringify({ method: 'listen-held', socket: path }));
    renameSync(process.env.GATE_MARKER + '.tmp', process.env.GATE_MARKER);
  });
};
await import(${JSON.stringify(join(root, 'adapters', 'claude-bridge.mjs'))});
`);
      } else await writeFile(join(bin, provider), `#!${process.execPath}\n${providerSource}`, { mode: 0o700 });
      sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)', home], { detached: true, stdio: 'ignore' });
      siblingIdentity = await until(() => status(sibling.pid, home), 'sibling identity');
      assert.equal(siblingIdentity.group, sibling.pid);
      assert.ok(siblingIdentity.tagged && (process.platform === 'linux' ? siblingIdentity.session === sibling.pid : siblingIdentity.state.includes('s')));
      launcher = spawn(process.execPath, ['-e', launcherSource, home], {
        cwd: home, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { HOME: home, PATH: bin, TMPDIR: home, XDG_STATE_HOME: join(home, 'state'), CODEX_HOME: join(home, 'codex'),
          PROVIDER: provider, PROVIDER_MARKER: providerMarker, HELPER_MARKER: helperMarker, GATE_MARKER: gateMarker,
          HELPER_SOURCE: helperSource, HELPER_RELEASE: join(home, 'helper-release'), LAUNCH_MODULE: join(root, 'adapters', 'launch.mjs'), BRIDGE_MODULE: module,
          FIXTURE_RUNTIME: process.execPath, FIXTURE_PROVIDER: providerSource,
          BRIDGE_ARGS: JSON.stringify(provider === 'agy' ? ['new', `agy:${id}`] : provider === 'claude' ? [join(bin, provider), '--managed'] : []) },
      });
      launcher.on('message', message => messages.push(message));
      launcherIdentity = await until(() => status(launcher.pid, home), 'launcher identity');
      owned = await until(() => marker(providerMarker), 'provider identity');
      bridgeIdentity = await until(() => status(owned.bridge.pid, module), 'bridge identity');
      assert.ok(matches(bridgeIdentity, owned.bridge));
      assert.equal(bridgeIdentity.parent, launcher.pid);
      assert.equal(bridgeIdentity.group, bridgeIdentity.pid);
      assert.ok(process.platform === 'linux' ? bridgeIdentity.session === bridgeIdentity.pid : bridgeIdentity.state.includes('s'));
      await writeFile(join(home, 'helper-release'), 'go');
      helper = await until(() => marker(helperMarker), 'helper identity');
      const gate = await until(() => marker(gateMarker), 'initialization gate');
      assert.equal(gate.method, provider === 'agy' ? 'session/new' : provider === 'claude' ? 'listen-held' : 'thread/start');
      if (provider === 'claude') {
        assert.equal(gate.socket.startsWith(socketDir + '/'), true);
        socket = gate.socket;
        socketIdentity = await lstat(socket);
        assert.ok(socketIdentity.isSocket());
      }
      assert.deepEqual(helper.provider, owned.provider);
      assert.ok(matches(bridgeIdentity, owned.bridge));
      assert.equal(bridgeIdentity.parent, launcher.pid);
      assert.equal(bridgeIdentity.group, bridgeIdentity.pid);
      assert.ok(process.platform === 'linux' ? bridgeIdentity.session === bridgeIdentity.pid : bridgeIdentity.state.includes('s'));
      assert.notEqual(siblingIdentity.group, bridgeIdentity.group);
      const providerState = await status(owned.provider.pid, home);
      const helperState = await status(helper.helper.pid, home);
      assert.ok(matches(providerState, owned.provider));
      assert.ok(matches(helperState, helper.helper));
      assert.equal(providerState.parent, bridgeIdentity.pid);
      assert.equal(helperState.parent, owned.provider.pid);
      for (const state of [providerState, helperState]) {
        assert.equal(state.group, bridgeIdentity.pid);
        if (process.platform === 'linux') assert.equal(state.session, bridgeIdentity.pid);
      }
      assert.deepEqual(messages, [], 'launcher cannot have completed before the held response');
      if (provider === 'agy') {
        socketIdentity = await lstat(socket);
        assert.ok(socketIdentity.isSocket());
        assert.ok((await lstat(join(recordDir, 'owner.json'))).isFile());
      } else if (provider === 'codex') {
        assert.equal(await gone(socket), true, 'Codex socket is created only after thread/start');
      }
      socketDirIdentity = await lstat(socketDir);
      assert.ok(matches(await status(launcher.pid, home), launcherIdentity));
      process.kill(launcher.pid, 'SIGKILL');
      await until(() => launcher.signalCode === 'SIGKILL', 'launcher killed');
      let remaining, cleanupError;
      try {
        await until(async () => {
          remaining = await Promise.all([status(bridgeIdentity.pid, module), status(owned.provider.pid, home), status(helper.helper.pid, home)]);
          return remaining.every((state, index) => !matches(state, [bridgeIdentity, owned.provider, helper.helper][index])) && await gone(socket) && (provider !== 'agy' || await gone(recordDir));
        }, 'bridge, provider, helper, socket and record cleanup', 12000);
      } catch (error) { cleanupError = error; }
      assert.ok(matches(await status(sibling.pid, home), siblingIdentity), 'independent sibling must remain alive');
      if (cleanupError) assert.fail(`${cleanupError.message}; remaining=${JSON.stringify(remaining)}; socketGone=${await gone(socket)}; recordGone=${await gone(recordDir)}`);
      assert.deepEqual(messages, [], 'no startup completion may be delivered');
    } finally {
      if (launcher && matches(await status(launcher.pid, home), launcherIdentity)) {
        try { process.kill(launcher.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
      if (!owned && launcher) {
        // provider 启动与断连可能并发；在移除目录前留出发布身份标记的时间。
        owned = await until(() => marker(providerMarker), 'late provider identity', 2000).catch(() => null);
      }
      owned ??= await marker(providerMarker);
      helper ??= await marker(helperMarker);
      // 即使断言中途失败，也以 provider 创建时记录的桥身份为锚点。
      if (owned?.bridge) await cleanupGroup(owned.bridge.pid, [
        { identity: owned.bridge, token: module }, { identity: owned.provider, token: home }, { identity: helper?.helper, token: home },
      ]);
      if (siblingIdentity) await cleanupGroup(sibling.pid, [{ identity: siblingIdentity, token: home }]);
      if (socketIdentity) {
        try { const current = await lstat(socket); if (current.isSocket() && current.dev === socketIdentity.dev && current.ino === socketIdentity.ino) await unlink(socket); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (socketDirIdentity) {
        try { const current = await lstat(socketDir); if (current.dev === socketDirIdentity.dev && current.ino === socketDirIdentity.ino) await rmdir(socketDir); }
        catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
      }
      await rm(home, { recursive: true, force: true });
    }
  });
}
