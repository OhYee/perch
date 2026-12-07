import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { BoardStore } from '../board/store.ts';

const main = { kind: 'main', id: 'main' };

async function board(t) {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-rebind-'));
  const path = join(dir, 'board.sqlite');
  const store = new BoardStore(path);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  return { path, store };
}

function assign(store, title, worker) {
  const item = store.apply(main, { op: 'create', title, criteria: 'done' }).items.find(i => i.title === title).id;
  store.apply(main, { op: 'assign', item, worker, role: 'execute' });
  return item;
}

async function nextMessage(worker) {
  if (worker.threadId === -1) throw new Error('worker exited before replying');
  const result = await Promise.race([
    once(worker, 'message').then(([value]) => ({ value })),
    once(worker, 'exit').then(([code]) => ({ code })),
  ]);
  if ('code' in result) throw new Error(`worker exited before replying: ${result.code}`);
  return result.value;
}

test('board rebind handles missing, active and released assignments', async t => {
  const { store } = await board(t);
  assert.equal(store.rebindWorker('missing', 'new'), undefined);
  const item = assign(store, 'work', 'old');
  assert.equal(store.rebindWorker('old', 'new'), item);
  assert.equal(store.snapshot().items[0].owner, 'new');
  assert.equal(store.bindingForWorker('new').item, item);
  assert.equal(store.rebindWorker('new', 'main'), undefined);
  assert.equal(store.releaseWorker('new', 'closed'), true);
  assert.equal(store.rebindWorker('new', 'after-close'), item);
  assert.equal(store.snapshot().items[0].owner, 'after-close');
});

test('rebinding a previous worker keeps its first attempt for late receipts', async t => {
  const { store } = await board(t);
  const item = assign(store, 'work', 'worker-a');
  assert.equal(store.releaseWorker('worker-a', 'closed'), true);
  store.apply(main, { op: 'assign', item, worker: 'worker-b', role: 'execute' });
  assert.equal(store.rebindWorker('worker-b', 'worker-a'), item);
  store.receipt('worker-a', 'late-attempt-1', 'old work', 1);
  const receipt = store.snapshot().items.find(entry => entry.id === item).history.find(entry => entry.kind === 'receipt');
  assert.equal(receipt.attempt, 1);
  assert.equal(receipt.stale, true);
  assert.deepEqual(store.pendingReceiptNotices(), []);
});

test('concurrent board rebinds cannot claim one worker for two items', async t => {
  const { path, store } = await board(t);
  const first = assign(store, 'first', 'worker-a');
  const second = assign(store, 'second', 'worker-b');
  const gate = new SharedArrayBuffer(4);
  const source = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { BoardStore } = await import(workerData.module);
      const store = new BoardStore(workerData.path);
      parentPort.postMessage('ready');
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      try { parentPort.postMessage({ result: store.rebindWorker(workerData.old, 'shared-worker') }); }
      catch (error) { parentPort.postMessage({ error: String(error) }); }
      finally { store.close(); }
    })().catch(error => parentPort.postMessage({ error: String(error) }));
  `;
  const workers = [];
  try {
    for (const old of ['worker-a', 'worker-b']) {
      workers.push(new Worker(source, { eval: true, workerData: { path, old, gate, module: new URL('../board/store.ts', import.meta.url).href } }));
    }
    const ready = await Promise.all(workers.map(nextMessage));
    for (const message of ready) assert.equal(message, 'ready');
    const results = workers.map(nextMessage);
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    const responses = await Promise.all(results);
    assert.equal(responses.filter(response => response.result === first || response.result === second).length, 1);
    assert.equal(responses.filter(response => response.result === undefined && !response.error).length, 1);
    const items = store.snapshot().items;
    const claimed = items.filter(item => item.owner === 'shared-worker');
    assert.equal(claimed.length, 1);
    assert.equal(store.bindingForWorker('shared-worker').item, claimed[0].id);
  } finally {
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    await Promise.allSettled(workers.map(worker => worker.terminate()));
  }
});
