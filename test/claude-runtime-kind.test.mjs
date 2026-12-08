import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

test('Linux bridge identity respects the runtime kind', { skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-kind-'));
  const renamed = join(dir, 'perch-runtime');
  const externalBridge = join(dir, 'claude-bridge.mjs');
  const socketDir = `/tmp/agent-session-claude-${process.getuid()}`;
  const id = randomUUID();
  const socketPath = join(socketDir, `${id}.sock`);
  const server = `
    async function serve() {
      if (process.env.TEST_INTERNAL_ARGS) {
        const { open, readFile } = await import('node:fs/promises');
        const fields = (await readFile('/proc/self/stat', 'utf8')).split(') ').at(-1).split(' ');
        const start = Number(fields[45]);
        const end = Number(fields[46]);
        const bytes = Buffer.from(JSON.parse(process.env.TEST_INTERNAL_ARGS).join('\\0') + '\\0');
        if (bytes.length !== end - start) throw new Error('fixture argv size mismatch');
        const mem = await open('/proc/self/mem', 'r+');
        try { await mem.write(bytes, 0, bytes.length, start); } finally { await mem.close(); }
      }
      const server = net.createServer(socket => socket.once('data', () => socket.end(JSON.stringify({
        id: process.env.TEST_ID, pid: process.pid, bridgePid: process.pid, cwd: process.cwd(),
        managed: true, running: true, status: 'idle', protocolVersion: 2
      }) + '\\n')));
      server.listen(process.env.TEST_SOCKET, () => console.log('ready'));
    }
  `;
  let child;
  try {
    await mkdir(socketDir, { recursive: true, mode: 0o700 });
    await copyFile(process.execPath, renamed);
    await writeFile(externalBridge, `import net from 'node:net';\n${server}\nawait serve();\n`);
    const original = await readFile(join(root, 'adapters/claude.mjs'), 'utf8');
    const entries = {};
    for (const kind of ['package', 'mjs', 'native']) {
      const runtime = join(dir, `${kind}-runtime.mjs`);
      const entry = join(dir, `${kind}-entry.mjs`);
      entries[kind] = entry;
      await writeFile(runtime, `export const kind = ${JSON.stringify(kind)}; export const entry = ${JSON.stringify(entry)};\n`);
      const source = original
        .replaceAll("'./processes.mjs'", JSON.stringify(pathToFileURL(join(root, 'adapters/processes.mjs')).href))
        .replaceAll("'./launch.mjs'", JSON.stringify(pathToFileURL(join(root, 'adapters/launch.mjs')).href))
        .replaceAll("'../portable-runtime.mjs'", JSON.stringify(pathToFileURL(runtime).href));
      await writeFile(entry, `${source}\n${server}\nif (process.argv[2] === '--lookup') console.log(JSON.stringify(await lookupBridge('claude:' + process.env.TEST_ID)));\nelse if (process.argv[2] === '--perch-internal-bridge') await serve();\n`);
    }
    const cases = [
      ['mjs accepts its internal bridge', 'mjs', 'portable', true],
      ['mjs rejects a neighboring source bridge', 'mjs', 'source', false],
      ['mjs rejects native-shaped invocation', 'mjs', 'internal', false],
      ['package accepts its source bridge', 'package', 'source', true],
      ['package rejects portable invocation', 'package', 'portable', false],
      ['package rejects native-shaped invocation', 'package', 'internal', false],
      ['native accepts its internal bridge', 'native', 'internal', true],
      ['native rejects a neighboring source bridge', 'native', 'source', false],
      ['native rejects portable invocation', 'native', 'portable', false],
      ['ordinary Node clients retain existing bridge behavior', 'mjs', 'node', true],
    ];
    for (const [name, kind, shape, accepted] of cases) {
      await t.test(name, async () => {
        const entry = entries[kind];
        const executable = shape === 'node' ? process.execPath : renamed;
        const env = { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, TEST_ID: id, TEST_SOCKET: socketPath };
        let args;
        let expectedArgs;
        if (shape === 'portable') {
          args = [entry, '--perch-internal-bridge', 'claude-bridge.mjs', '/bin/true', '--managed'];
        } else if (shape === 'internal') {
          args = [externalBridge, '--managed', '--model', 'x'.repeat(300)];
          const fixed = [renamed, '--perch-internal-bridge', 'claude-bridge.mjs', '/bin/true', '--managed', '--model'];
          const available = Buffer.byteLength([renamed, ...args].join('\0') + '\0') - Buffer.byteLength(fixed.join('\0') + '\0') - 1;
          assert.ok(available > 0);
          expectedArgs = [...fixed, 'x'.repeat(available)];
          env.TEST_INTERNAL_ARGS = JSON.stringify(expectedArgs);
        } else {
          args = [externalBridge, '/bin/true', '--managed'];
        }
        try {
          child = spawn(executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
          let stderr = '';
          child.stderr.on('data', data => { stderr += data; });
          await new Promise((resolve, reject) => {
            child.stdout.once('data', resolve);
            child.once('error', reject);
            child.once('exit', code => reject(new Error(`fixture exited ${code}: ${stderr}`)));
          });
          if (expectedArgs) {
            assert.deepEqual((await readFile(`/proc/${child.pid}/cmdline`, 'utf8')).split('\0').slice(0, -1), expectedArgs);
          }
          const result = JSON.parse((await exec(executable, [entry, '--lookup'], { env })).stdout);
          assert.equal(result?.id ?? null, accepted ? `claude:${id}` : null);
          if (accepted) assert.equal(result._managed, true);
        } finally {
          if (child && child.exitCode === null && child.signalCode === null) {
            const closed = new Promise(resolve => child.once('close', resolve));
            child.kill();
            await closed;
          }
          child = undefined;
          await unlink(socketPath).catch(() => {});
        }
      });
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(resolve => child.once('close', resolve));
      child.kill('SIGKILL');
      await closed;
    }
    await unlink(socketPath).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
