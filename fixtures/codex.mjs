#!/usr/bin/env node
import { appendFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

if (process.argv[2] === 'app-server' && process.argv[3] === '--stdio') {
  const threadId = randomUUID();
  let nextTurn = 0;
  const write = message => process.stdout.write(JSON.stringify(message) + '\n');
  const log = value => { if (process.env.CODEX_FIXTURE_LOG) appendFileSync(process.env.CODEX_FIXTURE_LOG, JSON.stringify(value) + '\n'); };
  const notify = (method, params) => write({ method, params });
  const item = (turnId, value) => notify('item/completed', { threadId, turnId, item: value });
  const complete = (turnId, status, error = null) => notify('turn/completed', { threadId, turn: { id: turnId, status, error, items: [], itemsView: 'notLoaded' } });
  createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (!message.method) { log({ reply: message.id }); return; }
    if (!Object.hasOwn(message, 'id')) return;
    log({ method: message.method, params: message.params });
    if (message.method === 'initialize') return write({ id: message.id, result: {} });
    if (message.method === 'thread/start') return write({ id: message.id, result: { thread: { id: threadId, cwd: message.params.cwd, name: null, turns: [] } } });
    if (message.method !== 'turn/start') return write({ id: message.id, error: { code: -32601 } });
    const turnId = `fixture-turn-${++nextTurn}`;
    const text = message.params.input[0].text;
    if (text === 'reject') return write({ id: message.id, error: { code: -32600 } });
    if (text === 'unconfirmed') return write({ id: message.id, result: {} });
    if (text === 'exit-before-receipt') process.exit(0);
    const start = () => {
      notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
      item(turnId, { id: `${turnId}-user`, type: 'userMessage', content: [{ type: 'text', text }] });
    };
    const finish = () => {
      item(turnId, { id: `${turnId}-commentary`, type: 'agentMessage', phase: 'commentary', text: 'not the answer' });
      if (text !== 'partial') item(turnId, { id: `${turnId}-answer`, type: 'agentMessage', phase: text === 'legacy' ? null : 'final_answer', text: `answer ${turnId}` });
      complete(turnId, 'completed');
    };
    if (text === 'invalid-status-reject') {
      write({ id: message.id, result: { turn: { id: turnId, status: null, items: [] } } });
      const timer = setInterval(() => {
        if (!existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.finish`)) return;
        clearInterval(timer);
        write({ id: message.id, error: { code: -32600 } });
      }, 10);
      return;
    }
    if (text === 'invalid-status-null' || text === 'invalid-status-future') {
      write({ id: message.id, result: { turn: { id: turnId, status: text === 'invalid-status-null' ? null : 'futureStatus', items: [] } } });
      const timer = setInterval(() => {
        if (!existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.finish`)) return;
        clearInterval(timer);
        if (text === 'invalid-status-future') complete(turnId, 'failed', { message: 'fixture failure' });
        else complete(turnId, 'completed');
        write({ id: 'fixture-terminal', method: 'currentTime/read', params: {} });
      }, 10);
      return;
    }
    if (text === 'omitted-status') {
      write({ id: message.id, result: { turn: { id: turnId, items: [] } } });
      start();
      finish();
      return;
    }
    if (text === 'completed-missing-id' || text === 'completed-no-result') {
      start();
      finish();
      return write(text === 'completed-no-result' ? { id: message.id } : { id: message.id, result: {} });
    }
    if (text === 'completed-then-reject') {
      start();
      finish();
      return write({ id: message.id, error: { code: -32600 } });
    }
    if (text === 'adjacent-no-result-reject') {
      write({ id: message.id });
      return write({ id: message.id, error: { code: -32600 } });
    }
    if (['no-result-then-reject', 'late-no-result-then-reject', 'missing-id-then-reject', 'late-missing-id-then-reject'].includes(text)) {
      let sent = false;
      const malformed = () => text.includes('missing-id') ? { id: message.id, result: {} } : { id: message.id };
      if (!text.startsWith('late-')) { write(malformed()); sent = true; }
      const timer = setInterval(() => {
        if (!sent && existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.late`)) {
          sent = true;
          write(malformed());
          write({ id: 'fixture-barrier', method: 'currentTime/read', params: {} });
        }
        if (sent && existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.finish`)) {
          clearInterval(timer);
          write({ id: message.id, error: { code: -32600 } });
        }
      }, 10);
      return;
    }
    if (text === 'late-missing-id' || text === 'late-no-result') {
      start();
      let sent = false;
      const timer = setInterval(() => {
        if (!sent && existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.late`)) {
          sent = true;
          write(text === 'late-no-result' ? { id: message.id } : { id: message.id, result: {} });
          write({ id: 'fixture-barrier', method: 'currentTime/read', params: {} });
        }
        if (sent && existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.finish`)) {
          clearInterval(timer);
          finish();
        }
      }, 10);
      return;
    }
    if (text === 'unconfirmed-then-start') {
      write({ id: message.id, result: {} });
      const timer = setInterval(() => {
        if (!existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.late`)) return;
        clearInterval(timer);
        start();
        finish();
      }, 10);
      return;
    }
    if (text === 'late-reject-stale') complete('fixture-turn-1', 'completed');
    if (text === 'early-no-receipt') { start(); finish(); return; }
    if (text === 'late-reject-after-start') {
      start();
      const timer = setInterval(() => {
        if (!existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.late`)) return;
        clearInterval(timer);
        write({ id: message.id, error: { code: -32600 } });
      }, 10);
      return;
    }
    if (text === 'late-reject' || text === 'late-reject-stale' || text === 'late-success' || text === 'late-success-exit') {
      const timer = setInterval(() => {
        if (!existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.late`)) return;
        clearInterval(timer);
        if (text.startsWith('late-reject')) return write({ id: message.id, error: { code: -32600 } });
        write({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
        start();
        if (text === 'late-success-exit') process.exit(0);
        finish();
      }, 10);
      return;
    }
    if (text === 'no-receipt') {
      start();
      const timer = setInterval(() => {
        if (!existsSync(`${process.env.CODEX_FIXTURE_RELEASE}.late`)) return;
        clearInterval(timer);
        finish();
        write({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
      }, 10);
      return;
    }
    if (text === 'slow-reject' || text === 'slow-unconfirmed') {
      const timer = setInterval(() => {
        if (!existsSync(process.env.CODEX_FIXTURE_RELEASE)) return;
        clearInterval(timer);
        if (text === 'slow-reject') write({ id: message.id, error: { code: -32600 } });
        else write({ id: message.id, result: {} });
      }, 10);
      return;
    }
    if (text === 'early-slow-start' || text === 'early-slow-fail') {
      start();
      if (text === 'early-slow-fail') complete(turnId, 'failed', { message: 'fixture failure' });
      else finish();
      const timer = setInterval(() => {
        if (!existsSync(process.env.CODEX_FIXTURE_RELEASE)) return;
        clearInterval(timer);
        write({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
      }, 10);
      return;
    }
    if (text === 'slow-start') {
      const timer = setInterval(() => {
        if (!existsSync(process.env.CODEX_FIXTURE_RELEASE)) return;
        clearInterval(timer);
        write({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
        start();
        finish();
      }, 10);
      return;
    }
    if (text === 'early') {
      start();
      finish();
      return write({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    }
    write({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    start();
    if (text === 'exit-after-receipt') process.exit(0);
    if (text === 'hold') return;
    if (text === 'pending') return write({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'command-1' } });
    if (text === 'fail') return complete(turnId, 'failed', { message: 'fixture failure' });
    if (text === 'interrupt') return complete(turnId, 'interrupted');
    finish();
  });
}
