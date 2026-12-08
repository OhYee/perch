import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { register } from 'node:module';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as codex from '../adapters/codex.mjs';

// Only this adapter import redirects its launcher; the launcher itself still handles
// the old child's single-ready IPC message and all managed requests use sockets.
const adapterURL = new URL('../adapters/codex.mjs', import.meta.url).href;
const launchURL = new URL('../adapters/launch.mjs', import.meta.url).href;
const mockURL = `data:text/javascript,${encodeURIComponent(`import { launchBridge as launch } from ${JSON.stringify(launchURL)};
export function launchBridge(_module, options) { return launch(new URL(process.env.CODEX_LEGACY_ENTRY), options); }`)}`;
const loader = `export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL === ${JSON.stringify(`${adapterURL}?legacy-start`)} && specifier === './launch.mjs')
    return { url: ${JSON.stringify(mockURL)}, shortCircuit: true };
  return nextResolve(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(loader)}`, import.meta.url);
const legacyStart = await import(`${adapterURL}?legacy-start`);

async function environment(run) {
  const root = await mkdtemp(join(tmpdir(), 'codex-legacy-start-'));
  const bin = join(root, 'bin');
  const previous = { ...process.env };
  await mkdir(bin);
  Object.assign(process.env, { HOME: root, CODEX_HOME: join(root, 'home'),
    CODEX_FIXTURE_LOG: join(root, 'fixture.log'), PATH: `${bin}:${previous.PATH}` });
  try {
    const entry = join(root, 'old-bridge.mjs');
    await writeFile(entry, `process.send({ ready: true, session: JSON.parse(process.env.CODEX_LEGACY_ROW) });\nprocess.on('disconnect', () => process.exit());\n`);
    process.env.CODEX_LEGACY_ENTRY = pathToFileURL(entry).href;
    await run({ root, bin });
  } finally {
    await rm(codex.managedDir(), { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(previous, key)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
}

async function oldBridge(id) {
  const dir = codex.managedDir();
  await mkdir(dir, { mode: 0o700 });
  const path = join(dir, `${id}.sock`);
  const row = { id: `codex:${id}`, _threadId: id, _managed: true, _socket: path, _protocolVersion: 2,
    send: true, history: true, wait: true, close: true, status: 'idle' };
  const frames = [];
  const server = createServer(socket => {
    let data = '';
    socket.on('error', () => {});
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const frame = JSON.parse(data.slice(0, data.indexOf('\n')));
      frames.push(frame);
      const result = frame.method === 'send' ? { turnId: 'old-turn' }
        : frame.method === 'history' ? { turns: [] }
          : frame.method === 'idle' ? { active: false, turn: null } : true;
      socket.end(JSON.stringify({ result }) + '\n');
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(path, resolve));
  await chmod(path, 0o600);
  process.env.CODEX_LEGACY_ROW = JSON.stringify(row);
  return { row, frames, stop: () => new Promise(resolve => server.close(resolve)) };
}

test('single-ready start works with an old bridge that ignores the origin marker', async () => {
  await environment(async ({ root }) => {
    const old = await oldBridge(randomUUID());
    try {
      const row = await legacyStart.start({ cwd: root });
      assert.equal((await legacyStart.send(row, 'old bridge')).turnId, 'old-turn');
      assert.deepEqual(await legacyStart.waitIdle(row, 0), { status: 'completed' });
      assert.deepEqual(await legacyStart.history(row, Infinity), []);
      await legacyStart.close(row);
      assert.deepEqual(old.frames.map(frame => [frame.method, frame.legacyBridge]), [
        ['send', true], ['idle', true], ['history', true], ['close', true],
      ]);
    } finally { await old.stop(); }
  });
});

test('a replacement bridge rejects every operation from a single-ready start', async t => {
  const operations = {
    send: row => legacyStart.send(row, 'stale message'),
    wait: row => legacyStart.waitIdle(row, 0),
    history: row => legacyStart.history(row, Infinity),
    close: row => legacyStart.close(row),
  };
  for (const [name, operation] of Object.entries(operations)) {
    await t.test(name, async () => {
      await environment(async ({ root, bin }) => {
        const id = randomUUID();
        const old = await oldBridge(id);
        let stale;
        try { stale = await legacyStart.start({ cwd: root }); }
        finally { await old.stop(); }
        const original = await readFile(new URL('../fixtures/codex.mjs', import.meta.url), 'utf8');
        const source = original.replace('#!/usr/bin/env node', `#!${process.execPath}`)
          .replace('const threadId = randomUUID();', `const threadId = ${JSON.stringify(id)};`);
        await writeFile(join(bin, 'codex'), source, { mode: 0o700 });
        await symlink(process.execPath, join(bin, 'node'));
        let current;
        try {
          current = await codex.start({ cwd: root });
          assert.equal(current.id, stale.id);
          const { _generation, ...unmarked } = current;
          const before = await readFile(process.env.CODEX_FIXTURE_LOG, 'utf8');
          const [result] = await Promise.allSettled([operation(stale)]);
          const after = await readFile(process.env.CODEX_FIXTURE_LOG, 'utf8');
          const live = await codex.lookupBridge(current.id);
          assert.equal(result.status, 'rejected', `stale ${name} must be rejected`);
          assert.match(result.reason.message, /generation changed/i);
          assert.notEqual(result.reason.deliveryUnknown, true);
          assert.equal(after, before, `stale ${name} reached the provider`);
          assert.equal(live?._generation, _generation, `stale ${name} stopped the replacement`);
          assert.deepEqual(await codex.waitIdle(unmarked, 0), { status: 'completed' });
          assert.deepEqual(await codex.history(unmarked, Infinity), []);
          await codex.send(unmarked, 'old client');
          assert.deepEqual(await codex.waitIdle(unmarked, 1000), { status: 'completed' });
          assert.equal((await codex.history(unmarked, Infinity))[0].text, 'old client');
          await codex.close(unmarked);
          assert.equal(await codex.lookupBridge(current.id), null);
        } finally {
          if (current) await codex.close(current).catch(() => {});
        }
      });
    });
  }
});
