import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const requireModule = createRequire(import.meta.url);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function stateDirs(env) {
  const home = env.HOME ? resolve(env.HOME) : homedir();
  const xdg = env.XDG_STATE_HOME?.trim();
  const root = join(xdg && isAbsolute(xdg) ? resolve(xdg) : join(home, '.local', 'state'), 'agent-session');
  return [root, join(root, 'debates')];
}

function checkAcl(path) {
  if (process.platform !== 'darwin') return;
  if (/[\r\n]/.test(path)) throw new Error('Debate state directory is unavailable');
  let output;
  try { output = execFileSync('/bin/ls', ['-ldne', '--', path], { encoding: 'utf8', env: { LC_ALL: 'C' } }); }
  catch { throw new Error('Cannot verify debate state ACL'); }
  const lines = output.trimEnd().split('\n');
  if (lines[0].length < 11 || (lines[0][10] === '+' && lines.length === 1) ||
      lines.slice(1).some(line => !/^\s*\d+:\s.*\sdeny\s+[a-z_,]+$/i.test(line))) {
    throw new Error('Debate state ACL is not private');
  }
}

function privateDirectory(path, privateDirs, create) {
  const chain = [];
  for (let part = path;; part = dirname(part)) {
    chain.push(part);
    if (dirname(part) === part) break;
  }
  for (const part of chain.reverse()) {
    let info, created = false;
    try { info = lstatSync(part); } catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error;
      try { mkdirSync(part, { mode: 0o700 }); created = true; }
      catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
      info = lstatSync(part);
    }
    if (!info.isDirectory() || info.isSymbolicLink() || ![0, process.getuid()].includes(info.uid) ||
        ((info.mode & 0o022) && !(info.mode & 0o1000))) throw new Error('Debate state directory is unavailable');
    checkAcl(part);
    if (privateDirs.includes(part) && info.uid !== process.getuid()) throw new Error('Debate state directory is unavailable');
    if (created || (create && privateDirs.includes(part))) {
      chmodSync(part, 0o700);
      const after = lstatSync(part);
      if (!after.isDirectory() || after.uid !== info.uid || after.dev !== info.dev || after.ino !== info.ino ||
          (after.mode & 0o7777) !== 0o700) throw new Error('Debate state directory is unavailable');
      info = after;
    }
    if (privateDirs.includes(part) && (info.mode & 0o7777) !== 0o700) throw new Error('Debate state directory is unavailable');
  }
}

function debateFile(id, env, create = false) {
  if (!id || !SAFE_ID.test(id)) throw new Error('Invalid debate ID');
  const dirs = stateDirs(env);
  try { privateDirectory(dirs[1], dirs, create); }
  catch (error) {
    if (!create && error.code === 'ENOENT') throw new Error(`Unknown debate: ${id}`);
    throw error;
  }
  return join(dirs[1], `${id}.json`);
}

function createPrivateFile(path) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) throw new Error('Invalid private debate file');
    checkAcl(path);
    return fd;
  } catch (error) {
    try { closeSync(fd); } finally { try { unlinkSync(path); } catch {} }
    throw error;
  }
}

function writeAtomicJson(path, data) {
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd = createPrivateFile(temporary);
  try {
    writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    const written = fd;
    fd = undefined;
    closeSync(written);
    renameSync(temporary, path);
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd); } catch {}
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

function readDebate(id, env) {
  const path = debateFile(id, env);
  let info;
  try { info = lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Unknown debate: ${id}`);
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) {
    throw new Error(`Invalid debate state file: ${id}`);
  }
  checkAcl(path);
  const state = JSON.parse(readFileSync(path, 'utf8'));
  Object.setPrototypeOf(state.submissions, null);
  return state;
}

function withDebateLock(id, env, action) {
  const statePath = debateFile(id, env);
  try { lstatSync(statePath); } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Unknown debate: ${id}`);
    throw error;
  }
  const path = `${statePath}.lock`;
  let before;
  try { before = lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Invalid debate lock: ${id}`);
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() || before.nlink !== 1 || (before.mode & 0o7777) !== 0o600) {
    throw new Error(`Invalid debate lock: ${id}`);
  }
  checkAcl(path);
  const { DatabaseSync } = requireModule('node:sqlite');
  const lock = new DatabaseSync(path);
  try {
    const after = lstatSync(path);
    if (before.dev !== after.dev || before.ino !== after.ino) throw new Error(`Invalid debate lock: ${id}`);
    // SQLite 事务跨进程串行化读写，进程异常退出时由系统释放锁。
    lock.exec('PRAGMA busy_timeout = 10000');
    lock.exec('BEGIN IMMEDIATE');
    return action();
  } finally {
    lock.close();
  }
}

function text(value, field, required = false, max = 8000) {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} is required`);
    return '';
  }
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const result = value.trim();
  if (required && !result) throw new Error(`${field} must not be empty`);
  return result.slice(0, max);
}

function identifier(value, field, required = false) {
  const result = text(value, field, required);
  if (result.length > 64) throw new Error(`${field} must be at most 64 characters`);
  return result;
}

export function openDebate(options = {}, env = process.env) {
  const topic = text(options.topic, 'topic', true, 500);
  const mode = options.mode === undefined ? 'blind' : String(options.mode).trim();
  if (!['blind', 'open'].includes(mode)) throw new Error('mode must be "blind" or "open"');
  if (!Array.isArray(options.participants)) throw new Error('participants must be an array of 2 to 6 actor names');
  const participants = [...new Set(Array.from(options.participants, p => identifier(p, 'participant', true)))];
  if (participants.length < 2 || participants.length > 6) throw new Error('participants must contain 2 to 6 unique actor names');
  const now = Date.now();
  const state = {
    id: `deb-${randomBytes(5).toString('hex')}`, topic, mode, participants,
    requireEvidence: options.requireEvidence === undefined ? true : Boolean(options.requireEvidence),
    status: 'round0', createdAt: now, updatedAt: now, submissions: {},
  };
  const path = debateFile(state.id, env, true);
  const lockPath = `${path}.lock`;
  let lockFd;
  try { lockFd = createPrivateFile(lockPath); } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Invalid debate lock: ${state.id}`);
    throw error;
  }
  try {
    closeSync(lockFd);
    writeAtomicJson(path, state);
  } catch (error) {
    try { unlinkSync(lockPath); } catch {}
    throw error;
  }
  return state;
}

export function submitClaims(id, options = {}, env = process.env) {
  return withDebateLock(id, env, () => {
    const state = readDebate(id, env);
    const actor = identifier(options.actor, 'actor', true);
    if (!state.participants.includes(actor)) throw new Error(`actor "${actor}" is not a participant`);
    if (state.mode === 'blind' && state.status !== 'round0') throw new Error(`Debate ${id} already finished blind submission`);
    if (!Array.isArray(options.claims) || options.claims.length === 0 || options.claims.length > 30) {
      throw new Error('claims must be a non-empty array (max 30)');
    }
    let lowerBound = 0, nodes = 0;
    const encoded = JSON.stringify(options.claims, function (key, value) {
      if (++nodes > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
      if (typeof value === 'string') lowerBound += value.length;
      if (key && !Array.isArray(this) && value !== undefined && typeof value !== 'function' && typeof value !== 'symbol') lowerBound += key.length;
      if (lowerBound > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
      return value;
    });
    if (Buffer.byteLength(encoded) > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
    const claims = Array.from(options.claims, (raw, index) => {
      if (!raw || typeof raw !== 'object') throw new Error(`claims[${index}] must be an object`);
      const claim = text(raw.claim, `claims[${index}].claim`, true, 2000);
      const evidence = text(raw.evidence, `claims[${index}].evidence`, state.requireEvidence, 2000);
      const assumptions = text(raw.assumptions, `claims[${index}].assumptions`, false, 1000);
      const topicKey = identifier(raw.topicKey ?? raw.id, `claims[${index}].id`);
      return { claim, evidence, ...(assumptions ? { assumptions } : {}), ...(topicKey ? { topicKey } : {}) };
    });
    const now = Date.now();
    state.submissions[actor] = { actor, submittedAt: now, claims };
    if (state.participants.every(p => Object.hasOwn(state.submissions, p))) state.status = 'ready';
    state.updatedAt = now;
    writeAtomicJson(debateFile(id, env), state);
    return {
      id: state.id, status: state.status,
      submitted: Object.keys(state.submissions),
      pending: state.participants.filter(p => !Object.hasOwn(state.submissions, p)),
    };
  });
}

function groupedClaims(state) {
  const groups = [];
  const keyed = new Map();
  for (const actor of state.participants) {
    for (const item of state.submissions[actor]?.claims ?? []) {
      let group = item.topicKey && keyed.get(item.topicKey);
      if (!group) {
        group = { ...(item.topicKey ? { topicKey: item.topicKey } : {}), title: item.claim.slice(0, 120), positions: [] };
        groups.push(group);
        if (item.topicKey) keyed.set(item.topicKey, group);
      }
      group.positions.push({ actor, claim: item.claim, evidence: item.evidence, ...(item.assumptions ? { assumptions: item.assumptions } : {}) });
    }
  }
  return groups;
}

export function getDebateStatus(id, options = {}, env = process.env) {
  const state = readDebate(id, env);
  const locked = state.mode === 'blind' && state.status === 'round0';
  const viewer = typeof options.viewer === 'string' ? options.viewer.trim() : '';
  return {
    id: state.id, topic: state.topic, mode: state.mode, status: state.status, blindLocked: locked,
    participants: state.participants, submitted: Object.keys(state.submissions),
    pending: state.participants.filter(p => !Object.hasOwn(state.submissions, p)),
    ...(locked ? (viewer && Object.hasOwn(state.submissions, viewer) ? { ownSubmission: state.submissions[viewer] } : {}) : { disputes: groupedClaims(state) }),
  };
}

function markdownText(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[&<>\\`*_{}\[\]()#+.!|~\-]/g, char => `&#${char.codePointAt(0)};`);
}

export function renderDebateBrief(id, env = process.env) {
  const state = readDebate(id, env);
  const locked = state.mode === 'blind' && state.status === 'round0';
  const open = locked ? [] : groupedClaims(state);
  const lines = [
    `# Debate Brief: ${markdownText(state.topic)}`,
    `ID: \`${state.id}\` | Mode: \`${state.mode}\` | Status: \`${state.status}\``,
    `Participants: ${state.participants.map(markdownText).join(', ')}`, '',
  ];
  if (locked) {
    const pending = state.participants.filter(p => !Object.hasOwn(state.submissions, p));
    lines.push(`Blind lock active — waiting for Round 0 submissions from: ${pending.map(markdownText).join(', ')}`);
  } else {
    lines.push(`## Collected positions (${open.length})`);
    if (!open.length) lines.push('- (none)');
    for (const group of open) {
      lines.push(`- **${markdownText(group.title)}**${group.topicKey ? ` (${markdownText(group.topicKey)})` : ''}`);
      for (const position of group.positions) {
        lines.push(`  - ${markdownText(position.actor)}: ${markdownText(position.claim)}${position.evidence ? ` [evidence: ${markdownText(position.evidence)}]` : ''}`);
      }
    }
  }
  return { id: state.id, topic: state.topic, status: state.status, open, markdown: lines.join('\n') };
}
