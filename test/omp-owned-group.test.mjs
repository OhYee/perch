import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, lstat, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
let home, bin;
before(async () => {
  home = await mkdtemp(join(tmpdir(), 'perch-omp-owner-'));
  bin = join(home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'omp'), `#!${process.execPath}\n` + String.raw`
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const id = randomUUID(); const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
if (process.env.OWNER_MARKER) {
  const helper = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: ['ignore', 'inherit', 'ignore'] });
  writeFileSync(process.env.OWNER_MARKER, JSON.stringify({ provider: process.pid, helper: helper.pid }));
}
const send = value => console.log(JSON.stringify(value));
send({ type: 'ready', supportedProtocolVersions: [1, 2] });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  const data = req.type === 'negotiate_protocol' ? { protocolVersion: 2 }
    : req.type === 'get_state' ? { sessionId: id, sessionFile: join(dir, 'session.jsonl'), messageCount: 0, isSettled: true } : {};
  send({ type: 'response', id: req.id, command: req.type, success: true, data });
});
`, { mode: 0o700 });
});
after(async () => { if (home) await rm(home, { recursive: true, force: true }); });
async function until(check, label, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await sleep(20); }
  throw new Error(`Timed out waiting for ${label}`);
}
async function status(pid) {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]) };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function alive(pid) { const value = await status(pid); return !!value && !['Z', 'X'].includes(value.state); }
function bridge({ detached = true, marker, ack = true, preload } = {}) {
  const child = spawn(process.execPath, [join(root, 'adapters/omp-rpc-bridge.mjs')], {
    cwd: home, detached, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, HOME: home, PATH: bin, XDG_STATE_HOME: join(home, 'state'), PERCH_LAUNCH_ACK: ack ? '1' : '0',
      ...(marker ? { OWNER_MARKER: marker } : {}), ...(preload ? { NODE_OPTIONS: `--import=${preload}` } : {}) },
  });
  const messages = [];
  child.on('message', message => messages.push(message));
  return { child, messages };
}
async function ready(target) { return until(() => target.messages.find(message => message.ready !== undefined), 'bridge startup'); }
function killOwned(pid, group = false) {
  if (!pid) return;
  try { process.kill(group ? -pid : pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}
async function info(path) {
  const socket = createConnection(path);
  return new Promise((resolve, reject) => {
    let data = '';
    socket.on('connect', () => socket.write('{"op":"info"}\n'));
    socket.on('data', chunk => { data += chunk; if (data.includes('\n')) { socket.destroy(); resolve(JSON.parse(data)); } });
    socket.on('error', reject);
  });
}
async function gone(path) { try { await lstat(path); return false; } catch (error) { if (error.code === 'ENOENT') return true; throw error; } }

test('unconfirmed private group is cleaned without affecting confirmed sibling or unrelated process', async () => {
  const sibling = bridge();
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  const marker = join(home, 'private-marker');
  let target, provider, helper;
  try {
    const siblingOffer = await ready(sibling);
    assert.equal(siblingOffer.ready, true);
    sibling.child.send({ accept: siblingOffer.startupToken });
    await until(() => sibling.messages.some(message => message.accepted === siblingOffer.startupToken), 'confirmed sibling');
    sibling.child.disconnect();
    target = bridge({ marker });
    const offer = await ready(target);
    assert.equal(offer.ready, true);
    ({ provider, helper } = JSON.parse(await until(async () => { try { return await readFile(marker, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }, 'helper marker')));
    assert.equal(provider, offer.session.pid);
    const bridgeState = await status(target.child.pid);
    const providerState = await status(provider);
    const helperState = await status(helper);
    assert.equal(bridgeState.group, target.child.pid);
    assert.equal(bridgeState.session, target.child.pid);
    assert.equal(providerState.parent, target.child.pid);
    assert.equal(providerState.group, bridgeState.group);
    assert.equal(helperState.group, bridgeState.group);
    assert.notEqual((await status(unrelated.pid)).group, bridgeState.group);
    assert.equal(await alive(helper), true);
    target.child.disconnect();
    await until(async () => !await alive(target.child.pid) && !await alive(provider), 'bridge and provider exit');
    await until(async () => !await alive(helper), 'same-group auxiliary exit');
    assert.equal(await gone(offer.session._path), true, 'only the owned socket must be cleaned');
    assert.equal(await alive(unrelated.pid), true);
    assert.equal(await alive(sibling.child.pid), true);
    assert.equal((await info(siblingOffer.session._path)).ok, true);
  } finally {
    killOwned(target?.child.pid, true); killOwned(provider); killOwned(helper);
    killOwned(sibling.child.pid, true); killOwned(unrelated.pid, true);
  }
});

for (const mode of ['shared-group', 'unreadable-group']) {
  test(`${mode} cannot start an unowned OMP provider`, async () => {
    const marker = join(home, `${mode}-marker`);
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    let target;
    try {
      let preload;
      if (mode === 'unreadable-group') {
        preload = join(home, 'preload.mjs');
        await writeFile(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';\n` +
          `const read = fs.readFileSync; fs.readFileSync = function(path, ...rest) { if (path === '/proc/self/stat') { const error = new Error('synthetic denial'); error.code = 'EACCES'; throw error; } return read.call(this, path, ...rest); }; syncBuiltinESMExports();\n`);
      }
      target = bridge({ detached: mode !== 'shared-group', marker, preload });
      if (mode === 'shared-group') assert.equal((await status(target.child.pid)).group, (await status(process.pid)).group);
      const result = await ready(target);
      assert.equal(result.ready, false, 'unverifiable process group must be rejected');
      assert.match(result.error, /group|ownership|confirm/i);
      assert.equal(await readFile(marker, 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error)), '', 'provider must not start');
      assert.equal(await alive(sentinel.pid), true, 'shared process group must not be signaled');
    } finally {
      if (target?.child.pid) killOwned(target.child.pid, mode !== 'shared-group');
      killOwned(sentinel.pid);
      try { const value = JSON.parse(await readFile(marker, 'utf8')); killOwned(value.provider); killOwned(value.helper); } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    }
  });
}

test('confirmed OMP remains usable through an old one-message launcher', async () => {
  const target = bridge({ ack: false });
  try {
    const offer = await ready(target);
    assert.equal(offer.ready, true);
    assert.equal(offer.startupToken, undefined);
    target.child.disconnect();
    assert.equal((await info(offer.session._path)).ok, true);
  } finally { killOwned(target.child.pid, true); }
});
