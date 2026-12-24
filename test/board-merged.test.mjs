import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardStore } from '../board/store.ts';
import { startBoardWeb } from '../board/web.ts';
import { perchWorkerBoardPrompt, recordPerchWorkerReceipt } from '../board/runtime.ts';

test('BoardStore state machine, automatic perch spawn binding, receipts, decisions, and independent review', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, 'main.jsonl');
  const dbPath = join(dir, 'main', 'board.sqlite');
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const snap1 = store.apply(main, { op: 'create', title: 'Fix mount race', description: 'Full details', criteria: 'Unit tests pass' });
  const item = snap1.items[0];
  assert.equal(item.state, 'unassigned');

  const token = '11111111-2222-4333-8444-555555555555';
  store.beginSpawn(token, item.id, 'execute');
  store.commitSpawn(token, 'agy:worker-1');
  const binding = store.bindingForWorker('agy:worker-1');
  assert.deepEqual(binding, { item: item.id, role: 'execute', attempt: 1 });

  store.receipt('agy:worker-1', 'perch:1', 'Fixed race and ran go test', 1);
  const notices = store.pendingReceiptNotices();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].item, item.id);

  // Worker submits; same worker cannot review own work
  store.apply({ kind: 'worker', id: 'agy:worker-1', attempt: 1 }, { op: 'submit', item: item.id, text: 'Tests green' });
  assert.throws(() => {
    store.apply(main, { op: 'assign', item: item.id, worker: 'agy:worker-1', role: 'review' });
  }, /already assigned|cannot review/i);

  // Independent reviewer approves
  store.apply(main, { op: 'assign', item: item.id, worker: 'omp:reviewer-2', role: 'review' });
  const doneSnap = store.apply({ kind: 'worker', id: 'omp:reviewer-2', attempt: 1 }, { op: 'approve', item: item.id, text: 'Verified' });
  assert.equal(doneSnap.items[0].state, 'done');

  // Decisions + perchWorkerBoardPrompt helper on sessionFile path
  store.apply(main, { op: 'decide', title: 'Use stack layout', text: 'Keep left 50% fixed', items: [item.id] });
  assert.equal(store.snapshot().decisions.length, 1);

  // Verify runtime helpers with session-scoped boardPath
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(dir, 'main'), { recursive: true });
  const s2 = new BoardStore(dbPath);
  const s2Item = s2.apply(main, { op: 'create', title: 'Inspect logs', criteria: 'Cite line numbers' }).items[0];
  s2.beginSpawn('22222222-2222-4333-8444-555555555555', s2Item.id, 'execute');
  s2.commitSpawn('22222222-2222-4333-8444-555555555555', 'agy:native-1');
  s2.close();

  const ctxBlock = perchWorkerBoardPrompt(sessionFile, s2Item.id, 'execute');
  assert.ok(ctxBlock && ctxBlock.includes('Inspect logs') && ctxBlock.includes('Cite line numbers'));
  assert.equal(recordPerchWorkerReceipt(sessionFile, 'agy:native-1', 'perch:1', 'Found line 42'), true);
});

test('BoardWeb serves assets with security headers, handles snapshot, confirmation, discuss, and rejects cross-origin', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-web-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const item = store.apply(main, { op: 'create', title: 'Review design', criteria: 'Check lock order' }).items[0];
  const decision = store.apply(main, { op: 'decide', title: 'No polling', text: 'Use async updates', items: [item.id] }).decisions[0];

  const discussed = [];
  const web = await startBoardWeb(
    store,
    (message, target) => { discussed.push({ message, target }); },
    () => ({ id: 'session-123', name: 'Test Session' }),
  );
  t.after(() => web.close());

  const homeRes = await fetch(web.url);
  assert.equal(homeRes.status, 200);
  assert.equal(homeRes.headers.get('x-frame-options'), 'DENY');
  assert.match(await homeRes.text(), /会话看板/);

  const cssRes = await fetch(`${web.url}board.css`);
  assert.equal(cssRes.status, 200);

  const snapRes = await fetch(`${web.url}api/snapshot`);
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json();
  assert.equal(snap.session.id, 'session-123');
  assert.equal(snap.items.length, 1);
  assert.equal(snap.decisions.length, 1);

  // Cross-origin request is rejected with 403
  const forbidden = await fetch(`${web.url}api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
    body: JSON.stringify({ op: 'read', decision: decision.id, revision: decision.revision }),
  });
  assert.equal(forbidden.status, 403);

  // Valid confirmation marks decision read
  const confirmRes = await fetch(`${web.url}api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'read', decision: decision.id, revision: decision.revision }),
  });
  assert.equal(confirmRes.status, 200);
  const updated = await confirmRes.json();
  assert.equal(updated.decisions[0].read, true);

  // Valid discuss request forwards snapshot to callback
  const discussRes = await fetch(`${web.url}api/discuss`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ item }),
  });
  assert.equal(discussRes.status, 200);
  assert.equal(discussed.length, 1);
  assert.match(discussed[0].message, /Review design/);
});

test('perchWorkerBoardPrompt preserves longer criteria, decisions, and progress_handoff entries without premature truncation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-ctx-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, 'main.jsonl');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(dir, 'main'), { recursive: true });
  const store = new BoardStore(join(dir, 'main', 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const longCriteria = `${'C'.repeat(2400)}-CRITERIA-END`;
  const longDecision = `${'D'.repeat(1800)}-DECISION-END`;
  const longHandoff = `${'H'.repeat(1400)}-HANDOFF-END`;
  const item = store.apply(main, { op: 'create', title: 'Long context item', criteria: longCriteria }).items[0];
  store.apply(main, { op: 'assign', item: item.id, worker: 'omp:w-long', role: 'execute' });
  store.apply(main, { op: 'decide', title: 'Long decision', text: longDecision, items: [item.id] });
  store.apply({ kind: 'worker', id: 'omp:w-long', attempt: 1 }, { op: 'progress', item: item.id, text: longHandoff, handoff: true });

  const block = perchWorkerBoardPrompt(sessionFile, item.id, 'execute');
  assert.ok(block?.startsWith('[Session Board Context]\n'));
  const parsed = JSON.parse(block.slice('[Session Board Context]\n'.length));
  assert.equal(parsed.item.criteria, longCriteria, 'criteria up to 4000 chars must not be truncated');
  assert.equal(parsed.decisions?.[0]?.text, longDecision, 'decision text up to 3000 chars must not be truncated');
  assert.ok(parsed.recent?.some(entry => entry.text.includes('HANDOFF-END')), 'progress_handoff entry up to 2400 chars must be preserved in recent');
});

test('main can atomically approve or accept awaiting_review items while preserving self-review and worker guards', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-atomic-approve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const workerId = 'omp:11111111-1111-4111-8111-111111111111';

  // 1. Worker submits -> main directly calls approve on awaiting_review -> atomically done with reviewer=main
  const item1 = store.apply(main, { op: 'create', title: 'Direct approve', criteria: 'c1' }).items[0];
  store.apply(main, { op: 'assign', item: item1.id, worker: workerId, role: 'execute' });
  store.apply({ kind: 'worker', id: workerId, attempt: 1 }, { op: 'submit', item: item1.id, text: 'ready' });
  // Worker still cannot approve awaiting_review without being assigned as reviewer
  assert.throws(
    () => store.apply({ kind: 'worker', id: 'omp:22222222-2222-4222-8222-222222222222', attempt: 1 }, { op: 'approve', item: item1.id, text: 'unauthorized' }),
    /item is not being reviewed/,
  );
  const done1 = store.apply(main, { op: 'approve', item: item1.id, text: 'verified by main' }).items.find(i => i.id === item1.id);
  assert.equal(done1.state, 'done');
  assert.equal(done1.reviewer, 'main');

  // 2. Atomic `accept` op also works for main on awaiting_review
  const item2 = store.apply(main, { op: 'create', title: 'Accept op', criteria: 'c2' }).items.find(i => i.title === 'Accept op');
  store.apply(main, { op: 'assign', item: item2.id, worker: workerId, role: 'execute' });
  store.apply({ kind: 'worker', id: workerId, attempt: 1 }, { op: 'submit', item: item2.id, text: 'ready 2' });
  const done2 = store.apply(main, { op: 'accept', item: item2.id, text: 'accepted by main' }).items.find(i => i.id === item2.id);
  assert.equal(done2.state, 'done');
  assert.equal(done2.reviewer, 'main');

  // 3. Main still cannot self-approve an item that main executed
  const item3 = store.apply(main, { op: 'create', title: 'Self exec', criteria: 'c3' }).items.find(i => i.title === 'Self exec');
  store.apply(main, { op: 'assign', item: item3.id, worker: 'main', role: 'execute' });
  store.apply(main, { op: 'submit', item: item3.id, text: 'main did it' });
  assert.throws(
    () => store.apply(main, { op: 'approve', item: item3.id, text: 'self approve' }),
    /cannot review their own item/,
  );
});

test('archive transitions done and cancelled items to archived without polluting active states', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const itemDone = store.apply(main, { op: 'create', title: 'Done item', criteria: 'c1' }).items[0];
  store.apply(main, { op: 'assign', item: itemDone.id, worker: 'omp:exec-a', role: 'execute' });
  store.apply({ kind: 'worker', id: 'omp:exec-a', attempt: 1 }, { op: 'submit', item: itemDone.id, text: 'ok' });
  store.apply(main, { op: 'approve', item: itemDone.id, text: 'good' });

  const itemCancelled = store.apply(main, { op: 'create', title: 'Cancelled item', criteria: 'c2' }).items.find(i => i.title === 'Cancelled item');
  store.apply(main, { op: 'cancel', item: itemCancelled.id, text: 'obsolete' });

  const itemActive = store.apply(main, { op: 'create', title: 'Active item', criteria: 'c3' }).items.find(i => i.title === 'Active item');
  assert.throws(
    () => store.apply(main, { op: 'archive', item: itemActive.id }),
    /only done or cancelled items can be archived/,
  );

  // Archive done (no text required) and cancelled (with note)
  const snap1 = store.apply(main, { op: 'archive', item: itemDone.id });
  assert.equal(snap1.items.find(i => i.id === itemDone.id)?.state, 'archived');
  const snap2 = store.apply(main, { op: 'archive', item: itemCancelled.id, text: 'sprint cleanup' });
  const archivedCancelled = snap2.items.find(i => i.id === itemCancelled.id);
  assert.equal(archivedCancelled?.state, 'archived');
  assert.ok(archivedCancelled.history.some(h => h.kind === 'archive' && h.text.includes('sprint cleanup')));

  // Archived items cannot be re-archived, edited, updated, or cancelled
  assert.throws(() => store.apply(main, { op: 'archive', item: itemDone.id }), /already archived/);
  assert.throws(() => store.apply(main, { op: 'edit', item: itemDone.id, title: 'x' }), /closed item/);
  assert.throws(() => store.apply(main, { op: 'progress', item: itemDone.id, text: 'x' }), /closed item/);
  assert.throws(() => store.apply(main, { op: 'cancel', item: itemDone.id, text: 'x' }), /already closed/);
});

test('nine unfinished items cannot be archived and remain available for normal work', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-nine-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());
  const main = { kind: 'main', id: 'main' };
  const ids = [];
  for (let i = 0; i < 9; i++) {
    const title = `unfinished-${i}`;
    const item = store.apply(main, { op: 'create', title, criteria: 'complete' }).items.find(row => row.title === title);
    ids.push(item.id);
    assert.throws(() => store.apply(main, { op: 'archive', item: item.id }), /only done or cancelled/);
  }
  for (const id of ids) {
    store.apply(main, { op: 'cancel', item: id, text: 'no longer needed' });
    store.apply(main, { op: 'archive', item: id });
  }
  assert.ok(store.snapshot().items.filter(item => ids.includes(item.id)).every(item => item.state === 'archived'));
});

test('receipt resolves normalized worker identity aliases without crashing and records non-stale notices', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-receipt-alias-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const uuid = '11111111-2222-4333-8444-555555555555';
  const item1 = store.apply(main, { op: 'create', title: 'Bare UUID binding', criteria: 'c1' }).items[0];
  store.apply(main, { op: 'assign', item: item1.id, worker: uuid, role: 'execute' });

  // 以带前缀别名写入 receipt，不应抛出 initial_attempt TypeError，且 stale 为 false、pendingReceiptNotices 命中
  store.receipt(`omp:${uuid}`, 'turn-1', 'done via alias');
  const notices1 = store.pendingReceiptNotices();
  assert.equal(notices1.length, 1);
  assert.equal(notices1[0].item, item1.id);
  const receiptHistory1 = store.snapshot().items.find(i => i.id === item1.id)?.history.find(h => h.kind === 'receipt');
  assert.equal(receiptHistory1?.stale, false);

  // AGY native 不同 generation 别名也能正常落盘 receipt
  const agyUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const item2 = store.apply(main, { op: 'create', title: 'AGY alias binding', criteria: 'c2' }).items.find(i => i.title === 'AGY alias binding');
  store.apply(main, { op: 'assign', item: item2.id, worker: `agy:native-100.0123456789abcdef-${agyUuid}`, role: 'execute' });
  store.receipt(`agy:native-200.fedcba9876543210-${agyUuid}`, 'turn-agy', 'done via agy alias');
  const notices2 = store.pendingReceiptNotices();
  assert.ok(notices2.some(n => n.item === item2.id));
  const receiptHistory2 = store.snapshot().items.find(i => i.id === item2.id)?.history.find(h => h.kind === 'receipt');
  assert.equal(receiptHistory2?.stale, false);
});

test('independent reviewer approve preserves final receipt while allowing immediate hot-reuse', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-review-receipt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const execWorker = 'omp:exec-11111111-1111-4111-8111-111111111111';
  const reviewWorker = 'omp:rev-22222222-2222-4222-8222-222222222222';
  const item1 = store.apply(main, { op: 'create', title: 'Reviewed item', criteria: 'c1' }).items[0];
  store.apply(main, { op: 'assign', item: item1.id, worker: execWorker, role: 'execute' });
  store.apply({ kind: 'worker', id: execWorker, attempt: 1 }, { op: 'submit', item: item1.id, text: 'impl ready' });
  store.apply(main, { op: 'assign', item: item1.id, worker: reviewWorker, role: 'review' });
  store.apply({ kind: 'worker', id: reviewWorker, attempt: 1 }, { op: 'approve', item: item1.id, text: 'LGTM' });

  // approve 后 hasWorker 应为 false（done 绑定非活跃），但紧随其后的回执必须仍可记录并被 pendingReceiptNotices 返回
  assert.equal(store.hasWorker(reviewWorker), false);
  store.receipt(reviewWorker, 'review-final-turn', 'approved and verified');
  const notices = store.pendingReceiptNotices();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].item, item1.id);
  assert.equal(notices[0].worker, reviewWorker);

  // 且同一 reviewer worker 可立即热复用至新 item
  const item2 = store.apply(main, { op: 'create', title: 'Next item', criteria: 'c2' }).items.find(i => i.title === 'Next item');
  const snap2 = store.apply(main, { op: 'assign', item: item2.id, worker: reviewWorker, role: 'execute' });
  assert.equal(snap2.items.find(i => i.id === item2.id)?.owner, reviewWorker);
});

test('commitSpawn normalizes worker ID so director ownership matches normalized binding', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-commit-spawn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const item = store.apply(main, { op: 'create', title: 'Spawn norm', criteria: 'c1' }).items[0];
  store.beginSpawn('tok-norm', item.id, 'execute', 'dir-a');
  const rawWorker = 'OMP:11111111-2222-4333-8444-555555555555';
  store.commitSpawn('tok-norm', rawWorker);
  // 幂等重提交（大小写别名）也应通过
  store.commitSpawn('tok-norm', rawWorker.toLowerCase());
  // director 必须写入规范化绑定行，因此按 director 释放必须成功
  assert.equal(store.releaseWorker(rawWorker.toLowerCase(), 'closed', 'dir-a'), true);
});

test('board state-machine errors preserve original prefixes and include current state with valid transition hints', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-state-hints-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const item = store.apply(main, { op: 'create', title: 'Transition hint item', criteria: 'done' }).items[0];

  // unassigned -> archive / review / submit / approve / release
  assert.throws(
    () => store.apply(main, { op: 'archive', item: item.id }),
    /only done or cancelled items can be archived \(current state: unassigned;.*cancel/i,
  );
  assert.throws(
    () => store.apply(main, { op: 'assign', item: item.id, worker: 'omp:rev-1', role: 'review' }),
    /item is not awaiting review \(current state: unassigned;.*execute.*submit/i,
  );
  assert.throws(
    () => store.beginSpawn('tok-review-early', item.id, 'review', 'dir-1'),
    /item is not awaiting review \(current state: unassigned;.*execute.*submit/i,
  );
  assert.throws(
    () => store.apply(main, { op: 'submit', item: item.id, text: 'x' }),
    /item is not working \(current state: unassigned;.*assign/i,
  );
  assert.throws(
    () => store.apply(main, { op: 'release', item: item.id, text: 'x' }),
    /item has no active assignment to release \(current state: unassigned;.*working or reviewing/i,
  );

  // working -> execute assign / beginSpawn / review / archive / approve
  store.apply(main, { op: 'assign', item: item.id, worker: 'omp:exec-1', role: 'execute' });
  assert.throws(
    () => store.apply(main, { op: 'assign', item: item.id, worker: 'omp:exec-2', role: 'execute' }),
    /item is not unassigned \(current state: working;.*omp:exec-1.*send.*release/i,
  );
  assert.throws(
    () => store.beginSpawn('tok-dup-exec', item.id, 'execute', 'dir-1'),
    /item is not unassigned \(current state: working;.*omp:exec-1/i,
  );
  assert.throws(
    () => store.apply(main, { op: 'assign', item: item.id, worker: 'omp:rev-1', role: 'review' }),
    /item is not awaiting review \(current state: working;.*submit/i,
  );
  assert.throws(
    () => store.apply(main, { op: 'approve', item: item.id, text: 'ok' }),
    /item is not being reviewed \(current state: working;.*submit/i,
  );
  assert.throws(
    () => store.apply(main, { op: 'archive', item: item.id }),
    /only done or cancelled items can be archived \(current state: working;.*submit.*cancel/i,
  );

  // awaiting_review -> execute assign / reject / archive
  store.apply({ kind: 'worker', id: 'omp:exec-1', attempt: 1 }, { op: 'submit', item: item.id, text: 'done' });
  assert.throws(
    () => store.apply(main, { op: 'assign', item: item.id, worker: 'omp:exec-2', role: 'execute' }),
    /item is not unassigned \(current state: awaiting_review;.*review.*approve/i,
  );
  assert.throws(
    () => store.apply(main, { op: 'reject', item: item.id, target: 'same', text: 'fix' }),
    /item is not being reviewed \(current state: awaiting_review;.*assign role="review"/i,
  );
  assert.throws(
    () => store.apply(main, { op: 'archive', item: item.id }),
    /only done or cancelled items can be archived \(current state: awaiting_review;.*approve.*cancel/i,
  );

  // done -> cancel
  store.apply(main, { op: 'approve', item: item.id, text: 'ok' });
  assert.throws(
    () => store.apply(main, { op: 'cancel', item: item.id, text: 'no' }),
    /item is already closed \(current state: done;.*archive/i,
  );
});

test('board web UI displayError falls back to errorLabels prefix when store errors include current state hints', async () => {
  const { readFile } = await import('node:fs/promises');
  const script = await readFile(new URL('../board/assets/board-web.js', import.meta.url), 'utf8');
  const labelsMatch = /const errorLabels = (\{[\s\S]*?\n  \});/.exec(script);
  const fnMatch = /(function displayError\(error, fallback\) \{[\s\S]*?\n  \})/.exec(script);
  assert.ok(labelsMatch && fnMatch, 'expected errorLabels and displayError in board-web.js');
  const displayError = new Function(`const errorLabels = ${labelsMatch[1]};\n${fnMatch[1]}\nreturn displayError;`)();
  assert.equal(
    displayError(new Error('only done or cancelled items can be archived (current state: working; submit and approve/accept, or cancel first)'), '归档失败'),
    '只能归档已完成或已取消的工作项。',
  );
  assert.equal(
    displayError(new Error('item is not unassigned (current state: working; already assigned to omp:exec-1)'), '分配失败'),
    '工作项不处于待分配状态，请刷新看板。',
  );
});

test('board state-machine and role rejections include structured allowed_actions in both message and error property', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-allowed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BoardStore(join(dir, 'board.sqlite'));
  t.after(() => store.close());
  const main = { kind: 'main', id: 'main' };
  const item = store.apply(main, { op: 'create', title: 'Allowed actions test', criteria: 'done' }).items[0];

  const captureError = fn => {
    try { fn(); } catch (err) { return err; }
    assert.fail('expected error');
  };

  // unassigned -> submit rejected with allowed_actions
  const submitUnassigned = captureError(() => store.apply(main, { op: 'submit', item: item.id, text: 'x' }));
  assert.match(submitUnassigned.message, /item is not working.*allowed_actions: \[assign\(role="execute"\), edit, cancel\]/);
  assert.deepEqual(submitUnassigned.allowed_actions, ['assign(role="execute")', 'edit', 'cancel']);
  assert.equal(submitUnassigned.current_state, 'unassigned');

  // working -> review rejected, worker calling manager op rejected
  store.apply(main, { op: 'assign', item: item.id, worker: 'omp:exec-1', role: 'execute' });
  const approveWorking = captureError(() => store.apply(main, { op: 'approve', item: item.id, text: 'ok' }));
  assert.match(approveWorking.message, /item is not being reviewed.*allowed_actions: \[progress, complete, release, edit, cancel\]/);
  assert.deepEqual(approveWorking.allowed_actions, ['progress', 'complete', 'release', 'edit', 'cancel']);

  const workerCreate = captureError(() => store.apply({ kind: 'worker', id: 'omp:exec-1', attempt: 1 }, { op: 'create', title: 'nope', criteria: 'c' }));
  assert.match(workerCreate.message, /only main or user may perform this operation.*allowed_actions:/);
  assert.ok(Array.isArray(workerCreate.allowed_actions) && workerCreate.allowed_actions.includes('submit'));

  const wrongWorkerSubmit = captureError(() => store.apply({ kind: 'worker', id: 'omp:other', attempt: 1 }, { op: 'submit', item: item.id, text: 'x' }));
  assert.match(wrongWorkerSubmit.message, /worker is not currently assigned.*allowed_actions: \[snapshot\]/);
  assert.deepEqual(wrongWorkerSubmit.allowed_actions, ['snapshot']);

  // awaiting_review -> self-review rejected with manager allowed_actions (not worker ['snapshot'])
  store.apply({ kind: 'worker', id: 'omp:exec-1', attempt: 1 }, { op: 'submit', item: item.id, text: 'ready' });
  const selfReview = captureError(() => store.apply(main, { op: 'assign', item: item.id, worker: 'omp:exec-1', role: 'review' }));
  assert.match(selfReview.message, /an executor cannot review their own item.*allowed_actions:/);
  assert.deepEqual(selfReview.allowed_actions, ['assign(role="review", worker="<other-worker>")', 'reopen', 'complete', 'cancel']);
});
