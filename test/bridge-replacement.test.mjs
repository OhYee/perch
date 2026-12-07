import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as codex from '../adapters/codex.mjs';
import * as claude from '../adapters/claude.mjs';

async function environment(run) {
  const home = await mkdtemp(join(tmpdir(), 'perch-replacement-'));
  const bin = join(home, 'bin');
  const old = { ...process.env };
  await mkdir(bin);
  await writeFile(join(bin, 'package.json'), '{"type":"module"}');
  Object.assign(process.env, { HOME: home, PATH: bin, CODEX_HOME: join(home, 'codex'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_FIXTURE_LOG: join(home, 'codex.log'), LC_ALL: 'C' });
  try { await run({ home, bin }); }
  finally {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(old, key)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(home, { recursive: true, force: true });
  }
}

test('a resumed Codex ID rejects the original bridge generation on every operation', async () => {
  await environment(async ({ home, bin }) => {
    const id = randomUUID();
    const original = await readFile(new URL('../fixtures/codex.mjs', import.meta.url), 'utf8');
    const source = original.replace('#!/usr/bin/env node', `#!${process.execPath}`)
      .replace('const threadId = randomUUID();', `const threadId = ${JSON.stringify(id)};`);
    await writeFile(join(bin, 'codex'), source, { mode: 0o700 });
    let first, current;
    try {
      first = await codex.start({ cwd: home });
      await codex.close(first);
      current = await codex.start({ cwd: home });
      assert.equal(current.id, first.id);
      assert.notEqual(current.pid, first.pid);
      for (const operation of [
        () => codex.send(first, 'stale turn'),
        () => codex.send(first, 'stale queued turn', { steer: true }),
        () => codex.history(first, Infinity),
        () => codex.waitIdle(first, 0),
        () => codex.close(first),
      ]) await assert.rejects(operation, /generation|identity|session/i);
      assert.equal((await codex.waitIdle(current, 0)).status, 'completed');
      const log = (await readFile(process.env.CODEX_FIXTURE_LOG, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(log.filter(entry => entry.method === 'turn/start').length, 0);
      assert.notEqual(first._generation, current._generation);
    } finally {
      if (current) await codex.close(current).catch(() => {});
      else if (first) await codex.close(first).catch(() => {});
    }
  });
});

test('Codex legacy requests remain supported and generation-bound calls cannot fall back', async () => {
  await environment(async ({ home }) => {
    const id = randomUUID();
    const dir = codex.managedDir();
    await mkdir(dir, { mode: 0o700 });
    const path = join(dir, `${id}.sock`);
    const methods = [];
    const server = createServer(socket => {
      socket.on('error', () => {});
      socket.once('data', data => {
        const message = JSON.parse(data.toString());
        methods.push(message.method);
        if (message.method === 'send') socket.end('{"result":{"turnId":"legacy-turn"}}\n');
        else socket.end('{"error":"Unsupported Codex managed request"}\n');
      });
    });
    try {
      await new Promise((resolve, reject) => server.once('error', reject).listen(path, resolve));
      await chmod(path, 0o600);
      const row = { id: `codex:${id}`, _threadId: id, _managed: true, _socket: path, _protocolVersion: 2,
        _steerQueue: true, send: true, wait: true, close: true };
      assert.equal((await codex.send(row, 'legacy message')).turnId, 'legacy-turn');
      await assert.rejects(codex.send({ ...row, _generation: randomUUID() }, 'old generation'), error => error.deliveryUnknown !== true);
      assert.deepEqual(methods, ['send', 'guarded']);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test('Claude history and legacy requests retain the original generation contract', async () => {
  await environment(async ({ home }) => {
    const source = join(home, 'claude.c');
    const binary = join(home, 'claude-native');
    await writeFile(source, String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(int argc, char **argv) {
  const char *id = NULL;
  for (int i = 1; i + 1 < argc; i++) if (!strcmp(argv[i], "--session-id")) id = argv[i + 1];
  if (!id) return 2;
  setvbuf(stdout, NULL, _IONBF, 0);
  char *line = NULL; size_t cap = 0;
  while (getline(&line, &cap, stdin) > 0) {
    char *u = strstr(line, "\"uuid\":\""); if (!u) continue;
    u += strlen("\"uuid\":\""); char *end = strchr(u, '"'); if (!end) continue; *end = 0;
    printf("{\"type\":\"user\",\"isReplay\":true,\"session_id\":\"%s\",\"uuid\":\"%s\"}\n", id, u);
    printf("{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"%s\",\"user_message_uuid\":\"%s\"}\n", id, u);
  }
  free(line); return 0;
}`);
    execFileSync('/usr/bin/cc', [source, '-o', binary], { env: { ...process.env, PATH: '/usr/bin:/bin' } });
    let row;
    try {
      row = await claude.start({ cwd: home, executable: binary });
      assert.deepEqual(await claude.history(row, Infinity), []);
      await assert.rejects(claude.history({ ...row, _generation: randomUUID() }, Infinity), /generation|identity|session/i);
      const legacy = { ...row };
      delete legacy._generation;
      await claude.send(legacy, 'legacy message');
      assert.equal((await claude.waitIdle(row, 2000)).status, 'completed');
      assert.deepEqual(await claude.history(row, Infinity), [{ role: 'user', text: 'legacy message' }]);
    } finally { if (row) await claude.close(row).catch(() => {}); }
  });
});
