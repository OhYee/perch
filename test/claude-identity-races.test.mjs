import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import net from 'node:net';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

async function finished(child) {
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test('renamed Node identifies the same portable entry and rejects a different script', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-identity-'));
  const renamed = join(dir, 'renamed-runtime');
  const entry = join(dir, 'perch.mjs');
  const impostor = join(dir, 'other.mjs');
  const id = randomUUID();
  const socketDir = `/tmp/agent-session-claude-${process.getuid()}`;
  const socketPath = join(socketDir, `${id}.sock`);
  let child;
  try {
    await mkdir(socketDir, { recursive: true, mode: 0o700 });
    await copyFile(process.execPath, renamed);
    const runtime = join(dir, 'runtime.mjs');
    await writeFile(runtime, "export const kind = 'mjs'; export const entry = process.argv[1];\n");
    let source = await readFile(join(root, 'adapters/claude.mjs'), 'utf8');
    source = source.replaceAll("'./processes.mjs'", JSON.stringify(pathToFileURL(join(root, 'adapters/processes.mjs')).href))
      .replaceAll("'./launch.mjs'", JSON.stringify(pathToFileURL(join(root, 'adapters/launch.mjs')).href))
      .replaceAll("'../portable-runtime.mjs'", JSON.stringify(pathToFileURL(runtime).href));
    source += `\nif (process.argv[2] === '--perch-internal-bridge') {
      const server = net.createServer(socket => socket.once('data', () => socket.end(JSON.stringify({ id: process.env.TEST_ID, pid: process.pid, bridgePid: process.pid, cwd: process.cwd(), managed: true, running: true, status: 'idle', protocolVersion: 2 }) + '\\n')));
      server.listen(process.env.TEST_SOCKET, () => console.log('ready'));
    } else if (process.argv[2] === '--lookup') {
      console.log(JSON.stringify(await lookupBridge('claude:' + process.env.TEST_ID)));
    }\n`;
    await writeFile(entry, source);
    await writeFile(impostor, source);
    const env = { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, TEST_ID: id, TEST_SOCKET: socketPath };
    async function check(script, extra = []) {
      child = spawn(renamed, [script, '--perch-internal-bridge', 'claude-bridge.mjs', '/bin/true', '--managed', ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', code => reject(new Error(`fixture exited: ${code}`))); });
      const { stdout } = await exec(renamed, [entry, '--lookup'], { env });
      const result = JSON.parse(stdout);
      child.kill();
      await new Promise(resolve => child.once('close', resolve));
      child = undefined;
      await unlink(socketPath).catch(() => {});
      return result;
    }
    const legitimate = await check(entry);
    assert.equal(legitimate?.id, `claude:${id}`);
    assert.equal(legitimate?._managed, true);
    assert.equal(await check(impostor), null);
    assert.equal(await check(entry, ['--unexpected']), null);
  } finally {
    if (child) { child.kill('SIGKILL'); await new Promise(resolve => child.once('close', resolve)); }
    await unlink(socketPath).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('early Claude exit tolerates IPC closing between the connection check and failure report', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-ipc-race-'));
  try {
    const preload = join(dir, 'preload.mjs');
    const marker = join(dir, 'send-attempt');
    await writeFile(preload, `
      import net from 'node:net';
      import { writeFileSync } from 'node:fs';
      const listen = net.Server.prototype.listen;
      net.Server.prototype.listen = function (...args) {
        const ready = args.pop();
        return listen.call(this, ...args, () => setTimeout(ready, 250));
      };
      const send = process.send.bind(process);
      process.send = function (...args) {
        writeFileSync(process.env.TEST_MARKER, 'attempted');
        if (process.connected) process.disconnect();
        return send(...args);
      };
    `);
    const child = spawn(process.execPath, ['--import', preload, join(root, 'adapters/claude-bridge.mjs'), '/bin/true', '--managed'], {
      env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, TEST_MARKER: marker, PERCH_LAUNCH_ACK: '1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const result = await finished(child);
    assert.equal(await readFile(marker, 'utf8'), 'attempted');
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /ERR_IPC_CHANNEL_CLOSED/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('startup acceptance rejects a provider that exited after its ready proposal', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-accept-race-'));
  let child;
  try {
    const preload = join(dir, 'preload.mjs');
    const marker = join(dir, 'provider-exited');
    await writeFile(preload, `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { writeFileSync } from 'node:fs';
      const spawn = childProcess.spawn;
      childProcess.spawn = function (_binary, _args, options) {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
        child.once('exit', () => writeFileSync(process.env.TEST_MARKER, 'exited'));
        return child;
      };
      syncBuiltinESMExports();
    `);
    child = spawn(process.execPath, ['--import', preload, join(root, 'adapters/claude-bridge.mjs'), '/bin/true', '--managed'], {
      env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, TEST_MARKER: marker, PERCH_LAUNCH_ACK: '1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const done = finished(child);
    const proposal = await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('exit', code => reject(new Error(`bridge exited before proposal: ${code}`)));
    });
    assert.equal(proposal.ready, true);
    process.kill(proposal.session.pid, 'SIGKILL');
    for (let i = 0; i < 100; i++) {
      if (await readFile(marker, 'utf8').catch(() => '') === 'exited') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(await readFile(marker, 'utf8'), 'exited');
    const outcome = new Promise(resolve => {
      child.once('message', message => resolve(message));
      child.once('disconnect', () => resolve(null));
      child.once('exit', () => resolve(null));
    });
    child.send({ accept: proposal.startupToken }, () => {});
    const message = await outcome;
    assert.notEqual(message?.accepted, proposal.startupToken);
    if (child.connected) child.disconnect();
    await done;
    child = undefined;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

for (const ack of [true, false]) {
  test(`live provider startup succeeds with ${ack ? 'confirmation' : 'legacy handoff'}`, { skip: process.platform !== 'linux', timeout: 5000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-startup-'));
    let child, providerPid;
    try {
      const preload = join(dir, 'preload.mjs');
      await writeFile(preload, `
        import childProcess from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        const spawn = childProcess.spawn;
        childProcess.spawn = (_binary, _args, options) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
        syncBuiltinESMExports();
      `);
      child = spawn(process.execPath, ['--import', preload, join(root, 'adapters/claude-bridge.mjs'), '/bin/true', '--managed'], {
        env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, PERCH_LAUNCH_ACK: ack ? '1' : '0' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const done = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      const streamClosed = stream => new Promise(resolve => {
        let ended = false;
        stream.once('end', () => { ended = true; });
        stream.once('close', () => resolve(ended));
        stream.resume();
      });
      const stdoutClosed = streamClosed(child.stdout);
      const stderrClosed = streamClosed(child.stderr);
      const proposal = await new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('exit', code => reject(new Error(`bridge exited before proposal: ${code}`)));
      });
      assert.equal(proposal.ready, true);
      providerPid = proposal.session.pid;
      if (ack) {
        const accepted = new Promise(resolve => child.once('message', resolve));
        child.send({ accept: proposal.startupToken });
        assert.equal((await accepted).accepted, proposal.startupToken);
      }
      child.disconnect();
      const id = proposal.session.id.slice('claude:'.length);
      const socketPath = join(`/tmp/agent-session-claude-${process.getuid()}`, `${id}.sock`);
      const response = await new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        let data = '';
        socket.on('connect', () => socket.write('{"op":"close"}\n'));
        socket.on('data', chunk => { data += chunk; });
        socket.on('end', () => resolve(JSON.parse(data)));
        socket.on('error', reject);
      });
      assert.equal(response.closed, true);
      assert.equal((await done).code, 0);
      assert.equal(await stdoutClosed, true, 'bridge stdout must end and close');
      assert.equal(await stderrClosed, true, 'bridge stderr must end and close');
      let providerExited = false;
      for (let i = 0; i < 100; i++) {
        try {
          const stat = await readFile(`/proc/${providerPid}/stat`, 'utf8');
          if (/\) [ZX] /.test(stat)) { providerExited = true; break; }
        } catch (error) {
          if (error.code === 'ENOENT') { providerExited = true; break; }
          throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(providerExited, true, 'synthetic provider must exit');
      child = undefined;
      providerPid = undefined;
    } finally {
      if (providerPid) { try { process.kill(providerPid, 'SIGKILL'); } catch {} }
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('queued startup acceptance rejects a zombie provider before its exit event', { skip: process.platform !== 'linux', timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-zombie-'));
  let child, providerPid, stopped = false;
  try {
    const preload = join(dir, 'preload.mjs');
    await writeFile(preload, `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawn = childProcess.spawn;
      childProcess.spawn = (_binary, _args, options) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
      syncBuiltinESMExports();
    `);
    child = spawn(process.execPath, ['--import', preload, join(root, 'adapters/claude-bridge.mjs'), '/bin/true', '--managed'], {
      env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, PERCH_LAUNCH_ACK: '1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const done = finished(child);
    const proposal = await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('exit', code => reject(new Error(`bridge exited before proposal: ${code}`)));
    });
    assert.equal(proposal.ready, true);
    providerPid = proposal.session.pid;
    process.kill(child.pid, 'SIGSTOP');
    stopped = true;
    for (let i = 0; i < 100; i++) {
      const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
      if (/\) T /.test(stat)) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.match(await readFile(`/proc/${child.pid}/stat`, 'utf8'), /\) T /);
    process.kill(providerPid, 'SIGKILL');
    for (let i = 0; i < 100; i++) {
      const stat = await readFile(`/proc/${providerPid}/stat`, 'utf8');
      if (/\) Z /.test(stat)) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.match(await readFile(`/proc/${providerPid}/stat`, 'utf8'), /\) Z /);
    const outcome = new Promise(resolve => {
      child.once('message', resolve);
      child.once('disconnect', () => resolve(null));
      child.once('exit', () => resolve(null));
    });
    child.send({ accept: proposal.startupToken }, () => {});
    process.kill(child.pid, 'SIGCONT');
    stopped = false;
    const message = await outcome;
    assert.notEqual(message?.accepted, proposal.startupToken);
    if (child.connected) child.disconnect();
    await done;
    child = undefined;
    providerPid = undefined;
  } finally {
    if (stopped && child) { try { process.kill(child.pid, 'SIGCONT'); } catch {} }
    if (providerPid) { try { process.kill(providerPid, 'SIGKILL'); } catch {} }
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});
