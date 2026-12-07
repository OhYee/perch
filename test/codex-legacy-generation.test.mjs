import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as codex from '../adapters/codex.mjs';

async function environment(run) {
  const root = await mkdtemp(join(tmpdir(), 'codex-legacy-generation-'));
  const bin = join(root, 'bin');
  const previous = { ...process.env };
  await mkdir(bin);
  Object.assign(process.env, {
    HOME: root, CODEX_HOME: join(root, 'home'), CODEX_FIXTURE_LOG: join(root, 'fixture.log'),
    PATH: `${bin}:${previous.PATH}`,
  });
  try { await run({ root, bin }); }
  finally {
    await rm(codex.managedDir(), { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(previous, key)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(root, { recursive: true, force: true });
  }
}

async function legacyBridge(id) {
  const dir = codex.managedDir();
  await mkdir(dir, { mode: 0o700 });
  const path = join(dir, `${id}.sock`);
  const row = { id: `codex:${id}`, _threadId: id, _managed: true, _socket: path, _protocolVersion: 2,
    _steerQueue: true, send: true, history: true, wait: true, close: true, status: 'idle' };
  const frames = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    let data = '';
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const frame = JSON.parse(data.slice(0, data.indexOf('\n')));
      frames.push(frame);
      const result = frame.method === 'info' ? row
        : frame.method === 'send' ? { turnId: 'legacy-turn' }
          : frame.method === 'history' ? { turns: [] }
            : frame.method === 'idle' ? { active: false, turn: null } : true;
      socket.end(JSON.stringify({ result }) + '\n');
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(path, resolve));
  await chmod(path, 0o600);
  return { row, frames, stop: () => new Promise(resolve => server.close(resolve)) };
}

test('legacy discovery marks only legacy operations and old bridges ignore the marker', async () => {
  await environment(async () => {
    const legacy = await legacyBridge(randomUUID());
    try {
      const row = await codex.lookupBridge(legacy.row.id);
      assert.equal((await codex.send(row, 'legacy')).turnId, 'legacy-turn');
      assert.deepEqual(await codex.waitIdle(row, 0), { status: 'completed' });
      assert.deepEqual(await codex.history(row, Infinity), []);
      await codex.close(row);
      assert.equal(row._legacyBridge, true);
      assert.deepEqual(legacy.frames.map(frame => [frame.method, frame.legacyBridge]), [
        ['info', undefined], ['send', true], ['idle', true], ['history', true], ['close', true],
      ]);
      await codex.send(legacy.row, 'unmarked old client');
      assert.deepEqual(legacy.frames.at(-1), { method: 'send', params: { text: 'unmarked old client' } });
      await codex.send({ ...row, _generation: 'generation' }, 'guarded');
      assert.deepEqual(legacy.frames.at(-1), { method: 'guarded', generation: 'generation',
        request: { method: 'send', params: { text: 'guarded' } } });
    } finally { await legacy.stop(); }
  });
});

test('a replacement Codex bridge rejects operations from a discovered legacy bridge', async t => {
  const operations = {
    send: row => codex.send(row, 'stale message'),
    wait: row => codex.waitIdle(row, 0),
    history: row => codex.history(row, Infinity),
    close: row => codex.close(row),
  };
  for (const [name, operation] of Object.entries(operations)) {
    await t.test(name, async () => {
      await environment(async ({ root, bin }) => {
        const id = randomUUID();
        const legacy = await legacyBridge(id);
        const stale = await codex.lookupBridge(legacy.row.id);
        await legacy.stop();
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
          assert.deepEqual(await codex.waitIdle(unmarked, 0), { status: 'completed' });
          assert.deepEqual(await codex.history(unmarked, Infinity), []);
          const before = await readFile(process.env.CODEX_FIXTURE_LOG, 'utf8');
          await assert.rejects(operation(stale), error => {
            assert.match(error.message, /legacy|generation|identity|session/i);
            assert.notEqual(error.deliveryUnknown, true);
            return true;
          });
          assert.equal(await readFile(process.env.CODEX_FIXTURE_LOG, 'utf8'), before);
          const discovered = await codex.lookupBridge(current.id);
          assert.equal(discovered._generation, _generation);
          assert.equal(discovered._legacyBridge, undefined);
          assert.deepEqual(await codex.history(current, Infinity), []);
          await codex.send(unmarked, 'old client');
          assert.deepEqual(await codex.waitIdle(unmarked, 1000), { status: 'completed' });
          assert.deepEqual(await codex.history(unmarked, Infinity), [
            { role: 'user', text: 'old client' }, { role: 'assistant', text: 'not the answer' },
            { role: 'assistant', text: 'answer fixture-turn-1' },
          ]);
          await codex.close(unmarked);
          assert.equal(await codex.lookupBridge(current.id), null);
        } finally {
          if (current) await codex.close(current).catch(() => {});
        }
      });
    });
  }
});
