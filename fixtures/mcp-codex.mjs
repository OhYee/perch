#!/usr/bin/env node
import { createInterface } from 'node:readline';
const threadId = process.env.MCP_FIXTURE_THREAD;
if (process.argv[2] !== 'app-server' || !threadId) process.exit(1);
let turn = 0;
const write = value => process.stdout.write(JSON.stringify(value) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (!Object.hasOwn(msg, 'id')) return;
  if (msg.method === 'initialize') return write({ id: msg.id, result: {} });
  if (msg.method === 'thread/start') return write({ id: msg.id, result: { thread: { id: threadId, cwd: msg.params.cwd, turns: [] } } });
  if (msg.method !== 'turn/start') return write({ id: msg.id, error: { code: -32601 } });
  const text = msg.params.input[0].text;
  if (text === 'reject') return write({ id: msg.id, error: { code: -32600 } });
  if (text === 'unknown') process.exit(0);
  const id = `turn-${++turn}`;
  write({ id: msg.id, result: { turn: { id, status: 'inProgress', items: [] } } });
  write({ method: 'turn/started', params: { threadId, turn: { id, status: 'inProgress', items: [] } } });
  write({ method: 'item/completed', params: { threadId, turnId: id, item: { id: `${id}-user`, type: 'userMessage', content: [{ type: 'text', text }] } } });
  if (text === 'hold') return;
  write({ method: 'item/completed', params: { threadId, turnId: id, item: { id: `${id}-answer`, type: 'agentMessage', phase: 'final_answer', text: `answer: ${text}` } } });
  write({ method: 'turn/completed', params: { threadId, turn: { id, status: text === 'fail' ? 'failed' : 'completed', error: text === 'fail' ? { message: 'synthetic failure' } : null, items: [], itemsView: 'notLoaded' } } });
});
