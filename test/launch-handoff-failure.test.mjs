import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBridge } from '../adapters/launch.mjs';

const fixture = String.raw`
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { bridgeHandoff } from ${JSON.stringify(new URL('../adapters/launch.mjs', import.meta.url).href)};

const mode = process.argv[1];
const provider = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
let providerExited = false, cancelled = 0;
provider.on('exit', () => { providerExited = true; });
const send = process.send.bind(process);
let acceptedWrites = 0;
let release, server;
process.send = (message, callback) => {
  if (!message.accepted) return send(message, callback);
  acceptedWrites++;
  if (mode === 'pending-access') {
    release = () => send(message, callback);
    send({ pending: true, port: server.address().port });
    return true;
  }
  if (mode === 'throw') throw new Error('synthetic send failure');
  if (mode === 'error' || mode === 'error-disconnect') {
    send({ pending: true });
    if (mode === 'error-disconnect') process.once('disconnect', () => setTimeout(() => callback(new Error('synthetic write failure')), 10));
    else setTimeout(() => callback(new Error('synthetic write failure')), 10);
    return true;
  }
  return send(message, error => {
    if (mode === 'success-pending' && process.connected) process.once('disconnect', () => setTimeout(() => callback(error), 10));
    else if (mode === 'success-pending') setTimeout(() => callback(error), 10);
    else callback(error);
  });
};
const canAccept = mode === 'reject' ? () => false : mode === 'predicate-throws' ? () => { throw new Error('synthetic predicate failure'); } : () => true;
let handoff, uncaught = false;
process.on('uncaughtException', () => { uncaught = true; });
process.on('message', message => {
  if (message.release) { release(); return; }
  if (!message.accept) return;
  if (mode !== 'pending-access') setTimeout(finish, 150);
});
const cancel = () => { cancelled++; provider.kill(); };
handoff = mode === 'reject' || mode === 'predicate-throws' ? bridgeHandoff(cancel, { canAccept }) : bridgeHandoff(cancel);
function finish() {
  if (server) server.close();
  if (handoff.cancelled && !providerExited) { provider.once('exit', finish); return; }
  const result = { claimed: handoff.claimed, cancelled: handoff.cancelled, cancelCalls: cancelled, providerExited, acceptedWrites, uncaught, ipcConnected: process.connected };
  const report = () => {
    process.stdout.write(JSON.stringify(result));
    if (process.connected) process.disconnect();
  };
  if (providerExited) report();
  else { provider.once('close', report); provider.kill(); }
}
if (mode === 'legacy' || mode === 'pending-access') process.once('disconnect', () => setTimeout(finish, 30));
if (mode === 'pending-access') {
  server = createServer(socket => socket.end(handoff.claimed ? 'accepted' : 'starting'));
  server.listen(0, '127.0.0.1', () => handoff.ready({ id: 'synthetic', send: true, wait: true }));
} else handoff.ready({ id: 'synthetic', send: true, wait: true });
`;

async function run(t, mode) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', fixture, mode], {
    env: { ...process.env, PERCH_LAUNCH_ACK: mode === 'legacy' ? '0' : '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let stdout = '', stderr = '', accepted = 0, disconnected = false, pendingResponse;
  const stdoutEnd = new Promise(resolve => child.stdout.setEncoding('utf8').on('data', data => { stdout += data; }).once('end', resolve));
  const stderrEnd = new Promise(resolve => child.stderr.setEncoding('utf8').on('data', data => { stderr += data; }).once('end', resolve));
  child.on('disconnect', () => { disconnected = true; });
  child.on('message', message => {
    if (message.ready) {
      if (mode === 'legacy') child.disconnect();
      else child.send({ accept: message.startupToken });
    } else if (message.pending && mode === 'error-disconnect') child.disconnect();
    else if (message.pending && mode === 'pending-access') {
      const socket = connect(message.port, '127.0.0.1');
      socket.setEncoding('utf8').once('data', data => { pendingResponse = data; child.send({ release: true }); });
    }
    else if (message.accepted) { accepted++; child.disconnect(); }
  });
  const [code, signal] = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for fixture: ${stderr}`)), 3000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', (...args) => { clearTimeout(timer); resolve(args); });
  });
  await Promise.all([stdoutEnd, stderrEnd]);
  assert.equal(code, 0, `child failed (${signal}): ${stderr}`);
  return { ...JSON.parse(stdout), accepted, disconnected, pendingResponse };
}

for (const mode of ['error', 'error-disconnect', 'throw', 'reject', 'predicate-throws']) {
  test(`failed handoff ${mode} cancels the provider and disconnects`, { timeout: 5000 }, async t => {
    const result = await run(t, mode);
    assert.deepEqual(
      { claimed: result.claimed, cancelled: result.cancelled, cancelCalls: result.cancelCalls, providerExited: result.providerExited },
      { claimed: false, cancelled: true, cancelCalls: 1, providerExited: true },
      'failed handoff must release the synthetic provider',
    );
    assert.equal(result.uncaught, false, 'handoff failure must not escape');
    assert.equal(result.accepted, 0);
    assert.equal(result.disconnected, true);
    assert.equal(result.ipcConnected, false, 'failed handoff must notify the launcher before cleanup');
    if (mode === 'reject' || mode === 'predicate-throws') assert.equal(result.acceptedWrites, 0);
  });
}

for (const mode of ['success', 'success-pending', 'legacy']) {
  test(`successful handoff ${mode} survives actual disconnect`, { timeout: 5000 }, async t => {
    const result = await run(t, mode);
    assert.equal(result.uncaught, false);
    assert.equal(result.claimed, true);
    assert.equal(result.cancelled, false);
    assert.equal(result.cancelCalls, 0);
    assert.equal(result.providerExited, false, 'synthetic provider remains alive after handoff');
    assert.equal(result.accepted, mode === 'legacy' ? 0 : 1);
    assert.equal(result.disconnected, true);
  });
}

test('pending handoff refuses socket operations until acknowledgment completes', { timeout: 5000 }, async t => {
  const result = await run(t, 'pending-access');
  assert.equal(result.pendingResponse, 'starting');
  assert.equal(result.claimed, true);
  assert.equal(result.cancelCalls, 0);
  assert.equal(result.providerExited, false);
  assert.equal(result.accepted, 1);
});

for (const [mode, message] of [
  ['before', 'Agent disconnected before startup completed'],
  ['after', 'Agent startup could not be confirmed'],
]) {
  test(`launcher reports ${mode === 'after' ? 'an unconfirmed handoff' : 'disconnect before proposal'}`, { timeout: 5000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'perch-handoff-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const bridge = join(directory, 'bridge.mjs');
    await writeFile(bridge, `
if (process.argv[2] === 'before') {
  process.disconnect();
  setInterval(() => {}, 1000);
} else {
  process.on('message', () => { process.disconnect(); setTimeout(() => process.exit(0), 50); });
  process.send({ ready: true, session: { id: 'synthetic', send: true, wait: true }, startupToken: 'synthetic-token' });
}
`);
    await assert.rejects(launchBridge(pathToFileURL(bridge), { cwd: directory, args: [mode] }), { message });
  });
}
