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

test('director recovery retains uncertain workers while releasing confirmed workers', async t => {
  const { store } = await board(t);
  const create = title => store.apply(main, { op: 'create', title, criteria: 'done' }).items.find(item => item.title === title).id;
  const uncertain = create('uncertain');
  const closed = create('closed');
  store.beginSpawn('uncertain-token', uncertain, 'execute', 'director-a');
  store.commitSpawn('uncertain-token', 'omp:uncertain');
  store.beginSpawn('closed-token', closed, 'execute', 'director-a');
  store.commitSpawn('closed-token', 'omp:closed');
  store.recoverDirector('director-a', 'director stopped', true, ['omp:uncertain']);
  const snapshot = store.snapshot();
  assert.equal(snapshot.items.find(item => item.id === uncertain).state, 'working');
  assert.equal(snapshot.items.find(item => item.id === closed).state, 'unassigned');
  assert.equal(store.bindingForWorker('omp:uncertain').item, uncertain);
  assert.ok(!store.directors().includes('director-a'));
  store.recoverDirector('director-a', 'later recovery');
  assert.equal(store.snapshot().items.find(item => item.id === uncertain).state, 'working');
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

test('hot-reused worker can bind a new item after its previous item is closed or released, while keeping active and independent-review guards', async t => {
  const { store } = await board(t);
  const first = assign(store, 'first-item', 'omp:reusable-1');
  const second = store.apply(main, { op: 'create', title: 'second-item', criteria: 'second done' }).items.find(i => i.title === 'second-item').id;

  // 仍在执行 first-item 时不能重复分配到 second-item
  assert.throws(
    () => store.apply(main, { op: 'assign', item: second, worker: 'omp:reusable-1', role: 'execute' }),
    /worker ID was already assigned/,
  );

  // 提交 first-item 后，执行者热复用去执行 second-item 应成功
  store.apply({ kind: 'worker', id: 'omp:reusable-1', attempt: 1 }, { op: 'submit', item: first, text: 'done 1' });
  store.apply(main, { op: 'assign', item: second, worker: 'omp:reusable-1', role: 'execute' });
  assert.equal(store.bindingForWorker('omp:reusable-1')?.item, second);

  // 即使已切换到 second-item，也不能回头审查自己执行过的 first-item
  store.apply({ kind: 'worker', id: 'omp:reusable-1', attempt: 1 }, { op: 'submit', item: second, text: 'done 2' });
  assert.throws(
    () => store.apply(main, { op: 'assign', item: first, worker: 'omp:reusable-1', role: 'review' }),
    /cannot review their own item/,
  );

  // 独立审查员审批完成 first-item 后，审查员本人也可热复用到新 item
  store.apply(main, { op: 'assign', item: first, worker: 'agy:reviewer-1', role: 'review' });
  store.apply({ kind: 'worker', id: 'agy:reviewer-1', attempt: 1 }, { op: 'approve', item: first, text: 'ok' });
  store.apply(main, { op: 'assign', item: second, worker: 'agy:reviewer-1', role: 'review' });
  assert.equal(store.bindingForWorker('agy:reviewer-1')?.item, second);
});

test('rebindWorker succeeds when managed worker auto-resumes with the same worker ID after release', async t => {
  const { store } = await board(t);
  const item = assign(store, 'resume-item', 'omp:same-id');
  assert.equal(store.releaseWorker('omp:same-id', 'closed'), true);
  assert.equal(store.rebindWorker('omp:same-id', 'omp:same-id'), item);
  assert.equal(store.snapshot().items.find(i => i.id === item).owner, 'omp:same-id');
  assert.equal(store.bindingForWorker('omp:same-id')?.item, item);
});

test('cancel, release, done and archive release normalized worker IDs and block cross-prefix self-review', async t => {
  const { store } = await board(t);
  const uuid = '33333333-3333-4333-8333-333333333333';
  const prefixed = `omp:${uuid}`;
  const agyOld = `agy:native-100.0123456789abcdef-${uuid}`;
  const agyNew = `agy:native-200.fedcba9876543210-${uuid}`;

  // 1. Cancel frees worker binding so hasWorker is false and both prefixed & bare IDs can be reassigned
  const item1 = assign(store, 'cancel-me', prefixed);
  assert.equal(store.hasWorker(prefixed), true);
  assert.equal(store.hasWorker(uuid), true);
  store.apply(main, { op: 'cancel', item: item1, text: 'superseded' });
  assert.equal(store.hasWorker(prefixed), false);
  assert.equal(store.bindingForWorker(prefixed), undefined);

  // Reassign using bare UUID then cancel & archive -> still free
  const item2 = assign(store, 'after-cancel', uuid);
  store.apply(main, { op: 'assign', item: store.apply(main, { op: 'create', title: 'conflict-check', criteria: 'c' }).items.find(i => i.title === 'conflict-check').id, worker: 'omp:other-worker', role: 'execute' });
  // While bare uuid is active on item2, prefixed omp:uuid cannot be concurrently assigned to another item
  const item3 = store.apply(main, { op: 'create', title: 'item-3', criteria: 'c3' }).items.find(i => i.title === 'item-3').id;
  assert.throws(
    () => store.apply(main, { op: 'assign', item: item3, worker: prefixed, role: 'execute' }),
    /worker ID was already assigned/,
  );

  // Submit item2 -> cross-prefix self-review must still be blocked
  store.apply({ kind: 'worker', id: prefixed, attempt: 1 }, { op: 'submit', item: item2, text: 'done 2' });
  assert.throws(
    () => store.apply(main, { op: 'assign', item: item2, worker: prefixed, role: 'review' }),
    /cannot review their own item/,
  );
  // Done releases binding
  store.apply(main, { op: 'approve', item: item2, text: 'verified' });
  assert.equal(store.hasWorker(prefixed), false);
  store.apply(main, { op: 'archive', item: item2 });
  assert.equal(store.hasWorker(prefixed), false);

  // 2. Native AGY PID rotation keeps same canonical worker identity for self-review guard and frees cleanly on cancel/done
  const item4 = assign(store, 'agy-item', agyOld);
  store.apply({ kind: 'worker', id: agyOld, attempt: 1 }, { op: 'submit', item: item4, text: 'agy done' });
  assert.throws(
    () => store.apply(main, { op: 'assign', item: item4, worker: agyNew, role: 'review' }),
    /cannot review their own item/,
  );
  store.apply(main, { op: 'approve', item: item4, text: 'ok' });
  // Now agyNew can be assigned to item3 without any stale binding conflict
  store.apply(main, { op: 'assign', item: item3, worker: agyNew, role: 'execute' });
  assert.equal(store.bindingForWorker(agyNew)?.item, item3);

  // 3. rebindWorker succeeds even if destination worker previously held a released/done/cancelled item
  const item5 = assign(store, 'rebind-src', 'omp:src-1');
  store.apply(main, { op: 'release', item: item3, text: 'free agyNew' });
  assert.equal(store.rebindWorker('omp:src-1', agyNew), item5);
  assert.equal(store.bindingForWorker(agyNew)?.item, item5);
});
