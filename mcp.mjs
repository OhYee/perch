import { spawn } from 'node:child_process';
import { cliInvocation, getVersion } from './portable-runtime.mjs';

const MAX_REQUEST = 1024 * 1024;
const MAX_HEADER = 8192;
const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_QUEUED = 32 * 1024 * 1024;
const MAX_FRAMES = 32;
const MAX_QUERIES = 8;
const MAX_BATCH = 128;
const providers = new Set(['omp', 'codex', 'claude', 'agy']);
const tools = [
  { name: 'perch_roles', description: 'List configured roles. write=false is advisory, not an enforced security boundary.', inputSchema: { type: 'object', additionalProperties: false, properties: { cwd: { type: 'string' } } } },
  { name: 'perch_list', description: 'List active local agent sessions. Partial discovery is reported as an incomplete result.', inputSchema: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', enum: [...providers] } } } },
  { name: 'perch_history', description: 'Read conversation history from a session.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500 }, all: { type: 'boolean' } }, required: ['id'] } },
];

export function runPerchCli(args, { timeoutMs, env, signal, cwd, invocation = cliInvocation() }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Query cancelled'), { name: 'AbortError' }));
    const [command, ...prefix] = invocation;
    const isolated = process.platform !== 'win32';
    // 组长等待查询及其输出结束，防止 CLI 先退出后组号被复用。
    const guardian = 'trap ":" TERM; (trap "" TERM; IFS= read -r _ <&4 || kill -KILL "-$$") 1>&- 2>&- 3>&- & monitor=$!; "$@" 3>&- 4<&- & query=$!; exec 1>&- 2>&- 4<&-; wait "$query"; status=$?; if [ "$status" -eq 143 ]; then wait "$query" 2>/dev/null || :; fi; printf "%s\\n" "$status" >&3; while :; do wait "$monitor"; status=$?; [ "$status" -ge 128 ] || break; done; kill -KILL "-$$"';
    const child = spawn(isolated ? '/bin/sh' : command, isolated ? ['-c', guardian, 'perch-query', command, ...prefix, ...args] : [...prefix, ...args], {
      stdio: isolated ? ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'], env, cwd, detached: isolated,
    });
    let stdout = [], stdoutSize = 0, stderr = [], stderrSize = 0, error, queryCode, statusText = '', stdoutEnded = false, stderrEnded = false, released = false, killTimer;
    const stop = (sig = 'SIGKILL') => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (isolated && child.pid) {
        try { process.kill(-child.pid, sig); return; } catch (err) { if (err.code === 'ESRCH') return; }
      }
      child.kill(sig);
    };
    const terminate = () => {
      stop('SIGTERM');
      if (!killTimer) { killTimer = setTimeout(() => stop(), 1000); killTimer.unref?.(); }
    };
    const complete = () => {
      if (isolated && !released && !killTimer && queryCode !== undefined && stdoutEnded && stderrEnded) {
        released = true;
        stop();
      }
    };
    const abort = () => { error = Object.assign(new Error('Query cancelled'), { name: 'AbortError' }); terminate(); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(() => { error = new Error(`Perch command timed out after ${timeoutMs}ms`); terminate(); }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => {
      stdoutSize += chunk.length;
      if (stdoutSize > MAX_OUTPUT) { error = new Error('Perch output exceeded size limit'); terminate(); }
      else stdout.push(chunk);
    });
    child.stdout.once('end', () => { stdoutEnded = true; complete(); });
    child.stderr.on('data', chunk => {
      const remaining = 256 * 1024 - stderrSize;
      if (remaining > 0) { stderr.push(chunk.subarray(0, remaining)); stderrSize += Math.min(remaining, chunk.length); }
    });
    child.stderr.once('end', () => { stderrEnded = true; complete(); });
    if (isolated) {
      child.stdio[3].on('data', chunk => {
        statusText += chunk.toString('ascii');
        if (/^\d{1,3}\n$/.test(statusText)) { queryCode = Number(statusText.trim()); complete(); }
        else if (statusText.length > 4) { error = new Error('Invalid query process status'); stop(); }
      });
      child.stdio[4].on('error', () => {});
    }
    const cleanup = () => { clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', abort); };
    child.once('error', err => { cleanup(); reject(error ?? err); });
    child.once('close', (code, childSignal) => {
      cleanup();
      if (error) reject(error);
      else if (isolated && queryCode === undefined) reject(new Error('Query process status unavailable'));
      else resolve({ code: isolated ? queryCode : code, signal: isolated && released ? null : childSignal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export function createMcpRuntime({ env = process.env, cwd = process.cwd(), runCli = runPerchCli } = {}) {
  const runtimeCwd = cwd;
  const active = new Map();
  let queryCount = 0, shuttingDown = false;
  const shutdown = () => { shuttingDown = true; for (const controller of active.values()) controller.abort(); };

  async function callTool(name, args = {}, signal) {
    if (!isObject(args)) throw new Error('Tool arguments must be an object');
    const tool = tools.find(entry => entry.name === name);
    if (!tool) throw new Error(`Unknown MCP tool: ${name}`);
    if (Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) throw new Error('Unsupported tool argument');
    let cliArgs, timeoutMs;
    if (name === 'perch_roles') {
      if (args.cwd !== undefined && (typeof args.cwd !== 'string' || !args.cwd || args.cwd.includes('\0'))) throw new Error('cwd must be a non-empty path');
      cliArgs = ['roles', `--cwd=${args.cwd ?? '.'}`, '--json'];
      timeoutMs = 15000;
    } else if (name === 'perch_list') {
      if (args.provider !== undefined && !providers.has(args.provider)) throw new Error('Unsupported provider');
      cliArgs = ['list', '--json', ...(args.provider ? ['--provider', args.provider] : [])];
      timeoutMs = 15000;
    } else {
      if (typeof args.id !== 'string' || !args.id.trim() || args.id.startsWith('-') || /[\x00-\x1f\x7f]/.test(args.id)) throw new Error('id must be a valid session ID');
      if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 500)) throw new Error('limit must be between 1 and 500');
      if (args.all !== undefined && typeof args.all !== 'boolean') throw new Error('all must be a boolean');
      if (args.all && args.limit !== undefined) throw new Error('all and limit cannot be combined');
      cliArgs = ['history', args.id, '--json', ...(args.all ? ['--all'] : args.limit !== undefined ? ['--limit', String(args.limit)] : [])];
      timeoutMs = 30000;
    }
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    queryCount++;
    try {
      const result = await runCli(cliArgs, { timeoutMs, env, signal, cwd: runtimeCwd });
      if (signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
      if (name === 'perch_list' && result.code === 1 && !result.signal) {
        let sessions;
        try { sessions = JSON.parse(result.stdout); } catch {}
        if (Array.isArray(sessions)) return { incomplete: true, sessions, error: 'Session discovery incomplete; one or more providers failed.' };
      }
      if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `perch ${cliArgs[0]} failed`);
      const data = JSON.parse(result.stdout);
      if (name === 'perch_roles' ? !isObject(data) || !Array.isArray(data.roles) : !Array.isArray(data)) throw new Error('Invalid Perch response');
      return data;
    } finally { queryCount--; }
  }

  async function tracked(id, fn) {
    if (active.has(id)) return rpcError(id, -32600, 'Request ID is already active');
    if (shuttingDown) return rpcError(id, -32000, 'MCP connection is closing');
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const response = await fn(controller.signal);
      return controller.signal.aborted ? null : response;
    } catch (error) {
      return controller.signal.aborted ? null : rpcError(id, -32000, error instanceof Error ? error.message : String(error));
    } finally { if (active.get(id) === controller) active.delete(id); }
  }

  async function handleOne(msg) {
    const id = isObject(msg) && Object.hasOwn(msg, 'id') ? msg.id : null;
    if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (id !== null && typeof id !== 'string' && !Number.isSafeInteger(id))) return rpcError(null, -32600, 'Invalid Request');
    const notification = !Object.hasOwn(msg, 'id');
    if (msg.params !== undefined && !isObject(msg.params)) return notification ? null : rpcError(id, -32602, 'Invalid params');
    if (notification) {
      if (msg.method === 'notifications/cancelled') active.get(msg.params?.requestId)?.abort();
      return null;
    }
    try {
      if (msg.method === 'initialize') {
        const requested = msg.params?.protocolVersion;
        const version = ['2024-11-05', '2025-03-26', '2025-06-18'].includes(requested) ? requested : '2025-06-18';
        return { jsonrpc: '2.0', id, result: { protocolVersion: version, capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } }, serverInfo: { name: 'perch', version: await getVersion() } } };
      }
      if (msg.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (msg.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
      if (msg.method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [{ uri: 'perch://roles', name: 'Perch Roles', description: 'Configured Perch worker roles', mimeType: 'application/json' }] } };
      if (msg.method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      if (msg.method === 'resources/read') {
        if (msg.params?.uri !== 'perch://roles') return rpcError(id, -32002, `Unknown resource: ${msg.params?.uri}`);
        return tracked(id, async signal => ({ jsonrpc: '2.0', id, result: { contents: [{ uri: 'perch://roles', mimeType: 'application/json', text: JSON.stringify(await callTool('perch_roles', {}, signal), null, 2) }] } }));
      }
      if (msg.method === 'tools/call') {
        if (!tools.some(entry => entry.name === msg.params?.name) || (Object.hasOwn(msg.params ?? {}, 'arguments') && !isObject(msg.params.arguments))) return rpcError(id, -32602, 'Unknown tool or invalid arguments');
        return tracked(id, async signal => {
          try {
            const data = await callTool(msg.params.name, msg.params.arguments ?? {}, signal);
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: data?.incomplete === true } };
          } catch (error) {
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
          }
        });
      }
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
    } catch (error) { return rpcError(id, -32000, error instanceof Error ? error.message : String(error)); }
  }
  async function handleMessage(msg) {
    if (!Array.isArray(msg)) return handleOne(msg);
    if (!msg.length) return rpcError(null, -32600, 'Invalid Request');
    if (msg.length > MAX_BATCH) return rpcError(null, -32600, `Batch item limit is ${MAX_BATCH}`);
    const responses = (await Promise.all(msg.map(handleOne))).filter(response => response !== null);
    return responses.length ? responses : null;
  }
  return { callTool, handleMessage, shutdown };
}

export async function runMcpStdio({ input = process.stdin, output = process.stdout, env = process.env, cwd = process.cwd(), runCli } = {}) {
  const runtime = createMcpRuntime({ env, cwd, ...(runCli ? { runCli } : {}) });
  let buffer = Buffer.alloc(0), stopped = false, ended = false, blocked = false, draining = false, reading = false, queuedBytes = 0, stallTimer;
  const pending = new Set(), queue = [];
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const close = () => { if (stopped) return; stopped = true; clearTimeout(stallTimer); runtime.shutdown(); input.destroy(); output.destroy(); output.unref?.(); finish(); };
  const frame = (body, header) => header ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : `${body}\n`;
  const replacement = response => Array.isArray(response)
    ? response.map(item => rpcError(item.id, -32000, 'Response exceeds output buffer limit'))
    : rpcError(response.id, -32000, 'Response exceeds output buffer limit');
  const finish = () => { if ((ended || stopped) && !pending.size && (!queue.length || stopped) && (!buffer.length || stopped) && (!blocked || stopped)) resolveDone(); };
  const pump = () => {
    if (!blocked && !stopped) {
      drain();
      finishEnd();
      if (!ended) readInput();
    }
    while (!blocked && queue.length && !stopped) {
      const item = queue[0];
      const chunk = item.wire.subarray(item.offset, item.offset + 1024);
      item.offset += chunk.length;
      queuedBytes -= chunk.length;
      if (item.offset === item.wire.length) queue.shift();
      blocked = true;
      stallTimer = setTimeout(close, 5000);
      stallTimer.unref?.();
      output.write(chunk, error => {
        clearTimeout(stallTimer);
        if (error) { close(); return; }
        blocked = false;
        pump();
      });
    }
    finish();
  };
  const write = (response, header) => {
    if (stopped) return;
    let wire = frame(JSON.stringify(response), header), bytes = Buffer.byteLength(wire);
    if (bytes + queuedBytes > MAX_QUEUED - MAX_REQUEST) {
      wire = frame(JSON.stringify(replacement(response)), header);
      bytes = Buffer.byteLength(wire);
    }
    if (bytes + queuedBytes > MAX_QUEUED) { close(); return; }
    queue.push({ wire: Buffer.from(wire), offset: 0 });
    queuedBytes += bytes;
    pump();
  };
  const dispatch = (body, header) => {
    let msg;
    try { msg = JSON.parse(body); } catch { write(rpcError(null, -32700, 'Parse error'), header); return; }
    const task = runtime.handleMessage(msg).then(response => { if (response) write(response, header); }).finally(() => { pending.delete(task); pump(); });
    pending.add(task);
  };
  const fail = header => {
    ended = true;
    buffer = Buffer.alloc(0);
    runtime.shutdown();
    input.destroy();
    write(rpcError(null, -32700, 'MCP message exceeds size limit or has invalid framing'), header);
  };
  const drain = () => {
    if (draining) return;
    draining = true;
    try {
    while (buffer.length && !stopped && !blocked && pending.size < MAX_FRAMES) {
      let start = 0;
      while (start < buffer.length && [13, 32, 9].includes(buffer[start])) start++;
      if (start > MAX_REQUEST) { fail(false); return; }
      if (start === buffer.length) return;
      if (buffer[start] === 10) { if (start + 1 > MAX_REQUEST) { fail(false); return; } buffer = buffer.subarray(start + 1); continue; }
      const prefix = buffer.subarray(start, start + 15).toString('ascii').toLowerCase();
      if ('content-length:'.startsWith(prefix) && prefix.length < 15) return;
      if (prefix === 'content-length:') {
        const end = buffer.indexOf('\r\n\r\n', start);
        if (end < 0) { if (buffer.length > MAX_HEADER + 3) fail(true); return; }
        if (end > MAX_HEADER) { fail(true); return; }
        const headers = buffer.subarray(start, end).toString('ascii').split('\r\n');
        const lengths = headers.filter(line => /^content-length\s*:/i.test(line));
        const match = lengths.length === 1 ? /^content-length:\s*(\d+)\s*$/i.exec(lengths[0]) : null;
        const len = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(len) || len > MAX_REQUEST) { fail(true); return; }
        const total = end + 4 + len;
        if (buffer.length < total) return;
        const body = buffer.subarray(end + 4, total).toString('utf8');
        buffer = buffer.subarray(total);
        dispatch(body, true);
      } else {
        const end = buffer.indexOf('\n');
        if (end < 0) { if (buffer.length > MAX_REQUEST) fail(false); return; }
        if (end + 1 > MAX_REQUEST) { fail(false); return; }
        const body = buffer.subarray(0, end).toString('utf8').trim();
        buffer = buffer.subarray(end + 1);
        if (body) dispatch(body, false);
      }
    }
    } finally { draining = false; }
  };
  const finishEnd = () => {
    if (!ended || stopped || blocked || draining || pending.size >= MAX_FRAMES || !buffer.length) return;
    const tail = buffer.toString('utf8').trim();
    buffer = Buffer.alloc(0);
    if (/^content-length:/i.test(tail)) write(rpcError(null, -32700, 'Incomplete MCP frame'), true);
    else if (tail) dispatch(tail, false);
  };
  output.once('error', close);
  output.once('close', close);
  const readInput = () => {
    if (reading || stopped || ended) return;
    reading = true;
    try {
      while (!blocked && pending.size < MAX_FRAMES && !stopped && !ended) {
        const available = input.readableLength;
        if (!available) { input.read(0); break; }
        const room = MAX_REQUEST + MAX_HEADER + 4 - buffer.length;
        if (room <= 0) { fail(false); break; }
        const chunk = input.read(Math.min(available, room, 65536));
        if (!chunk) break;
        buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        drain();
      }
      if ((blocked || pending.size >= MAX_FRAMES) && input.readableLength === 0) input.read(0);
    } finally { reading = false; }
    finish();
  };
  input.on('readable', readInput);
  input.once('end', () => {
    ended = true;
    runtime.shutdown();
    drain();
    finishEnd();
    finish();
  });
  input.once('error', close);
  const onTerm = () => { process.exitCode = 143; close(); };
  const onInt = () => { process.exitCode = 130; close(); };
  const ownsStdio = input === process.stdin && output === process.stdout;
  if (ownsStdio) { process.once('SIGTERM', onTerm); process.once('SIGINT', onInt); }
  try { await done; } finally {
    if (ownsStdio) { process.removeListener('SIGTERM', onTerm); process.removeListener('SIGINT', onInt); }
  }
  return { closed: stopped };
}
