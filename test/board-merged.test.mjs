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
