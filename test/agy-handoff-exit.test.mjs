import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function until(check, label) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await sleep(20); }
  throw new Error(`Timed out waiting for ${label}`);
}
async function alive(pid) {
  try { const raw = await readFile(`/proc/${pid}/stat`, 'utf8'); return raw.slice(raw.lastIndexOf(')') + 2, raw.lastIndexOf(')') + 3) !== 'Z'; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return false; throw error; }
}
test('AGY refuses a startup proposal after its provider exits', async () => {
  const home = await mkdtemp(join(tmpdir(), 'perch-agy-handoff-'));
  const bin = join(home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'package.json'), '{"type":"module"}');
  const source = (await readFile(new URL('../fixtures/agy.mjs', import.meta.url), 'utf8')).replace('#!/usr/bin/env node', `#!${process.execPath}`);
  await writeFile(join(bin, 'agy'), source, { mode: 0o700 });
  const bridge = spawn(process.execPath, [fileURLToPath(new URL('../adapters/agy-acp-bridge.mjs', import.meta.url)), 'new', `agy:${randomUUID()}`], {
    cwd: home, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, HOME: home, PATH: bin, XDG_STATE_HOME: join(home, 'state'), PERCH_LAUNCH_ACK: '1' },
  });
  const messages = [];
  bridge.on('message', message => messages.push(message));
  try {
    const offer = await until(() => messages.find(message => message.ready === true), 'proposal');
    process.kill(offer.session.pid, 'SIGKILL');
    await until(async () => !await alive(offer.session.pid), 'provider exit');
    await sleep(200);
    if (bridge.connected) bridge.send({ accept: offer.startupToken });
    await until(() => messages.some(message => message.accepted) || !bridge.connected || bridge.exitCode !== null || bridge.signalCode !== null, 'acceptance decision');
    assert.equal(messages.some(message => message.accepted === offer.startupToken), false, 'a stopped provider must not be acknowledged');
  } finally {
    if (bridge.pid) { try { process.kill(-bridge.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    await rm(home, { recursive: true, force: true });
  }
});
