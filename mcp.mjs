import { spawn } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { cliInvocation, getVersion } from './portable-runtime.mjs';
import { buildWorkerPrompt, loadPerchConfig } from './perch-config.mjs';

const MAX_REQUEST = 1024 * 1024;
const MAX_HEADER = 8192;
const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_QUEUED = 32 * 1024 * 1024;
const MAX_FRAMES = 32;
const MAX_QUERIES = 8;
const MAX_BATCH = 128;
const providers = new Set(['omp', 'codex', 'claude', 'agy']);
const idSchema = { type: 'string', minLength: 1 };
const timeoutSchema = { type: 'integer', minimum: 0, maximum: 86400, default: 30 };
const tools = [
  { name: 'perch_roles', description: 'List configured roles. write=false is advisory, not an enforced security boundary.', inputSchema: { type: 'object', additionalProperties: false, properties: { cwd: { type: 'string' } } } },
  { name: 'perch_list', description: 'List active local agent sessions. Partial discovery is reported as an incomplete result.', inputSchema: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', enum: [...providers] } } } },
  { name: 'perch_history', description: 'Read conversation history from a session.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500 }, all: { type: 'boolean' } }, required: ['id'] } },
  { name: 'perch_start', description: 'Start a managed session owned by this MCP connection. An optional prompt injects the role prompt around the original user text, plus any configured worker prefix, and sends it after creation. Without prompt, no text is sent. Providers run with full access; use a trusted working directory. Close explicitly when finished.', inputSchema: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', enum: [...providers] }, role: { type: 'string' }, cwd: { type: 'string' }, model: { type: 'string' }, executable: { type: 'string' }, prompt: { type: 'string' } } } },
  { name: 'perch_send', description: 'Send to an owned session. accepted=null means delivery is unknown: inspect history and never automatically resend.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: idSchema, text: { type: 'string', minLength: 1 }, steer: { type: 'boolean' } }, required: ['id', 'text'] } },
  { name: 'perch_wait', description: 'Wait for an owned session. Timeout does not cancel provider work; needs_input requires human action.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: idSchema, timeout: timeoutSchema }, required: ['id'] } },
  { name: 'perch_wait_all', description: 'Wait concurrently for up to eight owned sessions. One failure does not stop the others. Each success, failure, or interruption is returned. Cancelling does not close sessions that are still running.', inputSchema: { type: 'object', additionalProperties: false, properties: { ids: { type: 'array', items: idSchema, minItems: 1, maxItems: MAX_QUERIES, uniqueItems: true }, timeout: timeoutSchema }, required: ['ids'] } },
  { name: 'perch_close', description: 'Close an owned session, interrupting any remaining work. The ID cannot be rebound in this MCP connection.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: idSchema }, required: ['id'] } },
  { name: 'perch_debate', description: 'Run a local perch debate operation. submit and respond send their JSON spec on stdin, not in process arguments. Actor and viewer names are self-reported, not authenticated identities.', inputSchema: { type: 'object', additionalProperties: false, required: ['op'], properties: { op: { type: 'string', enum: ['open', 'submit', 'respond', 'status', 'brief'] }, id: { type: 'string', minLength: 1, maxLength: 64 }, topic: { type: 'string', minLength: 1, maxLength: 500 }, mode: { type: 'string', enum: ['blind', 'open'] }, participants: { type: 'string', minLength: 1, description: 'Comma-separated actor names, matching perch debate open --participants.' }, maxRounds: { type: 'integer', minimum: 1, maximum: 10 }, noEvidence: { type: 'boolean' }, actor: { type: 'string', minLength: 1, maxLength: 64 }, dispute: { type: 'string', minLength: 1, maxLength: 64 }, viewer: { type: 'string', minLength: 1, maxLength: 64 }, stdin: { description: 'JSON claims array for submit, or a response object with only stance, evidence, and summary for respond.', anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', minItems: 1, maxItems: 30, items: { type: 'object' } }, { type: 'object', additionalProperties: false, properties: { stance: { type: 'string' }, evidence: { type: 'string' }, summary: { type: 'string' } } }] } } } },
];

export function runPerchCli(args, { timeoutMs, env, signal, cwd, input, invocation = cliInvocation() }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Query cancelled'), { name: 'AbortError' }));
    if (input !== undefined && typeof input !== 'string') return reject(new Error('input must be a string'));
    const [command, ...prefix] = invocation;
    const isolated = process.platform !== 'win32';
    // 1. 组长等待查询结束，避免 CLI 先退出后组号被复用；2. 非交互 shell 会把后台 stdin 接到 /dev/null，只有传入 input 时才用 fd 5 交回。
    const handoff = input === undefined ? '"$@" 3>&- 4<&- & query=$!; exec 1>&- 2>&- 4<&-' : 'exec 5<&0; "$@" 0<&5 3>&- 4<&- 5<&- & query=$!; exec 1>&- 2>&- 4<&- 5<&-';
    const guardian = `trap ":" TERM; (trap "" TERM; IFS= read -r _ <&4 || kill -KILL "-$$") 1>&- 2>&- 3>&- & monitor=$!; ${handoff}; wait "$query"; status=$?; if [ "$status" -eq 143 ]; then wait "$query" 2>/dev/null || :; fi; printf "%s\\n" "$status" >&3; while :; do wait "$monitor"; status=$?; [ "$status" -ge 128 ] || break; done; kill -KILL "-$$"`;
    const stdin = input === undefined ? 'ignore' : 'pipe';
    const child = spawn(isolated ? '/bin/sh' : command, isolated ? ['-c', guardian, 'perch-query', command, ...prefix, ...args] : [...prefix, ...args], {
      stdio: isolated ? [stdin, 'pipe', 'pipe', 'pipe', 'pipe'] : [stdin, 'pipe', 'pipe'], env, cwd, detached: isolated,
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
    // 只有显式 input 才打开管道；默认仍 ignore，不改动进程组、EPIPE 和查询回收。
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input, 'utf8');
    }
  });
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const waitCodes = { completed: 0, timeout: 2, needs_input: 3, failed: 1, interrupted: 1 };
// 校验会话 ID 与有限等待时间，拒绝参数注入和无限后台等待。
function validId(id) {
  if (typeof id !== 'string' || !id.trim() || id.startsWith('-') || /[\x00-\x1f\x7f]/.test(id)) throw new Error('id must be a valid session ID');
}
function waitSeconds(value = 30) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 86400) throw new Error('timeout must be between 0 and 86400 seconds');
  return value;
}
// 错误标记保留结构化发送回执和每项等待状态，不丢弃失败条目。
function toolFailed(name, data) {
  if (name === 'perch_wait_all' && Array.isArray(data)) return data.some(row => toolFailed('perch_wait', row));
  return data?.incomplete === true || (isObject(data) && Object.hasOwn(data, 'accepted') && data.accepted !== true) ||
    (name === 'perch_wait' && ['failed', 'interrupted', 'needs_input'].includes(data?.status));
}

const debateOps = new Set(['open', 'submit', 'respond', 'status', 'brief']);
const debateIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const debateAllowed = {
  open: ['topic', 'mode', 'participants', 'maxRounds', 'noEvidence'],
  submit: ['id', 'actor', 'stdin'],
  respond: ['id', 'actor', 'dispute', 'stdin'],
  status: ['id', 'viewer'],
  brief: ['id'],
};

// 拒绝空值、NUL、控制字符和会被当成选项的前导短横线。
function debateText(value, field, required = false, max = 500) {
  if (value === undefined) {
    if (required) throw new Error(`${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string' || value.includes('\0')) throw new Error(`${field} must be a string without NUL`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || trimmed.startsWith('-') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`${field} must be a visible value of at most ${max} characters`);
  }
  return trimmed;
}

// 沿用主线的逗号分隔名单：去掉每段空白，并限制为 2 到 6 个不重复的名字。
function debateParticipants(value) {
  const names = debateText(value, 'participants', true, 500).split(',').map(name => name.trim());
  if (names.some(name => !name) || new Set(names).size !== names.length || names.length < 2 || names.length > 6) {
    throw new Error('participants must contain 2 to 6 unique actor names');
  }
  for (const name of names) debateText(name, 'participant', true, 64);
  return names.join(',');
}

// 1. 缺省和空白直接拒绝；2. 字符串原样保留并保证以换行结束；3. 只接受该操作对应的 JSON 形状。
function debatePayload(op, value) {
  if (value === undefined || value === null || value === '') throw new Error('stdin is required');
  let parsed, wire;
  if (typeof value === 'string') {
    if (value.includes('\0') || !value.trim()) throw new Error('stdin must be JSON without NUL');
    if (Buffer.byteLength(value) > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
    try { parsed = JSON.parse(value); }
    catch { throw new Error(op === 'respond' ? 'Invalid debate response JSON' : 'Invalid debate claims JSON'); }
    wire = value.endsWith('\n') ? value : `${value}\n`;
  } else {
    parsed = value;
    wire = `${JSON.stringify(value)}\n`;
  }
  if (Buffer.byteLength(wire) > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
  if (op === 'submit') {
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 30) throw new Error('claims must be a non-empty array (max 30)');
  } else if (!isObject(parsed) || Object.keys(parsed).some(key => !['stance', 'evidence', 'summary'].includes(key))) {
    throw new Error('Debate response must contain only stance, evidence and summary');
  }
  return wire;
}

// 1. 只接受主线子命令和该子命令的键；2. 组装与 CLI 相同的参数；3. 规格只放进 input。
function debateCommand(args) {
  const op = args.op;
  if (typeof op !== 'string' || !debateOps.has(op)) throw new Error('op must be open, submit, respond, status, or brief');
  if (args.stdin !== undefined && op !== 'submit' && op !== 'respond') throw new Error(`${op} does not accept stdin`);
  const allowed = new Set(['op', ...debateAllowed[op]]);
  for (const key of Object.keys(args)) if (!allowed.has(key)) throw new Error(`Unsupported argument for ${op}: ${key}`);
  if (op === 'open') {
    const topic = debateText(args.topic, 'topic', true, 500);
    const participants = debateParticipants(args.participants);
    if (args.mode !== undefined && args.mode !== 'blind' && args.mode !== 'open') throw new Error('mode must be "blind" or "open"');
    if (args.maxRounds !== undefined && (!Number.isSafeInteger(args.maxRounds) || args.maxRounds < 1 || args.maxRounds > 10)) throw new Error('maxRounds must be an integer between 1 and 10');
    if (args.noEvidence !== undefined && typeof args.noEvidence !== 'boolean') throw new Error('noEvidence must be a boolean');
    const cliArgs = ['debate', 'open', '--json', `--topic=${topic}`, `--participants=${participants}`];
    if (args.mode !== undefined) cliArgs.push(`--mode=${args.mode}`);
    if (args.maxRounds !== undefined) cliArgs.push(`--max-rounds=${args.maxRounds}`);
    if (args.noEvidence === true) cliArgs.push('--no-evidence');
    return { cliArgs };
  }
  const id = debateText(args.id, 'id', true, 64);
  if (!debateIdPattern.test(id)) throw new Error('id must be a debate ID');
  const cliArgs = ['debate', op, id, '--json'];
  if (op === 'status') {
    if (args.viewer !== undefined) cliArgs.push(`--viewer=${debateText(args.viewer, 'viewer', true, 64)}`);
    return { cliArgs };
  }
  if (op === 'brief') return { cliArgs };
  cliArgs.push(`--actor=${debateText(args.actor, 'actor', true, 64)}`);
  if (op === 'respond') cliArgs.push(`--dispute=${debateText(args.dispute, 'dispute', true, 64)}`);
  cliArgs.push('--stdin');
  return { cliArgs, input: debatePayload(op, args.stdin) };
}

export function createMcpRuntime({ env = process.env, cwd = process.cwd(), runCli = runPerchCli } = {}) {
  const runtimeCwd = cwd;
  const active = new Map();
  const owned = new Map();
  let starting = 0;
  let queryCount = 0, shuttingDown = false;
  // 关闭连接只中止尚未结束的查询，不关闭仍在运行的托管会话。
  const shutdown = () => { shuttingDown = true; for (const controller of active.values()) controller.abort(); };

  // 不删除已关闭的身份，避免同 ID 新会话被旧持有者重新绑定。
  function held(id) {
    validId(id);
    const session = owned.get(id);
    if (!session || session.closed) throw new Error('Session is not owned by this MCP connection or is closed');
    return session.identity;
  }

  // 1. 按启动目录加载角色配置并组装提示词；2. 用既有 send 参数投递；3. 取消、超限或传输不确定时只返回回执，不关闭已启动会话。
  async function deliverStartPrompt(identity, args, signal) {
    const cwd = typeof args.cwd !== 'string' ? runtimeCwd : isAbsolute(args.cwd) ? args.cwd : resolve(runtimeCwd, args.cwd);
    const config = loadPerchConfig({ cwd, env });
    const roleCfg = typeof args.role === 'string' ? config.roles[args.role] : undefined;
    const text = buildWorkerPrompt(args.prompt, config, roleCfg, undefined);
    if (!text.trim() || text.includes('\0') || Buffer.byteLength(text) > 65536) return false;
    if (shuttingDown || signal?.aborted) return null;
    let result;
    try {
      result = await runCli(['--perch-internal-managed', JSON.stringify(identity), 'send', identity.id, '--json', '--', text], { timeoutMs: 45000, env, signal, cwd: runtimeCwd });
    } catch { return null; }
    let payload;
    try { payload = JSON.parse(result.stdout); } catch {}
    if (!result.signal && isObject(payload) && [true, false, null].includes(payload.accepted) && (payload.accepted === true ? result.code === 0 : result.code === 1)) return payload.accepted;
    return null;
  }

  // 1. 只用启动回执中的代际；2. 通过 CLI 私有入口传递；3. 保留投递不确定性。
  async function managedTool(name, args, signal) {
    let cliArgs, identity, timeoutMs = 45000;
    if (name === 'perch_start') {
      if (args.provider !== undefined && !providers.has(args.provider)) throw new Error('Unsupported provider');
      if (!args.provider && !args.role) throw new Error('provider or role is required');
      for (const key of ['role', 'cwd', 'model', 'executable']) {
        if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim() || args[key].includes('\0'))) throw new Error(`${key} must be a non-empty string`);
      }
      if (args.prompt !== undefined && (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.includes('\0') || Buffer.byteLength(args.prompt) > 65536)) throw new Error('prompt must be non-empty and at most 64 KiB without NUL');
      if (owned.size + starting >= 128) throw new Error('Managed session ownership limit reached');
      identity = null;
      cliArgs = ['start', ...(args.provider ? [args.provider] : []), '--json'];
      for (const key of ['role', 'cwd', 'model', 'executable']) if (args[key] !== undefined) cliArgs.push(`--${key}=${args[key]}`);
    } else {
      identity = held(args.id);
      cliArgs = [name.slice(6), args.id, '--json'];
      if (name === 'perch_send') {
        if (typeof args.text !== 'string' || !args.text.trim() || args.text.includes('\0') || Buffer.byteLength(args.text) > 65536) throw new Error('text must be non-empty and at most 64 KiB without NUL');
        if (args.steer !== undefined && typeof args.steer !== 'boolean') throw new Error('steer must be a boolean');
        cliArgs.push(...(args.steer ? ['--steer'] : []), '--', args.text);
      } else if (name === 'perch_wait') {
        const seconds = waitSeconds(args.timeout);
        cliArgs.push('--timeout', String(seconds));
        timeoutMs = seconds * 1000 + 15000;
      } else if (name === 'perch_history') {
        cliArgs.push(...(args.all ? ['--all'] : args.limit !== undefined ? ['--limit', String(args.limit)] : []));
      }
    }
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    queryCount++;
    if (name === 'perch_start') starting++;
    try {
      let result;
      try { result = await runCli(['--perch-internal-managed', JSON.stringify(identity), ...cliArgs], { timeoutMs, env, signal, cwd: runtimeCwd }); }
      catch (error) { if (name === 'perch_send' && !signal?.aborted) return { accepted: null }; throw error; }
      let data;
      try { data = JSON.parse(result.stdout); } catch {}
      if (name === 'perch_send') {
        if (!result.signal && isObject(data) && [true, false, null].includes(data.accepted) &&
            (data.accepted === true ? result.code === 0 : result.code === 1)) return data;
        return { accepted: null };
      }
      if (name === 'perch_wait' && !result.signal && isObject(data) && data.id === args.id && Object.hasOwn(waitCodes, data.status) && waitCodes[data.status] === result.code) return data;
      if (result.code !== 0 || result.signal) throw new Error(result.stderr.trim() || `perch ${cliArgs[0]} failed`);
      if (name === 'perch_start') {
        if (!isObject(data) || !providers.has(data.provider) || !isObject(data._identity) || data._identity.id !== data.id || typeof data._identity.generation !== 'string' || !data._identity.generation) throw new Error('Invalid managed startup identity');
        validId(data.id);
        if (owned.has(data.id)) {
          if (owned.get(data.id).identity.generation === data._identity.generation) throw new Error('Managed ID is already owned; refusing repeated startup receipt');
          // 只关闭刚返回的代际，绝不使用旧持有者或按 ID 无条件关闭。
          const cleanup = await runCli(['--perch-internal-managed', JSON.stringify(data._identity), 'close', data.id, '--json'], { timeoutMs: 15000, env, cwd: runtimeCwd });
          throw new Error(`Managed ID is already owned; replacement ${cleanup.code === 0 ? 'closed' : 'cleanup failed'}`);
        }
        owned.set(data.id, { identity: data._identity, closed: false });
        const { _identity, ...publicResult } = data;
        if (args.prompt === undefined) return publicResult;
        return { ...publicResult, accepted: await deliverStartPrompt(_identity, args, signal) };
      }
      if (name === 'perch_close') {
        if (data?.id !== args.id || data.closed !== true) throw new Error('Invalid managed close response');
        owned.get(args.id).closed = true;
      } else if (name === 'perch_history' ? !Array.isArray(data) : true) throw new Error('Invalid managed response');
      return data;
    } finally { queryCount--; if (name === 'perch_start') starting--; }
  }

  // 1. 先确认每个 ID 都属于本连接；2. 并行等到各项自己结束；3. 失败或取消只记录该 ID，不关闭仍在运行的会话。
  async function waitAll(args, signal) {
    const seconds = waitSeconds(args.timeout);
    if (!Array.isArray(args.ids) || !args.ids.length || args.ids.length > MAX_QUERIES || new Set(args.ids).size !== args.ids.length) throw new Error('ids must contain 1 to 8 unique owned session IDs');
    args.ids.forEach(held);
    return Promise.all(args.ids.map(async id => {
      try { return await managedTool('perch_wait', { id, timeout: seconds }, signal); }
      catch (error) {
        const aborted = signal?.aborted || shuttingDown || error?.name === 'AbortError';
        return { id, status: aborted ? 'interrupted' : 'failed', error: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  // 1. 校验完成后再占用并发槽；2. 与只读查询共用取消和上限；3. 只返回对象 JSON。
  async function runDebate(args, signal) {
    const { cliArgs, input } = debateCommand(args);
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    queryCount++;
    try {
      const result = await runCli(cliArgs, { timeoutMs: 15000, env, signal, cwd: runtimeCwd, ...(input === undefined ? {} : { input }) });
      if (signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
      if (result.code !== 0 || result.signal) throw new Error(result.stderr.trim() || result.stdout.trim() || 'perch debate failed');
      let data;
      try { data = JSON.parse(result.stdout); } catch { throw new Error('Invalid Perch response'); }
      if (!isObject(data)) throw new Error('Invalid Perch response');
      return data;
    } finally { queryCount--; }
  }

  async function callTool(name, args = {}, signal) {
    if (!isObject(args)) throw new Error('Tool arguments must be an object');
    const tool = tools.find(entry => entry.name === name);
    if (!tool) throw new Error(`Unknown MCP tool: ${name}`);
    if (Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) throw new Error('Unsupported tool argument');
    if (name === 'perch_wait_all') return waitAll(args, signal);
    if (name === 'perch_debate') return runDebate(args, signal);
    if (['perch_start', 'perch_send', 'perch_wait', 'perch_close'].includes(name)) return managedTool(name, args, signal);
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
      if (owned.has(args.id)) return managedTool(name, args, signal);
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

  // 通过原有有界查询通道读取渲染结果，共享并发、取消及进程回收约束。
  async function readSystem(signal) {
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    queryCount++;
    try {
      const result = await runCli(['--perch-internal-system'], { timeoutMs: 15000, env, signal, cwd: runtimeCwd });
      if (signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
      if (result.code !== 0 || result.signal) throw new Error(result.stderr.trim() || 'Perch system query failed');
      const data = JSON.parse(result.stdout);
      if (!isObject(data) || typeof data.prompt !== 'string') throw new Error('Invalid Perch system response');
      return data.prompt;
    } finally { queryCount--; }
  }

  async function tracked(id, fn) {
    if (active.has(id)) return rpcError(id, -32600, 'Request ID is already active');
    if (shuttingDown) return rpcError(id, -32000, 'MCP connection is closing');
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const response = await fn(controller.signal);
      const keep = isObject(response) && response.keepCancelled === true;
      if (isObject(response)) delete response.keepCancelled;
      if (controller.signal.aborted && !keep) return null;
      return response;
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
      if (msg.method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [{ uri: 'perch://roles', name: 'Perch Roles', description: 'Configured Perch worker roles', mimeType: 'application/json' }, { uri: 'perch://system', name: 'Perch System', description: 'Rendered Perch system instructions for the working directory', mimeType: 'text/markdown' }] } };
      if (msg.method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      if (msg.method === 'resources/read') {
        if (msg.params?.uri === 'perch://system') return tracked(id, async signal => ({ jsonrpc: '2.0', id, result: { contents: [{ uri: 'perch://system', mimeType: 'text/markdown', text: await readSystem(signal) }] } }));
        if (msg.params?.uri !== 'perch://roles') return rpcError(id, -32002, `Unknown resource: ${msg.params?.uri}`);
        return tracked(id, async signal => ({ jsonrpc: '2.0', id, result: { contents: [{ uri: 'perch://roles', mimeType: 'application/json', text: JSON.stringify(await callTool('perch_roles', {}, signal), null, 2) }] } }));
      }
      if (msg.method === 'tools/call') {
        if (!tools.some(entry => entry.name === msg.params?.name) || (Object.hasOwn(msg.params ?? {}, 'arguments') && !isObject(msg.params.arguments))) return rpcError(id, -32602, 'Unknown tool or invalid arguments');
        return tracked(id, async signal => {
          try {
            const data = await callTool(msg.params.name, msg.params.arguments ?? {}, signal);
            const keepCancelled = signal.aborted && (msg.params.name === 'perch_wait_all' || (msg.params.name === 'perch_start' && isObject(data) && typeof data.id === 'string'));
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: toolFailed(msg.params.name, data) }, ...(keepCancelled ? { keepCancelled: true } : {}) };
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
