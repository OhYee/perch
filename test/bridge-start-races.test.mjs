import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
let home, bin;
before(async () => {
  home = await mkdtemp(join(tmpdir(), 'perch-start-races-'));
  bin = join(home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'codex'), `#!${process.execPath}\n` + String.raw`
const { createInterface } = require('node:readline');
const id = process.env.FAKE_THREAD;
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line); if (!req.id) return;
  if (req.method === 'initialize') console.log(JSON.stringify({ id: req.id, result: {} }));
  if (req.method === 'thread/start') console.log(JSON.stringify({ id: req.id, result: { thread: { id, cwd: process.cwd() } } }));
});
`, { mode: 0o700 });
  await writeFile(join(bin, 'omp'), `#!${process.execPath}\n` + String.raw`
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const sessionId = randomUUID();
const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
if (process.env.FAKE_DESCENDANT) {
  const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] });
  writeFileSync(process.env.FAKE_DESCENDANT, String(descendant.pid));
}
const send = value => console.log(JSON.stringify(value));
send({ type: 'ready', supportedProtocolVersions: [1, 2] });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  const data = req.type === 'negotiate_protocol' ? { protocolVersion: 2 }
    : req.type === 'get_state' ? { sessionId, sessionFile: join(dir, 'session.jsonl'), messageCount: 0, isSettled: true } : {};
  send({ type: 'response', id: req.id, command: req.type, success: true, data });
});
`, { mode: 0o700 });
});
after(async () => { if (home) await rm(home, { recursive: true, force: true }); });

async function until(check, label, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const result = await check(); if (result) return result; await sleep(20); }
  throw new Error(`Timed out waiting for ${label}`);
}
async function alive(pid) {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    return raw.slice(raw.lastIndexOf(')') + 2, raw.lastIndexOf(')') + 3) !== 'Z';
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function launch(provider, extra = {}) {
  const module = join(root, 'adapters', provider === 'omp' ? 'omp-rpc-bridge.mjs' : 'codex-bridge.mjs');
  const child = spawn(process.execPath, [module], { cwd: home, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, HOME: home, PATH: bin, XDG_STATE_HOME: join(home, 'state'), CODEX_HOME: join(home, 'codex'),
      PERCH_LAUNCH_ACK: '1', FAKE_THREAD: randomUUID(), ...extra } });
  const messages = [];
  child.on('message', message => messages.push(message));
  return { child, messages };
}
function cleanup(child) {
  if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
}
async function proposal(fixture) {
  return until(() => fixture.messages.find(message => message.ready === true), 'startup proposal');
}
async function connect(path) {
  const socket = createConnection(path);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  socket.on('error', () => {});
  return socket;
}
async function info(path) {
  const socket = await connect(path);
  return new Promise((resolve, reject) => {
    let data = '';
    socket.on('data', chunk => { data += chunk; if (data.includes('\n')) { socket.destroy(); resolve(JSON.parse(data)); } });
    socket.on('error', reject);
    socket.write('{"op":"info"}\n');
  });
}

for (const provider of ['omp', 'codex']) {
  test(`${provider} refuses an accept after its proposed provider has exited`, async () => {
    const fixture = launch(provider);
    let socket;
    try {
      const offered = await proposal(fixture);
      const path = provider === 'omp' ? offered.session._path : offered.session._socket;
      socket = await connect(path);
      process.kill(offered.session.pid, 'SIGKILL');
      await until(async () => !await alive(offered.session.pid), 'provider exit');
      await sleep(100);
      if (fixture.child.connected) fixture.child.send({ accept: offered.startupToken });
      await until(() => fixture.messages.some(message => message.accepted) || !fixture.child.connected || fixture.child.exitCode !== null || fixture.child.signalCode !== null, 'acceptance decision');
      assert.equal(fixture.messages.some(message => message.accepted === offered.startupToken), false, 'a stopped provider must not be acknowledged');
    } finally { socket?.destroy(); cleanup(fixture.child); }
  });
}
for (const provider of ['omp', 'codex']) {
  test(`${provider} rejects accept queued while its bridge is stopped and provider exits`, async () => {
    const fixture = launch(provider);
    try {
      const offered = await proposal(fixture);
      process.kill(fixture.child.pid, 'SIGSTOP');
      process.kill(offered.session.pid, 'SIGKILL');
      await until(async () => !await alive(offered.session.pid), 'provider exit while bridge is stopped');
      fixture.child.send({ accept: offered.startupToken });
      process.kill(fixture.child.pid, 'SIGCONT');
      await until(() => fixture.messages.some(message => message.accepted) || !fixture.child.connected || fixture.child.exitCode !== null || fixture.child.signalCode !== null, 'acceptance decision');
      assert.equal(fixture.messages.some(message => message.accepted === offered.startupToken), false, 'an exited provider must not be acknowledged');
    } finally {
      if (fixture.child.pid) { try { process.kill(fixture.child.pid, 'SIGCONT'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      cleanup(fixture.child);
    }
  });
}


test('unclaimed OMP exits when its provider descendant retains stdout, preserving a confirmed sibling', async () => {
  const sibling = launch('omp');
  let target;
  try {
    const siblingOffer = await proposal(sibling);
    sibling.child.send({ accept: siblingOffer.startupToken });
    await until(() => sibling.messages.some(message => message.accepted === siblingOffer.startupToken), 'sibling acknowledgment');
    sibling.child.disconnect();
    const marker = join(home, 'descendant.pid');
    target = launch('omp', { FAKE_DESCENDANT: marker });
    const targetOffer = await proposal(target);
    const descendant = Number(await until(async () => { try { return await readFile(marker, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }, 'descendant marker'));
    assert.equal(await alive(descendant), true);
    target.child.disconnect();
    await until(async () => !await alive(target.child.pid) && !await alive(targetOffer.session.pid), 'unclaimed bridge and provider exit');
    const response = await info(siblingOffer.session._path);
    assert.equal(response.ok, true);
    assert.equal(response.id, siblingOffer.session._runtimeId);
  } finally { cleanup(target?.child); cleanup(sibling.child); }
});
