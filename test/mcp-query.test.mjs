import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const ok = value => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
const call = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const text = result => JSON.parse(result.result.content[0].text);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'perch-mcp-query-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  await mkdir(config);
  await writeFile(join(config, 'config.yml'), 'roles:\n  reviewer:\n    provider: omp\n    label: 评审\n    write: false\n');
  return { root, env: { HOME: root, PERCH_CONFIG_DIR: config, PATH: process.env.PATH } };
}

test('query MCP exposes only implemented reads and validates arguments', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const calls = [], directories = [];
  const rt = createMcpRuntime({ cwd: root, env, runCli: async (args, options) => {
    calls.push(args);
    directories.push(options.cwd);
    if (args[0] === 'roles') return ok({ sources: [], idleCloseSeconds: 0, roles: [{ name: 'reviewer' }] });
    if (args[0] === 'list') return ok([{ id: 'omp:test', kind: 'session' }]);
    if (args[0] === 'history') return ok([{ role: 'user', text: '合成消息' }]);
    throw new Error('unexpected CLI');
  } });
  const init = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'perch');
  const tools = await rt.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(tools.result.tools.map(tool => tool.name), ['perch_roles', 'perch_list', 'perch_history', 'perch_start', 'perch_send', 'perch_input', 'perch_wait', 'perch_wait_all', 'perch_close', 'perch_debate']);
  assert.equal(text(await rt.handleMessage(call(3, 'perch_roles'))).roles[0].name, 'reviewer');
  assert.equal(text(await rt.handleMessage(call(4, 'perch_list', { provider: 'omp' })))[0].id, 'omp:test');
  assert.equal(text(await rt.handleMessage(call(5, 'perch_history', { id: 'omp:test', limit: 3 })))[0].text, '合成消息');
  assert.deepEqual(calls, [['roles', '--cwd=.', '--json'], ['list', '--json', '--provider', 'omp'], ['history', 'omp:test', '--json', '--limit', '3']]);
  assert.deepEqual(directories, [root, root, root]);
  for (const args of [{ id: '--all' }, { id: 'omp:test', limit: 0 }, { id: 'omp:test', limit: 501 }, { id: 'omp:test', all: true, limit: 3 }]) {
    assert.equal((await rt.handleMessage(call(6, 'perch_history', args))).result.isError, true);
  }
  assert.equal((await rt.handleMessage(call(6, 'perch_list', { provider: 'untrusted' }))).result.isError, true);
  assert.equal((await rt.handleMessage(call(6, 'perch_resume', { id: 'omp:test' }))).error.code, -32602);
  assert.equal((await rt.handleMessage(call(6, 'perch_list', { owned: true }))).result.isError, true);
  assert.equal((await rt.handleMessage(call(6, 'perch_history', { id: 'omp:test', unknown: true }))).result.isError, true);
  assert.equal(calls.length, 3);
  const resources = await rt.handleMessage({ jsonrpc: '2.0', id: 7, method: 'resources/list' });
  assert.deepEqual(resources.result.resources.map(item => item.uri), ['perch://roles', 'perch://system']);
  const roles = await rt.handleMessage({ jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'perch://roles' } });
  assert.equal(JSON.parse(roles.result.contents[0].text).roles[0].name, 'reviewer');
  assert.equal(await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await rt.handleMessage({ jsonrpc: '2.0', id: 9, method: 'no/such/method' })).error.code, -32601);
});

test('system resource renders roles and project overrides through the CLI', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env });
  const request = { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'perch://system' } };
  const read = async () => {
    const response = await rt.handleMessage(request);
    assert.equal(response.error, undefined, JSON.stringify(response));
    assert.equal(response.result.contents[0].mimeType, 'text/markdown');
    return response.result.contents[0].text;
  };
  assert.match(await read(), /reviewer/);
  await mkdir(join(root, '.perch'));
  await writeFile(join(root, '.perch', 'SYSTEM.md'), 'Project instructions\n\n{{roles}}');
  const overridden = await read();
  assert.match(overridden, /^Project instructions/);
  assert.match(overridden, /评审/);
  assert.doesNotMatch(overridden, /\{\{roles\}\}/);
  await rm(join(root, '.perch', 'SYSTEM.md'));
  const outside = await mkdtemp(join(tmpdir(), 'perch-system-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'secret.md'), 'OUTSIDE_SENTINEL');
  await symlink(join(outside, 'secret.md'), join(root, '.perch', 'SYSTEM.md'));
  assert.doesNotMatch(await read(), /OUTSIDE_SENTINEL/);
  await rm(join(root, '.perch', 'SYSTEM.md'));
  await symlink(outside, join(root, 'escape'));
  await writeFile(join(root, '.perch', 'config.yml'), 'systemPromptFiles:\n  - ./escape/secret.md\n');
  assert.doesNotMatch(await read(), /OUTSIDE_SENTINEL/);
  await writeFile(join(root, '.perch', 'config.yml'), '');
  await writeFile(join(root, '.perch', 'SYSTEM.md'), 'OVERSIZED_SENTINEL' + 'x'.repeat(256 * 1024));
  assert.doesNotMatch(await read(), /OVERSIZED_SENTINEL/);
});

test('system resource uses cancellable bounded query channel', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  let received;
  const rt = createMcpRuntime({ cwd: root, env, runCli: async (args, options) => {
    received = { args, options };
    return ok({ prompt: 'Rendered instructions', warnings: [] });
  } });
  const response = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'perch://system' } });
  assert.equal(response.result?.contents[0].text, 'Rendered instructions');
  assert.deepEqual(received.args, ['--perch-internal-system']);
  assert.equal(received.options.cwd, root);
  assert.equal(received.options.timeoutMs, 15000);
  assert.ok(received.options.signal);
});

test('MCP stdio cwd selects and canonicalizes project and rejects invalid paths', { timeout: 15000 }, async t => {
  const { root, env } = await fixture(t);
  const project = join(root, ' project ');
  await mkdir(join(project, '.perch'), { recursive: true });
  await writeFile(join(project, '.perch', 'SYSTEM.md'), 'CWD_PROJECT_SENTINEL');
  await symlink(project, join(root, 'project-link'));
  for (const cwd of [project, join(root, 'project-link')]) {
    const child = spawn(process.execPath, [cli, 'mcp', '--stdio', '--cwd', cwd], { cwd: root, env });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    let output = '', stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => {});
    const closed = new Promise(resolve => child.once('close', resolve));
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('\n')) child.stdin.end(); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'perch://system' } }) + '\n');
    assert.equal(await closed, 0, stderr);
    assert.match(JSON.parse(output).result.contents[0].text, /^CWD_PROJECT_SENTINEL/);
  }
  await writeFile(join(root, 'file'), 'not a directory');
  for (const cwd of [join(root, 'missing'), join(root, 'file'), '']) {
    const result = spawnSync(process.execPath, [cli, 'mcp', '--stdio', '--cwd', cwd], { cwd: root, env, input: '', encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('query MCP stdio preserves UTF-8 framing and returns parse errors', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  for (const framed of [false, true]) {
    const input = new PassThrough(), output = new PassThrough();
    const chunks = [];
    let received;
    const responseReady = new Promise(resolve => { received = resolve; });
    output.on('data', chunk => {
      chunks.push(chunk);
      const value = Buffer.concat(chunks).toString();
      const json = framed ? value.slice(value.indexOf('\r\n\r\n') + 4) : value.trim();
      try { if (JSON.parse(json).id === 10) received(); } catch {}
    });
    const running = runMcpStdio({ input, output, cwd: root, env });
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'perch_roles', arguments: { cwd: root }, _meta: { label: '标记' } } });
    const wire = Buffer.from(framed ? `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}` : `${payload}\n`);
    const split = wire.indexOf(Buffer.from('标记')) + 1;
    input.write(wire.subarray(0, split));
    input.write(wire.subarray(split));
    await responseReady;
    input.end();
    await running;
    const response = Buffer.concat(chunks).toString();
    const json = framed ? response.slice(response.indexOf('\r\n\r\n') + 4) : response.trim();
    assert.equal(text(JSON.parse(json)).roles[0].label, '评审');
    if (framed) assert.equal(Number(/^Content-Length: (\d+)/i.exec(response)[1]), Buffer.byteLength(json));
    assert.equal(text(JSON.parse(json)).roles[0].name, 'reviewer');
  }
  const input = new PassThrough(), output = new PassThrough();
  let response = '';
  output.on('data', chunk => { response += chunk; });
  const running = runMcpStdio({ input, output, cwd: root, env });
  input.end('{bad json}\n');
  await running;
  assert.equal(JSON.parse(response).error.code, -32700);
});

test('query MCP rejects oversized frames before dispatch', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  for (const wire of [`Content-Length: ${1024 * 1024 + 1}\r\n\r\n`, 'x'.repeat(1024 * 1024 + 1)]) {
    const input = new PassThrough(), output = new PassThrough();
    let response = '';
    output.on('data', chunk => { response += chunk; });
    const running = runMcpStdio({ input, output, cwd: root, env });
    input.end(wire);
    await running;
    const json = response.startsWith('Content-Length:') ? response.slice(response.indexOf('\r\n\r\n') + 4) : response;
    assert.match(JSON.parse(json).error.message, /size limit/i);
  }
});


test('query MCP closes an oversized input without waiting for EOF', { timeout: 5000 }, async t => {
  const { root, env } = await fixture(t);
  const child = spawn(process.execPath, [cli, 'mcp', '--stdio'], { cwd: root, env });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stdin.on('error', () => {});
  const exit = new Promise(resolve => child.once('close', resolve));
  child.stdin.write('x'.repeat(1024 * 1024 + 1));
  const code = await Promise.race([exit, new Promise(resolve => setTimeout(() => resolve('timeout'), 2000))]);
  assert.equal(code, 0);
  assert.match(JSON.parse(output).error.message, /size limit/i);
});
test('query MCP CLI starts over stdio and publishes only query tools', async t => {
  const { root, env } = await fixture(t);
  const data = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ].map(value => JSON.stringify(value)).join('\n') + '\n';
  const child = spawnSync(process.execPath, [cli, 'mcp', '--stdio'], { cwd: root, env, input: data, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  const responses = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(responses.find(row => row.id === 1).result.serverInfo.name, 'perch');
  assert.deepEqual(responses.find(row => row.id === 2).result.tools.map(tool => tool.name), ['perch_roles', 'perch_list', 'perch_history', 'perch_start', 'perch_send', 'perch_input', 'perch_wait', 'perch_wait_all', 'perch_close', 'perch_debate']);
});

test('query MCP help is available in both languages', async t => {
  const { root, env } = await fixture(t);
  for (const lang of ['en', 'zh']) {
    const child = spawnSync(process.execPath, [cli, 'mcp', '--help', '--lang', lang], { cwd: root, env, encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /perch mcp --stdio/);
    assert.match(child.stdout, lang === 'en' ? /MCP queries and managed session operations/ : /MCP 查询与托管会话操作/);
    assert.match(child.stdout, lang === 'en' ? /full-access providers/ : /全权限提供方/);
  }
});

test('query contract negotiates the latest supported version and handles JSON-RPC batches', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env });
  const initialized = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  const batch = await rt.handleMessage([
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'missing' },
    null,
  ]);
  assert.equal(batch.length, 3);
  assert.deepEqual(batch.find(row => row.id === 2).result, {});
  assert.equal(batch.find(row => row.id === 3).error.code, -32601);
  assert.equal(batch.find(row => row.id === null).error.code, -32600);
  assert.equal(await rt.handleMessage([{ jsonrpc: '2.0', method: 'notifications/initialized' }]), null);
  assert.equal((await rt.handleMessage([])).error.code, -32600);
});

test('query contract cancels only the specified query and suppresses its response', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const jobs = new Map();
  const rt = createMcpRuntime({ cwd: root, env, runCli: (args, { signal }) => new Promise((resolve, reject) => {
    jobs.set(args[1], { resolve, signal });
    signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true });
  }) });
  const first = rt.handleMessage(call(1, 'perch_history', { id: 'omp:first' }));
  const second = rt.handleMessage(call(2, 'perch_history', { id: 'omp:second' }));
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(jobs.get('omp:first').signal.aborted, true);
  assert.equal(jobs.get('omp:second').signal.aborted, false);
  jobs.get('omp:second').resolve(ok([{ role: 'user', text: 'second' }]));
  assert.equal(await first, null);
  assert.equal(text(await second)[0].text, 'second');
  assert.equal(jobs.size, 2);
});

test('query contract cancels pending subprocess queries when stdin ends', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  let started, signal, body = '';
  const ready = new Promise(resolve => { started = resolve; });
  output.on('data', chunk => { body += chunk; });
  const running = runMcpStdio({ input, output, cwd: root, env, runCli: (_args, options) => new Promise((resolve, reject) => {
    signal = options.signal;
    if (signal) signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true });
    else resolve(ok([]));
    started();
  }) });
  input.write(`${JSON.stringify(call(1, 'perch_history', { id: 'omp:first' }))}\n`);
  await ready;
  input.end();
  await running;
  assert.equal(signal?.aborted, true);
  assert.equal(body, '');
});

test('query contract reports partial discovery without exposing provider diagnostics', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env, runCli: async () => ({ code: 1, stdout: JSON.stringify([{ id: 'omp:kept' }]), stderr: 'agy: secret diagnostic' }) });
  const response = await rt.handleMessage(call(1, 'perch_list'));
  const payload = text(response);
  assert.equal(response.result.isError, true);
  assert.equal(payload.incomplete, true);
  assert.equal(payload.sessions[0].id, 'omp:kept');
  assert.doesNotMatch(response.result.content[0].text, /secret diagnostic/);
});

test('query contract reports unknown tools and invalid arguments as JSON-RPC errors', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  let calls = 0;
  const rt = createMcpRuntime({ cwd: root, env, runCli: async () => { calls++; return ok([]); } });
  assert.equal((await rt.handleMessage(call(1, 'not-a-tool'))).error.code, -32602);
  assert.equal((await rt.handleMessage(call(2, 'perch_list', null))).error.code, -32602);
  assert.equal((await rt.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'perch://missing' } })).error.code, -32002);
  assert.equal(calls, 0);
});

test('query contract counts leading whitespace in a fragmented line frame', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  let body = '';
  output.on('data', chunk => { body += chunk; });
  const running = runMcpStdio({ input, output, cwd: root, env });
  input.write(' '.repeat(700000));
  input.end(' '.repeat(400000));
  await running;
  assert.match(JSON.parse(body).error.message, /size limit/i);
});

test('query contract resolves cwd exactly and rejects missing or non-directory paths', async t => {
  const { root, env } = await fixture(t);
  const dir = join(root, ' project ');
  await mkdir(join(dir, '.perch'), { recursive: true });
  await writeFile(join(dir, '.perch', 'config.yml'), 'roles:\n  local:\n    provider: agy\n');
  await writeFile(join(root, 'not-a-directory'), 'file');
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env });
  const good = await rt.handleMessage(call(1, 'perch_roles', { cwd: dir }));
  assert.ok(text(good).roles.some(role => role.name === 'local'));
  for (const cwd of [join(root, 'missing'), join(root, 'not-a-directory')]) {
    assert.equal((await rt.handleMessage(call(2, 'perch_roles', { cwd }))).result.isError, true);
  }
});

test('query contract runs role configuration through the bounded CLI channel', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const calls = [];
  const rt = createMcpRuntime({ cwd: root, env, runCli: async (args, options) => {
    calls.push({ args, signal: options.signal });
    return ok({ sources: [], idleCloseSeconds: 33, roles: [{ name: 'cli-role' }] });
  } });
  const response = await rt.handleMessage(call(1, 'perch_roles', { cwd: root }));
  assert.equal(text(response).roles[0].name, 'cli-role');
  assert.equal(text(response).idleCloseSeconds, 33);
  assert.deepEqual(calls[0].args, ['roles', `--cwd=${root}`, '--json']);
  assert.ok(calls[0].signal);
});

test('query contract bounds concurrent CLI queries with explicit errors', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const releases = [];
  let calls = 0;
  const rt = createMcpRuntime({ cwd: root, env, runCli: async () => {
    calls++;
    if (calls > 8) return ok([]);
    return new Promise(resolve => releases.push(() => resolve(ok([]))));
  } });
  const pending = Array.from({ length: 8 }, (_, i) => rt.handleMessage(call(i + 1, 'perch_list')));
  const extra = await rt.handleMessage(call(9, 'perch_list'));
  releases.forEach(release => release());
  await Promise.all(pending);
  assert.equal(calls, 8);
  assert.equal(extra.result.isError, true);
  assert.match(extra.result.content[0].text, /concurr|busy|limit/i);
});

test('query contract rejects duplicate Content-Length before later frames', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  for (const delta of [0, 1]) {
    const input = new PassThrough(), output = new PassThrough();
    let response = '';
    output.on('data', chunk => { response += chunk; });
    const running = runMcpStdio({ input, output, cwd: root, env });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    input.write(`Content-Length: ${Buffer.byteLength(body)}\r\nContent-Length: `);
    input.end(`${Buffer.byteLength(body) + delta}\r\n\r\n${body}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    await running;
    const json = response.slice(response.indexOf('\r\n\r\n') + 4);
    assert.equal(JSON.parse(json).error.code, -32700);
  }
});

test('query contract bounds output buffering and resumes after backpressure', { timeout: 5000 }, async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough({ highWaterMark: 16 });
  const running = runMcpStdio({ input, output, cwd: root, env });
  input.write(Array.from({ length: 100 }, (_, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })).join('\n') + '\n');
  await new Promise(resolve => setImmediate(resolve));
  const queued = output.writableLength;
  let text = '';
  output.on('data', chunk => { text += chunk; });
  while (text.split('\n').filter(Boolean).length < 100) await new Promise(resolve => setImmediate(resolve));
  input.end();
  await running;
  assert.ok(queued < 512, `output buffered ${queued} bytes while blocked`);
  assert.equal(text.split('\n').filter(Boolean).length, 100);
});

test('query contract rejects incomplete framed input in framed output', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  let response = '';
  output.on('data', chunk => { response += chunk; });
  const running = runMcpStdio({ input, output, cwd: root, env });
  input.end('Content-Length: 50\r\n\r\n{');
  await running;
  assert.match(response, /^Content-Length:/);
  assert.equal(JSON.parse(response.slice(response.indexOf('\r\n\r\n') + 4)).error.code, -32700);
});

test('query contract stops when the output transport closes', { timeout: 3000 }, async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  t.after(() => input.destroy());
  const running = runMcpStdio({ input, output, cwd: root, env });
  output.destroy();
  const status = await Promise.race([running.then(() => 'closed'), new Promise(resolve => setTimeout(() => resolve('stuck'), 500))]);
  assert.equal(status, 'closed');
});

test('query contract cancels one member without cancelling the rest of its batch', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env, runCli: (args, { signal }) => {
    if (args[1] === 'omp:second') return Promise.resolve(ok([{ role: 'user', text: 'kept' }]));
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  } });
  const result = await rt.handleMessage([
    call(1, 'perch_history', { id: 'omp:first' }),
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
    call(2, 'perch_history', { id: 'omp:second' }),
  ]);
  assert.deepEqual(result.map(row => row.id), [2]);
  assert.equal(text(result[0])[0].text, 'kept');
});

test('query contract reaps only the cancelled synthetic CLI process', { timeout: 5000 }, async t => {
  const { root, env } = await fixture(t);
  const fakeCli = join(root, 'fake-cli.cjs');
  await writeFile(fakeCli, `const fs = require('node:fs');\nfs.writeFileSync(process.env.HOME + '/pid-' + process.argv[3], String(process.pid));\nsetInterval(() => {}, 1000);\n`);
  const { createMcpRuntime, runPerchCli } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env, runCli: (args, options) => runPerchCli(args, { ...options, invocation: [process.execPath, fakeCli] }) });
  t.after(() => rt.shutdown());
  const first = rt.handleMessage(call(1, 'perch_history', { id: 'first' }));
  const second = rt.handleMessage(call(2, 'perch_history', { id: 'second' }));
  const readPid = async name => {
    for (let i = 0; i < 100; i++) {
      try { return Number(await readFile(join(root, `pid-${name}`), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Synthetic CLI did not start');
  };
  const [firstPid, secondPid] = await Promise.all([readPid('first'), readPid('second')]);
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(await first, null);
  assert.throws(() => process.kill(firstPid, 0), { code: 'ESRCH' });
  assert.doesNotThrow(() => process.kill(secondPid, 0));
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  assert.equal(await second, null);
  assert.throws(() => process.kill(secondPid, 0), { code: 'ESRCH' });
});

test('query contract accepts multiple individually bounded frames in one large chunk', { timeout: 5000 }, async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  let response = '';
  output.on('data', chunk => { response += chunk; });
  const running = runMcpStdio({ input, output, cwd: root, env });
  const requests = Array.from({ length: 80 }, (_, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping', params: { padding: 'x'.repeat(30000) } }));
  input.end(requests.join('\n') + '\n');
  await running;
  const rows = response.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 80);
  assert.ok(rows.every(row => row.result && !row.error));
});

test('query contract reaps in-flight queries on EOF while output is blocked', { timeout: 3000 }, async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough({ highWaterMark: 16 });
  let started, aborted;
  const ready = new Promise(resolve => { started = resolve; });
  const killed = new Promise(resolve => { aborted = resolve; });
  const running = runMcpStdio({ input, output, cwd: root, env, runCli: (_args, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted(); reject(new Error('cancelled')); }, { once: true });
    started();
  }) });
  t.after(() => { output.destroy(); input.destroy(); });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n${JSON.stringify(call(2, 'perch_history', { id: 'worker' }))}\n`);
  await ready;
  await new Promise(resolve => setImmediate(resolve));
  input.end();
  const outcome = await Promise.race([killed.then(() => 'aborted'), new Promise(resolve => setTimeout(() => resolve('stuck'), 500))]);
  output.resume();
  await running;
  assert.equal(outcome, 'aborted');
});

test('query contract returns correlated errors when a batch response exceeds its byte budget', { timeout: 5000 }, async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  const payload = ok([{ role: 'user', text: '你'.repeat(3 * 1024 * 1024) }]);
  let body = '', received;
  const ready = new Promise(resolve => { received = resolve; });
  output.on('data', chunk => { body += chunk; if (body.includes('\n')) received(); });
  const running = runMcpStdio({ input, output, cwd: root, env, runCli: async () => payload });
  input.write(`${JSON.stringify(Array.from({ length: 4 }, (_, i) => call(i + 1, 'perch_history', { id: `worker-${i}` })))}\n`);
  await ready;
  input.end();
  await running;
  const response = JSON.parse(body);
  assert.deepEqual(response.map(item => item.id), [1, 2, 3, 4]);
  assert.ok(response.every(item => item.error?.code === -32000));
});

test('query contract counts the newline in the raw line frame limit', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  let body = '';
  output.on('data', chunk => { body += chunk; });
  const running = runMcpStdio({ input, output, cwd: root, env });
  input.write(' '.repeat(1024 * 1024));
  input.end('\n');
  await running;
  assert.match(JSON.parse(body).error.message, /size limit/i);
});

test('query contract rejects oversized fragmented headers', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  let body = '';
  output.on('data', chunk => { body += chunk; });
  const running = runMcpStdio({ input, output, cwd: root, env });
  input.write('Content-Length: 1\r\nX-Pad: ' + 'x'.repeat(4096));
  input.end('x'.repeat(4096));
  await running;
  assert.match(body, /^Content-Length:/);
  assert.match(JSON.parse(body.slice(body.indexOf('\r\n\r\n') + 4)).error.message, /size limit/i);
});

test('query contract stops a synthetic CLI that exceeds the output limit', { timeout: 5000 }, async t => {
  const { env } = await fixture(t);
  const { runPerchCli } = await import('../mcp.mjs');
  await assert.rejects(runPerchCli([], {
    env,
    timeoutMs: 4000,
    invocation: [process.execPath, '-e', 'process.stdout.write("x".repeat(16 * 1024 * 1024 + 1))'],
  }), /output exceeded size limit/i);
});

test('query final resolves option-like relative cwd against the server cwd', async t => {
  const { root, env } = await fixture(t);
  await mkdir(join(root, '--help', '.perch'), { recursive: true });
  await writeFile(join(root, '--help', '.perch', 'config.yml'), 'roles:\n  relative:\n    provider: agy\n');
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env });
  const result = await rt.handleMessage(call(1, 'perch_roles', { cwd: '--help' }));
  assert.ok(text(result).roles.some(role => role.name === 'relative'));
});

test('query final accepts a maximum-sized header split within its delimiter', async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const input = new PassThrough(), output = new PassThrough();
  let response = '';
  output.on('data', chunk => { response += chunk; });
  const running = runMcpStdio({ input, output, cwd: root, env });
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const prefix = `Content-Length: ${Buffer.byteLength(body)}\r\nX-Pad: `;
  const header = prefix + 'x'.repeat(8192 - Buffer.byteLength(prefix));
  input.write(`${header}\r`);
  await new Promise(resolve => setImmediate(resolve));
  input.end(`\n\r\n${body}`);
  await running;
  assert.deepEqual(JSON.parse(response.slice(response.indexOf('\r\n\r\n') + 4)).result, {});
});

test('query final bounds batch item count with one protocol error', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env });
  const response = await rt.handleMessage(Array(10000).fill(null));
  assert.equal(Array.isArray(response), false);
  assert.equal(response.error.code, -32600);
  assert.match(response.error.message, /batch.*limit|batch.*large/i);
});

test('query final closes a stalled output with buffered input and cancels queries', { timeout: 4000 }, async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const originalTimer = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => originalTimer(fn, ms === 5000 ? 30 : ms, ...args);
  t.after(() => { globalThis.setTimeout = originalTimer; });
  const input = new PassThrough(), output = new PassThrough({ highWaterMark: 16 });
  t.after(() => { input.destroy(); output.destroy(); });
  let started, aborted;
  const ready = new Promise(resolve => { started = resolve; });
  const killed = new Promise(resolve => { aborted = resolve; });
  const running = runMcpStdio({ input, output, cwd: root, env, runCli: (_args, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted(); reject(new Error('cancelled')); }, { once: true });
    started();
  }) });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n${JSON.stringify(call(2, 'perch_history', { id: 'worker' }))}\n`);
  await ready;
  await new Promise(resolve => setImmediate(resolve));
  input.end(`${' '.repeat(100)}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })}\n`);
  const state = await Promise.race([killed.then(() => 'aborted'), new Promise(resolve => originalTimer(() => resolve('stuck'), 500))]);
  if (state === 'stuck') output.destroy();
  await running;
  assert.equal(state, 'aborted');
});

test('query final exposes empty resource templates and preserves IDs for invalid params', async t => {
  const { root, env } = await fixture(t);
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env });
  const templates = await rt.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/templates/list' });
  assert.deepEqual(templates.result, { resourceTemplates: [] });
  const invalid = await rt.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: [] });
  assert.equal(invalid.id, 5);
  assert.equal(invalid.error.code, -32602);
});

async function waitForPidFile(path) {
  for (let i = 0; i < 150; i++) {
    try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Synthetic process did not start');
}

async function processRunning(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      return !/^\d+\s+\(.*\)\s+Z\s/.test(stat);
    }
    process.kill(pid, 0);
    return true;
  } catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return false; throw error; }
}

test('query final cancels a synthetic provider process tree without touching another group', { timeout: 5000, skip: process.platform === 'win32' }, async t => {
  const { root, env } = await fixture(t);
  const fake = join(root, 'tree.cjs');
  await writeFile(fake, `const { spawn } = require('node:child_process');\nconst fs = require('node:fs');\nconst child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\nfs.writeFileSync(process.env.HOME + '/tree-' + process.argv[3], JSON.stringify({ parent: process.pid, child: child.pid }));\nsetInterval(() => {}, 1000);\n`);
  const { createMcpRuntime, runPerchCli } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env, runCli: (args, options) => runPerchCli(args, { ...options, invocation: [process.execPath, fake] }) });
  const pids = [];
  t.after(() => { rt.shutdown(); for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} } });
  const first = rt.handleMessage(call(1, 'perch_history', { id: 'first' }));
  const second = rt.handleMessage(call(2, 'perch_history', { id: 'second' }));
  const [a, b] = await Promise.all([waitForPidFile(join(root, 'tree-first')), waitForPidFile(join(root, 'tree-second'))]);
  pids.push(a.child, b.child);
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(await first, null);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(await processRunning(a.child), false);
  assert.equal(await processRunning(b.child), true);
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  assert.equal(await second, null);
});

test('query final EPIPE closes the synthetic query before server exit', { timeout: 5000 }, async t => {
  const { root, env } = await fixture(t);
  const fake = join(root, 'hang.cjs');
  const marker = join(root, 'child.json');
  await writeFile(fake, `require('node:fs').writeFileSync(process.env.TEST_PID_FILE, JSON.stringify(process.pid));\nsetInterval(() => {}, 1000);\n`);
  const prelude = `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'; import { pathToFileURL } from 'node:url'; const original = cp.spawn; cp.spawn = (_cmd, _args, opts) => original(process.execPath, [process.env.TEST_FAKE], opts); syncBuiltinESMExports(); process.argv = [process.execPath, process.env.TEST_CLI, 'mcp', '--stdio']; await import(pathToFileURL(process.env.TEST_CLI));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', prelude], { cwd: root, env: { ...env, TEST_PID_FILE: marker, TEST_FAKE: fake, TEST_CLI: cli } });
  child.stdin.on('error', () => {});
  let pid;
  t.after(() => { child.kill('SIGKILL'); if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} } });
  const exited = new Promise(resolve => child.once('close', resolve));
  child.stdin.write(`${JSON.stringify(call(1, 'perch_history', { id: 'worker' }))}\n`);
  pid = await waitForPidFile(marker);
  child.stdout.destroy();
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  await exited;
  assert.equal(await processRunning(pid), false);
});

test('query final keeps its process group identifiable after CLI exit', { timeout: 5000, skip: process.platform !== 'linux' }, async t => {
  const { root, env } = await fixture(t);
  const fake = join(root, 'early-exit.cjs');
  await writeFile(fake, `const { spawn } = require('node:child_process');\nconst fs = require('node:fs');\nconst child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });\nfs.writeFileSync(process.env.HOME + '/early.json', JSON.stringify({ parent: process.pid, child: child.pid }));\nprocess.exit(0);\n`);
  const { createMcpRuntime, runPerchCli } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env, runCli: (args, options) => runPerchCli(args, { ...options, invocation: [process.execPath, fake] }) });
  let childPid;
  t.after(() => { rt.shutdown(); if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch {} } });
  const pending = rt.handleMessage(call(1, 'perch_history', { id: 'worker' }));
  const pids = await waitForPidFile(join(root, 'early.json'));
  childPid = pids.child;
  for (let i = 0; i < 100 && await processRunning(pids.parent); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await processRunning(pids.parent), false);
  const stat = await readFile(`/proc/${childPid}/stat`, 'utf8');
  const group = Number(/^\d+\s+\(.*\)\s+\S+\s+\d+\s+(\d+)/.exec(stat)?.[1]);
  assert.ok(group && group !== process.pid);
  assert.equal(await processRunning(group), true, 'the owned group leader must remain alive until cleanup');
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(await pending, null);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await processRunning(childPid), false);
});

test('query final escalates timeout for a synthetic CLI that ignores SIGTERM', { timeout: 5000, skip: process.platform === 'win32' }, async t => {
  const { root, env } = await fixture(t);
  const fake = join(root, 'ignore-term.cjs');
  const marker = join(root, 'ignore.json');
  await writeFile(fake, `process.on('SIGTERM', () => {});\nrequire('node:fs').writeFileSync(process.env.HOME + '/ignore.json', JSON.stringify(process.pid));\nsetInterval(() => {}, 1000);\n`);
  const { runPerchCli } = await import('../mcp.mjs');
  let pid;
  t.after(() => { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} } });
  const query = runPerchCli([], { env, cwd: root, timeoutMs: 200, invocation: [process.execPath, fake] });
  const observed = query.then(() => null, error => error);
  pid = await waitForPidFile(marker);
  assert.match((await observed).message, /timed out/i);
  assert.equal(await processRunning(pid), false);
});

test('query final passes shell metacharacters in cwd as literal path data', async t => {
  const { root, env } = await fixture(t);
  const directory = join(root, '$(touch injected)');
  await mkdir(join(directory, '.perch'), { recursive: true });
  await writeFile(join(directory, '.perch', 'config.yml'), 'roles:\n  literal:\n    provider: omp\n');
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env });
  assert.ok(text(await rt.handleMessage(call(1, 'perch_roles', { cwd: directory }))).roles.some(role => role.name === 'literal'));
  await assert.rejects(readFile(join(root, 'injected')), { code: 'ENOENT' });
});

test('query guardian survives TERM until an inherited-pipe descendant is killed', { timeout: 5000, skip: process.platform !== 'linux' }, async t => {
  const { root, env } = await fixture(t);
  const fake = join(root, 'early-ignore.cjs');
  await writeFile(fake, `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const c = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], {stdio:['ignore','inherit','inherit']}); fs.writeFileSync(process.env.HOME+'/early-ignore.json', JSON.stringify({child:c.pid})); setTimeout(()=>process.exit(0),100);`);
  const { createMcpRuntime, runPerchCli } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env, runCli: (args, opts) => runPerchCli(args, { ...opts, invocation: [process.execPath, fake] }) });
  let childPid;
  t.after(() => { rt.shutdown(); if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch {} } });
  const query = rt.handleMessage(call(1, 'perch_history', { id: 'worker' }));
  childPid = (await waitForPidFile(join(root, 'early-ignore.json'))).child;
  await new Promise(resolve => setTimeout(resolve, 200));
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  const state = await Promise.race([query.then(() => 'stopped'), new Promise(resolve => setTimeout(() => resolve('stuck'), 1500))]);
  if (state === 'stuck') { process.kill(childPid, 'SIGKILL'); await query; }
  assert.equal(state, 'stopped');
  assert.equal(await processRunning(childPid), false);
});

test('query cancellation preserves the TERM grace period before forced group kill', { timeout: 5000, skip: process.platform !== 'linux' }, async t => {
  const { root, env } = await fixture(t);
  const fake = join(root, 'grace.cjs');
  await writeFile(fake, `const { spawn }=require('node:child_process'); const fs=require('node:fs'); const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'}); fs.writeFileSync(process.env.HOME+'/grace.json',JSON.stringify({child:c.pid})); setInterval(()=>{},1000);`);
  const { createMcpRuntime, runPerchCli } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env, runCli: (args, opts) => runPerchCli(args, { ...opts, invocation: [process.execPath, fake] }) });
  let childPid;
  t.after(() => { rt.shutdown(); if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch {} } });
  const query = rt.handleMessage(call(1, 'perch_history', { id: 'worker' }));
  childPid = (await waitForPidFile(join(root, 'grace.json'))).child;
  await new Promise(resolve => setTimeout(resolve, 100));
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  await new Promise(resolve => setTimeout(resolve, 100));
  const aliveDuringGrace = await processRunning(childPid);
  await query;
  assert.equal(aliveDuringGrace, true);
  assert.equal(await processRunning(childPid), false);
});

test('query roles preserves symlink parent semantics in relative cwd', async t => {
  const { root, env } = await fixture(t);
  await mkdir(join(root, 'target', 'inner'), { recursive: true });
  await mkdir(join(root, 'target', '.perch'));
  await writeFile(join(root, 'target', '.perch', 'config.yml'), 'roles:\n  physical:\n    provider: agy\n');
  await symlink(join(root, 'target', 'inner'), join(root, 'link'));
  const { createMcpRuntime } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env });
  assert.ok(text(await rt.handleMessage(call(1, 'perch_roles', { cwd: 'link/..' }))).roles.some(role => role.name === 'physical'));
});

test('query cancellation waits for helper terminal state after guardian close', {
  timeout: 15000,
  skip: process.platform !== 'linux' || process.env.PERCH_MCP_EXIT_REGRESSION !== '1',
}, async t => {
  const { root, env } = await fixture(t);
  const barrier = fileURLToPath(new URL('./fixtures/mcp-exit-barrier.py', import.meta.url));
  const { createInterface } = await import('node:readline');
  const cp = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const tracer = spawn('/usr/bin/python3', [barrier, 'trace'], { env, cwd: root });
  let traceErrors = '';
  tracer.stderr.on('data', chunk => { traceErrors += chunk; });
  tracer.stdin.on('error', () => {});
  const traceClosed = new Promise(resolve => tracer.once('close', code => resolve(code)));
  const events = createInterface({ input: tracer.stdout })[Symbol.asyncIterator]();
  // 消费事件握手，不用等待时长制造或隐藏 guardian/helper 的退出顺序。
  const event = async expected => {
    const next = await events.next();
    assert.equal(next.done, false, `tracer ended before ${expected}: ${traceErrors}`);
    const value = JSON.parse(next.value);
    assert.equal(value.event, expected);
    return value;
  };
  const controller = new AbortController();
  t.after(() => { controller.abort(); tracer.stdin.end(); tracer.kill('SIGKILL'); });
  const marker = join(root, 'barrier-helper.json');
  const fake = join(root, 'barrier-query.cjs');
  await writeFile(fake, `require('node:child_process').spawn('/usr/bin/python3', ${JSON.stringify([barrier, 'helper', String(tracer.pid), marker])}, {stdio:'ignore'}); setInterval(()=>{},1000);`);
  const { runPerchCli } = await import('../mcp.mjs');
  let guardianClosed;
  const originalSpawn = cp.spawn;
  // 只观察真实 ChildProcess 的 close；不替换进程、信号或生产实现。
  cp.spawn = (...args) => {
    const child = originalSpawn(...args);
    guardianClosed = new Promise(resolve => child.once('close', resolve));
    return child;
  };
  syncBuiltinESMExports();
  let query;
  try {
    query = runPerchCli([], { env, cwd: root, signal: controller.signal, timeoutMs: 10000, invocation: [process.execPath, fake] });
  } finally {
    cp.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
  let settled = false;
  const observed = query.then(() => { settled = true; return null; }, error => { settled = true; return error; });
  const helper = await waitForPidFile(marker);
  tracer.stdin.write(`${helper}\n`);
  await event('attached');
  controller.abort();
  const held = await event('exit-held');
  await guardianClosed;
  await new Promise(resolve => setImmediate(resolve));
  tracer.stdin.write('probe\n');
  const probe = await event('probe');
  const settledBeforeHelperExit = settled;
  tracer.stdin.write('release\n');
  const terminal = await event('terminal');
  const error = await observed;
  assert.equal(await traceClosed, 0, traceErrors);
  t.diagnostic(JSON.stringify({ guardianClosed: true, settledBeforeHelperExit, held, probe, terminal }));
  assert.ok(held.grace >= 0.9, 'SIGTERM must retain its one-second grace period');
  assert.equal(probe.helperTerminal, false, 'the controlled helper must still be before terminal state');
  assert.equal(terminal.helperTerminal, true, 'release must allow real helper termination');
  assert.equal(terminal.signal, 9);
  assert.equal(error?.name, 'AbortError');
  assert.equal(settledBeforeHelperExit, false, 'query must not settle at guardian close while the helper is nonterminal');
});

test('query output allows a slow reader that completes bounded chunks', { timeout: 5000 }, async t => {
  const { root, env } = await fixture(t);
  const { runMcpStdio } = await import('../mcp.mjs');
  const originalTimer = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => originalTimer(fn, ms === 5000 ? 60 : ms, ...args);
  t.after(() => { globalThis.setTimeout = originalTimer; });
  const input = new PassThrough();
  let body = '', ended;
  const done = new Promise(resolve => { ended = resolve; });
  const output = new Writable({ highWaterMark: 8192, write(chunk, _encoding, callback) {
    originalTimer(() => { body += chunk; callback(); if (body.includes('\n')) ended('complete'); }, 15);
  } });
  t.after(() => { input.destroy(); output.destroy(); });
  output.once('close', () => ended('closed'));
  const running = runMcpStdio({ input, output, cwd: root, env, runCli: async () => ok([{ role: 'user', text: 'x'.repeat(12288) }]) });
  input.write(`${JSON.stringify(call(1, 'perch_history', { id: 'worker' }))}\n`);
  const state = await done;
  input.end();
  await running;
  assert.equal(state, 'complete');
  assert.equal(text(JSON.parse(body))[0].text.length, 12288);
});

async function launchSyntheticMcp(t, root, env, { stalledOutput = false, injectError = false } = {}) {
  const fake = join(root, 'server-query.cjs'), marker = join(root, 'server-pid.json');
  await writeFile(fake, `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.env.TEST_PID_FILE,JSON.stringify(process.pid));setInterval(()=>{},1000);`);
  const prelude = `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'; import { pathToFileURL } from 'node:url'; const original=cp.spawn; cp.spawn=(cmd,args,opts)=>cmd==='/bin/sh' ? original(cmd,[args[0],args[1],args[2],process.execPath,process.env.TEST_FAKE],opts) : original(cmd,args,opts); syncBuiltinESMExports(); ${injectError ? "process.on('SIGUSR1',()=>process.stdout.emit('error',Object.assign(new Error('synthetic output error'),{code:'ENOSPC'})));" : ''} process.argv=[process.execPath,process.env.TEST_CLI,'mcp','--stdio']; await import(pathToFileURL(process.env.TEST_CLI));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', prelude], { cwd: root, env: { ...env, TEST_FAKE: fake, TEST_PID_FILE: marker, TEST_CLI: cli } });
  child.stdin.on('error', () => {});
  child.stderr.resume();
  if (!stalledOutput) child.stdout.resume();
  let pid;
  t.after(() => { child.kill('SIGKILL'); if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} } });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.stdin.write(`${JSON.stringify(call(1, 'perch_history', { id: 'worker' }))}\n`);
  pid = await waitForPidFile(marker);
  return { child, pid, exited };
}

async function eventuallyStopped(pid) {
  for (let i = 0; i < 100; i++) {
    if (!await processRunning(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

for (const sig of ['SIGTERM', 'SIGINT', 'SIGKILL']) {
  test(`query guardian cleans up after server ${sig}`, { timeout: 5000, skip: process.platform === 'win32' }, async t => {
    const { root, env } = await fixture(t);
    const { child, pid, exited } = await launchSyntheticMcp(t, root, env);
    child.kill(sig);
    await exited;
    assert.equal(await eventuallyStopped(pid), true);
  });
}

test('query non-EPIPE stdout errors still clean up active work', { timeout: 5000, skip: process.platform === 'win32' }, async t => {
  const { root, env } = await fixture(t);
  const { child, pid, exited } = await launchSyntheticMcp(t, root, env, { injectError: true });
  child.kill('SIGUSR1');
  await exited;
  assert.equal(await eventuallyStopped(pid), true);
});

test('query real stdout stall closes server and query while reader stays open', { timeout: 12000, skip: process.platform === 'win32' }, async t => {
  const { root, env } = await fixture(t);
  const { child, pid, exited } = await launchSyntheticMcp(t, root, env, { stalledOutput: true });
  const requests = Array.from({ length: 30000 }, (_, id) => JSON.stringify({ jsonrpc: '2.0', id: id + 2, method: 'ping' })).join('\n') + '\n';
  child.stdin.write(requests);
  let timer;
  const state = await Promise.race([exited.then(() => 'exited'), new Promise(resolve => { timer = setTimeout(() => resolve('stuck'), 9000); })]);
  clearTimeout(timer);
  if (state === 'stuck') child.kill('SIGKILL');
  assert.equal(state, 'exited');
  assert.equal(await eventuallyStopped(pid), true);
});

for (const control of ['cancel', 'eof']) {
  test(`query handles ${control} during a long slowly progressing response`, { timeout: 3000 }, async t => {
    const { root, env } = await fixture(t);
    const { runMcpStdio } = await import('../mcp.mjs');
    const input = new PassThrough();
    let received = '', signalStarted, signalAborted, signalChunk;
    const started = new Promise(resolve => { signalStarted = resolve; });
    const aborted = new Promise(resolve => { signalAborted = resolve; });
    const chunkWritten = new Promise(resolve => { signalChunk = resolve; });
    const output = new Writable({ write(chunk, _encoding, callback) {
      setTimeout(() => { received += chunk; callback(); signalChunk(); }, 10);
    } });
    t.after(() => { input.destroy(); output.destroy(); });
    const running = runMcpStdio({ input, output, cwd: root, env, runCli: (args, { signal }) => {
      if (args[1] === 'large') return Promise.resolve(ok([{ role: 'user', text: 'x'.repeat(128 * 1024) }]));
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { signalAborted(); reject(new Error('cancelled')); }, { once: true });
        signalStarted();
      });
    } });
    input.write(`${JSON.stringify(call(1, 'perch_history', { id: 'large' }))}\n${JSON.stringify(call(2, 'perch_history', { id: 'slow' }))}\n`);
    await Promise.all([started, chunkWritten]);
    if (control === 'cancel') input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })}\n`);
    else input.end(' \n');
    const state = await Promise.race([aborted.then(() => 'aborted'), new Promise(resolve => setTimeout(() => resolve('delayed'), 300))]);
    const responseFinished = received.includes('\n');
    output.destroy();
    input.destroy();
    await running;
    assert.equal(state, 'aborted');
    assert.equal(responseFinished, false);
  });
}

test('query guardian does not execute sleep from untrusted PATH', { timeout: 5000, skip: process.platform === 'win32' }, async t => {
  const { root, env } = await fixture(t);
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'sleep'), '#!/bin/sh\nprintf attacked > "$HOME/sleep-executed"\nexec /bin/sleep 60\n', { mode: 0o700 });
  env.PATH = bin;
  const fake = join(root, 'early-with-child.cjs');
  await writeFile(fake, `const {spawn}=require('node:child_process'); const fs=require('node:fs'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit']}); fs.writeFileSync(process.env.HOME+'/path-child.json',JSON.stringify(c.pid)); process.exit(0);`);
  const { createMcpRuntime, runPerchCli } = await import('../mcp.mjs');
  const rt = createMcpRuntime({ cwd: root, env, runCli: (args, opts) => runPerchCli(args, { ...opts, invocation: [process.execPath, fake] }) });
  let childPid;
  t.after(() => { rt.shutdown(); if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch {} } });
  const query = rt.handleMessage(call(1, 'perch_history', { id: 'worker' }));
  childPid = await waitForPidFile(join(root, 'path-child.json'));
  await new Promise(resolve => setTimeout(resolve, 150));
  const executed = await readFile(join(root, 'sleep-executed'), 'utf8').then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  await query;
  assert.equal(executed, false);
});
