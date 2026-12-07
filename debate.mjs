import { createHash, randomBytes } from 'node:crypto';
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
  const maxRounds = options.maxRounds === undefined ? 2 : Number(options.maxRounds);
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 10) throw new Error('maxRounds must be an integer between 1 and 10');
  const now = Date.now();
  const state = {
    id: `deb-${randomBytes(5).toString('hex')}`, topic, mode, participants,
    requireEvidence: options.requireEvidence === undefined ? true : Boolean(options.requireEvidence),
    maxRounds, round: 0, status: 'round0', createdAt: now, updatedAt: now, submissions: {},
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
    const previous = state.submissions[actor];
    if (previous && JSON.stringify(previous.claims) === JSON.stringify(claims)) {
      return { id: state.id, status: state.status, submitted: Object.keys(state.submissions),
        pending: state.participants.filter(p => !Object.hasOwn(state.submissions, p)) };
    }
    if (state.status === 'ready_for_human') throw new Error(`Debate ${id} is already closed`);
    const previousGroups = groupedClaims(state);
    const now = Date.now();
    state.submissions[actor] = { actor, submittedAt: now, claims };
    const candidateGroups = groupedClaims(state);
    const positions = group => (group?.positions ?? []).filter(position => position.actor === actor).map(position => JSON.stringify(position)).sort();
    let reopened = false;
    for (const group of previousGroups) {
      const before = positions(group);
      const after = positions(candidateGroups.find(candidate => candidate.id === group.id));
      const changed = JSON.stringify(before) !== JSON.stringify(after);
      if (group.responses.length && before.length && changed) {
        let matched = 0;
        for (const position of after) if (position === before[matched]) matched++;
        if (matched !== before.length) throw new Error('Cannot replace a position after it has responses');
      }
      if (group.status !== 'open' && group.topicKey && after.length && changed) {
        reopened = true;
        const reply = state.replies[group.id];
        const exhausted = state.participants.every(participant => reply.responses.filter(response => response.actor === participant).length >= (state.maxRounds ?? 2));
        reply.status = exhausted ? 'tradeoff' : 'open';
        if (exhausted) reply.circuitBroken = true;
        else delete reply.circuitBroken;
        delete reply.resolvedBy;
      }
    }
    if (state.participants.every(p => Object.hasOwn(state.submissions, p))) {
      state.status = 'ready';
      state.round = Math.max(state.round ?? 0, 1);
    }
    const groups = reopened ? groupedClaims(state) : candidateGroups;
    const activeIds = new Set(groups.map(group => group.id));
    for (const [key, disputeId] of Object.entries(state.disputeIds)) if (!activeIds.has(disputeId)) delete state.disputeIds[key];
    if (state.status === 'ready' && groups.length && groups.every(group => group.status !== 'open')) state.status = 'ready_for_human';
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
  const groups = [], records = [];
  const keyed = new Map(), counts = new Map();
  const ids = state.disputeIds ??= {};
  let next = Math.max(state.nextDisputeId ?? 1, Object.values(ids).reduce((max, id) => /^D\d+$/.test(id) ? Math.max(max, Number(id.slice(1)) + 1) : max, 1));
  for (const actor of state.participants) {
    for (const item of state.submissions[actor]?.claims ?? []) {
      const key = item.topicKey ? null : `position:${createHash('sha256').update(JSON.stringify([actor, item.claim, item.evidence, item.assumptions])).digest('hex')}`;
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
      records.push({ actor, item, key });
    }
  }
  const existing = new Map();
  for (const [key, id] of Object.entries(ids)) {
    const match = /^(position:[0-9a-f]{64}):(\d+)$/.exec(key);
    if (!match || !counts.has(match[1])) continue;
    if (!existing.has(match[1])) existing.set(match[1], []);
    existing.get(match[1]).push({ key, id, slot: Number(match[2]) });
  }
  for (const [key, entries] of existing) {
    entries.sort((a, b) => a.slot - b.slot);
    const count = counts.get(key);
    const protectedEntries = entries.filter(entry => state.replies?.[entry.id]?.responses?.length);
    const wanted = new Set([...protectedEntries, ...entries.filter(entry => !state.replies?.[entry.id]?.responses?.length)].slice(0, count).map(entry => entry.id));
    const selected = entries.filter(entry => wanted.has(entry.id));
    for (const entry of entries) delete ids[entry.key];
    selected.forEach((entry, index) => { ids[`${key}:${index}`] = entry.id; });
  }
  const occurrences = new Map();
  for (const { actor, item, key } of records) {
    let group = item.topicKey && keyed.get(item.topicKey);
    if (!group) {
      const slot = key ? occurrences.get(key) ?? 0 : 0;
      if (key) occurrences.set(key, slot + 1);
      const identity = key ? `${key}:${slot}` : `topic:${JSON.stringify(item.topicKey)}`;
      const id = ids[identity] ?? (ids[identity] = `D${next++}`);
      const reply = state.replies?.[id];
      group = { id, ...(item.topicKey ? { topicKey: item.topicKey } : {}), title: item.claim.slice(0, 120), positions: [],
        status: reply?.status ?? 'open', roundsUsed: reply?.roundsUsed ?? 0, responses: reply?.responses ?? [],
        ...(reply?.resolvedBy ? { resolvedBy: reply.resolvedBy } : {}), ...(reply?.circuitBroken ? { circuitBroken: true } : {}) };
      groups.push(group);
      if (item.topicKey) keyed.set(item.topicKey, group);
    }
    group.positions.push({ actor, claim: item.claim, evidence: item.evidence, ...(item.assumptions ? { assumptions: item.assumptions } : {}) });
  }
  state.nextDisputeId = next;
  return groups;
}

export function respondDispute(id, options = {}, env = process.env) {
  return withDebateLock(id, env, () => {
    const state = readDebate(id, env);
    const actor = identifier(options.actor, 'actor', true);
    if (!state.participants.includes(actor)) throw new Error('actor is not a participant');
    if (state.status === 'ready_for_human') throw new Error(`Debate ${id} is already closed`);
    if (state.mode === 'blind' && state.status === 'round0') throw new Error('Blind lock active: waiting for all submissions');
    const disputeId = identifier(options.disputeId, 'disputeId', true);
    const groups = groupedClaims(state);
    const group = groups.find(item => item.id === disputeId) ?? (/^D\d+$/.test(disputeId) ? undefined : groups.find(item => item.topicKey === disputeId));
    if (!group) throw new Error('Unknown dispute');
    if (group.status !== 'open') throw new Error(`Dispute ${group.id} is already ${group.status}`);
    const fields = { stance: options.stance, evidence: options.evidence, summary: options.summary };
    for (const [field, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(`${field} must be a string`);
      if (typeof value === 'string' && value.length > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
    }
    if (Buffer.byteLength(JSON.stringify(fields)) > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
    const stance = text(fields.stance, 'stance', true, 16).toUpperCase();
    if (!['ACCEPT', 'REFUTE', 'TRADEOFF'].includes(stance)) throw new Error('stance must be ACCEPT, REFUTE, or TRADEOFF');
    const evidence = text(fields.evidence, 'evidence', false, 2000);
    if (state.requireEvidence && stance !== 'TRADEOFF' && !markdownText(evidence).trim()) throw new Error(`${stance} requires evidence`);
    const summary = text(fields.summary, 'summary', stance === 'TRADEOFF', 2000);
    if (stance === 'TRADEOFF' && !markdownText(summary).trim()) throw new Error('summary must contain visible text');
    const maxRounds = state.maxRounds ?? 2;
    const responseRound = group.responses.filter(response => response.actor === actor).length + 1;
    const replies = state.replies ??= {};
    const reply = replies[group.id] ??= { status: 'open', roundsUsed: 0, responses: [] };
    const finish = () => {
      if (state.status !== 'round0' && groups.every(item => item.id === group.id ? reply.status !== 'open' : item.status !== 'open')) state.status = 'ready_for_human';
      state.updatedAt = Date.now();
      writeAtomicJson(debateFile(id, env), state);
    };
    if (responseRound > maxRounds) {
      reply.status = 'tradeoff';
      reply.circuitBroken = true;
      finish();
      throw new Error(`maxRounds (${maxRounds}) exceeded; dispute ${group.id} moved to TRADEOFF`);
    }
    reply.responses.push({ actor, round: responseRound, stance, ...(evidence ? { evidence } : {}), ...(summary ? { summary } : {}), at: Date.now() });
    reply.roundsUsed = Math.max(reply.roundsUsed, responseRound);
    state.round = Math.max(state.round ?? 0, responseRound);
    if (stance === 'ACCEPT' || stance === 'TRADEOFF') {
      reply.status = stance === 'ACCEPT' ? 'accepted' : 'tradeoff';
      reply.resolvedBy = actor;
    } else if (state.participants.every(participant => reply.responses.filter(response => response.actor === participant).length >= maxRounds)) {
      reply.status = 'tradeoff';
      reply.circuitBroken = true;
    }
    finish();
    return { id: state.id, status: state.status, round: state.round,
      dispute: { id: group.id, status: reply.status, roundsUsed: reply.roundsUsed, ...(reply.circuitBroken ? { circuitBroken: true } : {}) },
      openDisputes: groups.filter(item => item.id === group.id ? reply.status === 'open' : item.status === 'open').length };
  });
}

export function getDebateStatus(id, options = {}, env = process.env) {
  const state = readDebate(id, env);
  const locked = state.mode === 'blind' && state.status === 'round0';
  const viewer = typeof options.viewer === 'string' ? options.viewer.trim() : '';
  return {
    id: state.id, topic: state.topic, mode: state.mode, status: state.status, blindLocked: locked,
    round: state.round ?? (state.status === 'round0' ? 0 : 1), maxRounds: state.maxRounds ?? 2,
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
  const groups = locked ? [] : groupedClaims(state);
  const open = groups.filter(group => group.status === 'open');
  const accepted = groups.filter(group => group.status === 'accepted');
  const tradeoffs = groups.filter(group => group.status === 'tradeoff');
  const round = state.round ?? (state.status === 'round0' ? 0 : 1);
  const maxRounds = state.maxRounds ?? 2;
  const lines = [
    `# Debate Brief: ${markdownText(state.topic)}`,
    `ID: \`${state.id}\` | Mode: \`${state.mode}\` | Status: \`${state.status}\` | Rounds: ${round}/${maxRounds}`,
    `Participants: ${state.participants.map(markdownText).join(', ')}`, '',
  ];
  if (locked) {
    const pending = state.participants.filter(p => !Object.hasOwn(state.submissions, p));
    lines.push(`Blind lock active — waiting for Round 0 submissions from: ${pending.map(markdownText).join(', ')}`);
  } else {
    for (const [heading, items] of [['Converged', accepted], ['Needs Human Decision / Tradeoffs', tradeoffs], ['Open Disputes', open]]) {
      lines.push(`## ${heading} (${items.length})`);
      if (!items.length) lines.push('- (none)');
      for (const group of items) {
        lines.push(`- **${markdownText(group.title)}** (${group.id}${group.topicKey ? `, ${markdownText(group.topicKey)}` : ''}; ${group.status})`);
        for (const position of group.positions) {
          lines.push(`  - ${markdownText(position.actor)}: ${markdownText(position.claim)}${position.evidence ? ` [evidence: ${markdownText(position.evidence)}]` : ''}`);
        }
        for (const response of group.responses) {
          lines.push(`  - ${markdownText(response.actor)} (R${response.round} ${response.stance}): ${markdownText(response.summary || response.evidence || '')}${response.summary && response.evidence ? ` [evidence: ${markdownText(response.evidence)}]` : ''}`);
        }
      }
      lines.push('');
    }
  }
  return { id: state.id, topic: state.topic, status: state.status, round, maxRounds,
    counts: locked ? { accepted: null, tradeoffs: null, open: null } : { accepted: accepted.length, tradeoffs: tradeoffs.length, open: open.length },
    open, accepted, tradeoffs, markdown: lines.join('\n') };
}
