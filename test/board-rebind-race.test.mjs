import test from 'node:test';
import assert from 'node:assert/strict';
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
  const workers = ['worker-a', 'worker-b'].map(old => new Worker(source, { eval: true, workerData: { path, old, gate, module: new URL('../board/store.ts', import.meta.url).href } }));
  const ready = workers.map(worker => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); }));
  await Promise.all(ready);
  const results = workers.map(worker => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); }));
  Atomics.store(new Int32Array(gate), 0, 1);
  Atomics.notify(new Int32Array(gate), 0);
  const responses = await Promise.all(results);
  await Promise.all(workers.map(worker => worker.terminate()));
  assert.equal(responses.filter(response => response.result === first || response.result === second).length, 1);
  assert.equal(responses.filter(response => response.result === undefined && !response.error).length, 1);
  const items = store.snapshot().items;
  const claimed = items.filter(item => item.owner === 'shared-worker');
  assert.equal(claimed.length, 1);
  assert.equal(store.bindingForWorker('shared-worker').item, claimed[0].id);
});
