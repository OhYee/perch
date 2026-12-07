import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

test('Codex rejects an unconfirmed startup when its provider state cannot be read', async () => {
  const home = await mkdtemp(join(tmpdir(), 'perch-proc-unreadable-'));
  const bin = join(home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'package.json'), '{"type":"module"}');
  const fixture = (await readFile(new URL('../fixtures/codex.mjs', import.meta.url), 'utf8')).replace('#!/usr/bin/env node', `#!${process.execPath}`);
  await writeFile(join(bin, 'codex'), fixture, { mode: 0o700 });
  const preload = join(home, 'preload.mjs');
  await writeFile(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';\n` +
    `const read = fs.readFileSync; fs.readFileSync = function(path, ...rest) { if (typeof path === 'string' && /^\\/proc\\/\\d+\\/stat$/.test(path)) { const error = new Error('synthetic denial'); error.code = 'EACCES'; throw error; } return read.call(this, path, ...rest); }; syncBuiltinESMExports();\n`);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../adapters/codex-bridge.mjs', import.meta.url))], {
    cwd: home, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, HOME: home, PATH: bin, CODEX_HOME: join(home, 'codex'), PERCH_LAUNCH_ACK: '1', NODE_OPTIONS: `--import=${preload}` },
  });
  const messages = [];
  child.on('message', message => messages.push(message));
  try {
    const deadline = Date.now() + 4000;
    while (!messages.some(message => message.ready) && Date.now() < deadline) await sleep(20);
    const proposal = messages.find(message => message.ready);
    assert.ok(proposal, 'bridge must reach ready with a live synthetic provider');
    process.kill(proposal.session.pid, 0);
    child.send({ accept: proposal.startupToken });
    while (!messages.some(message => message.accepted) && child.connected && Date.now() < deadline) await sleep(20);
    assert.equal(messages.some(message => message.accepted === proposal.startupToken), false, 'unverifiable provider must not be acknowledged');
  } finally {
    if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    await rm(home, { recursive: true, force: true });
  }
});
