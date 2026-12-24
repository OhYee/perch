import { SqliteDatabase as Database } from './sqlite.ts';

export type Actor = { kind: 'main' | 'user' | 'worker'; id: string; attempt?: number };
export type Role = 'execute' | 'review';
export type ItemState = 'unassigned' | 'working' | 'awaiting_review' | 'reviewing' | 'done' | 'cancelled' | 'archived';
export type Command = {
  op: string;
  item?: string;
  parentId?: string | null;
  decision?: string;
  title?: string;
  description?: string;
  criteria?: string;
  text?: string;
  worker?: string;
  role?: Role;
  target?: 'same' | 'pool';
  revision?: number;
  source?: string;
  items?: string[];
  priority?: number;
  handoff?: boolean;
};
export type HistoryEntry = {
  actor: string;
  text: string;
  at: string;
  kind: string;
  attempt?: number;
  stale?: boolean;
};
export type Item = {
  id: string;
  parentId: string | null;
  title: string;
  description: string;
  criteria: string;
  state: ItemState;
  owner: string | null;
  reviewer: string | null;
  attempt: number;
  priority: number;
  source: string | null;
  history: HistoryEntry[];
};
export type Decision = {
  id: string;
  title: string;
  text: string;
  items: string[];
  revision: number;
  read: boolean;
  supersededBy: string | null;
  history: HistoryEntry[];
};
export type Snapshot = { items: Item[]; decisions: Decision[] };
export type WorkerBinding = { item: string; role: Role; attempt: number };
export type WorkerDecision = Pick<Decision, 'id' | 'revision' | 'title' | 'text'>;
export type SpawnStatus = { state: 'pending' | 'committed' | 'failed'; worker?: string; error?: string };
export type ReceiptNotice = { worker: string; key: string; item: string; attempt: number };
export type DiscussionTarget = {
  itemIds: string[];
  decisionId?: string;
  revision?: number;
  snapshot: unknown;
};


type SpawnRow = { token: string; item: string; role: Role; state: SpawnStatus['state']; worker: string | null; error: string | null; director: string | null };

type ItemRow = Omit<Item, 'history'>;
type DecisionRow = Omit<Decision, 'items' | 'read' | 'history'> & { items_json: string; read: number };
type HistoryRow = {
  target: string;
  target_id: string;
  actor: string;
  text: string;
  at: string;
  kind: string;
  attempt: number | null;
  stale: number | null;
};

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a nonempty string`);
  return value;
}

const ITEM_TITLE_LIMIT = 80;

export function shortItemTitle(title: string): string {
  const points = Array.from(title);
  return points.length > ITEM_TITLE_LIMIT ? `${points.slice(0, ITEM_TITLE_LIMIT - 1).join('')}…` : title;
}

function itemTitle(value: unknown): string {
  const title = required(value, 'title');
  if (Array.from(title).length > ITEM_TITLE_LIMIT) throw new Error(`item title must be at most ${ITEM_TITLE_LIMIT} Unicode code points`);
  return title;
}

function description(value: unknown): string {
  if (typeof value !== 'string') throw new Error('description must be a string');
  return value;
}

function priority(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('priority must be a safe integer');
  return value;
}

export type StateMachineError = Error & { allowed_actions?: string[]; current_state?: ItemState };

// 计算当前状态与调用者角色下合法的下一步看板操作列表。
export function allowedActionsForItem(
  item: Pick<ItemRow, 'state' | 'owner' | 'reviewer'>,
  actor?: Pick<Actor, 'kind' | 'id'>,
): string[] {
  const kind = actor?.kind ?? 'main';
  if (kind === 'worker') {
    const id = actor?.id ?? '';
    if (item.state === 'working' && sameWorkerIdentity(item.owner, id)) return ['progress', 'submit'];
    if (item.state === 'reviewing' && sameWorkerIdentity(item.reviewer, id)) return ['progress', 'approve', 'reject'];
    return ['snapshot'];
  }
  switch (item.state) {
    case 'unassigned':
      return ['assign(role="execute")', 'edit', 'cancel'];
    case 'working':
      return item.owner === actor?.id
        ? ['progress', 'submit', 'complete', 'release', 'edit', 'cancel']
        : ['progress', 'complete', 'release', 'edit', 'cancel'];
    case 'awaiting_review':
      return ['assign(role="review")', 'approve', 'accept', 'reopen', 'complete', 'edit', 'cancel'];
    case 'reviewing':
      return item.reviewer === actor?.id
        ? ['progress', 'approve', 'accept', 'reject', 'reopen', 'release', 'edit', 'cancel']
        : ['reopen', 'release', 'edit', 'cancel'];
    case 'done':
    case 'cancelled':
      return ['archive'];
    case 'archived':
      return [];
  }
}

function attachAllowedActions(message: string, actions: string[], state?: ItemState): StateMachineError {
  const err = new Error(message) as StateMachineError;
  err.allowed_actions = actions;
  if (state !== undefined) err.current_state = state;
  return err;
}

// 按当前状态构造合法跃迁提示与 allowed_actions，保留原有英文报错前缀以兼容既有断言。
function stateError(
  prefix: string,
  item: Pick<ItemRow, 'state' | 'owner' | 'reviewer'>,
  next: string,
  actor?: Pick<Actor, 'kind' | 'id'>,
  actionsOverride?: string[],
): StateMachineError {
  const actions = actionsOverride ?? allowedActionsForItem(item, actor);
  const actionsText = actions.length ? actions.join(', ') : 'none';
  return attachAllowedActions(
    `${prefix} (current state: ${item.state}; ${next}; allowed_actions: [${actionsText}])`,
    actions,
    item.state,
  );
}

// 为 execute/review 分配失败补充当前状态、指引与 allowed_actions。
function assignStateError(item: Pick<ItemRow, 'state' | 'owner' | 'reviewer'>, role: Role, actor?: Pick<Actor, 'kind' | 'id'>): StateMachineError {
  if (role === 'execute') {
    const next = item.state === 'working'
      ? `already assigned to ${item.owner ?? 'a worker'} — use perch op=send instead of re-assigning, or board op=release first`
      : item.state === 'awaiting_review'
        ? 'assign role="review", approve/accept, reopen, complete, or cancel instead'
        : item.state === 'reviewing'
          ? 'approve, reject, reopen, or release first'
          : 'item is closed — create a new item instead';
    return stateError('item is not unassigned', item, next, actor);
  }
  const next = item.state === 'unassigned'
    ? 'assign role="execute" and submit first'
    : item.state === 'working'
      ? 'executor must submit first before assigning a reviewer'
      : item.state === 'reviewing'
        ? `already being reviewed by ${item.reviewer ?? 'a reviewer'} — approve, reject, or release first`
        : 'item is closed';
  return stateError('item is not awaiting review', item, next, actor);
}

// 为 archive 校验失败生成对应当前状态的下一步操作提示。
function archiveNextHint(state: ItemState): string {
  if (state === 'unassigned') return 'cancel first before archiving';
  if (state === 'working') return 'submit and approve/accept, or cancel first';
  return 'approve/accept or cancel first';
}

// 为 submit 校验失败生成对应当前状态的下一步操作提示。
function submitNextHint(state: ItemState): string {
  if (state === 'unassigned') return 'assign role="execute" first';
  if (state === 'awaiting_review') return 'already submitted; approve/accept or assign role="review"';
  if (state === 'reviewing') return 'already in review; approve, reject, or release';
  return 'item is closed';
}

// 为 approve/accept/reject 校验失败生成对应当前状态的下一步操作提示。
function reviewNextHint(state: ItemState): string {
  if (state === 'unassigned') return 'assign role="execute" and submit first';
  if (state === 'working') return 'submit first before reviewing/approving';
  if (state === 'awaiting_review') return 'assign role="review" first to reject, or manager can approve/accept directly';
  return 'item is already closed';
}

function reopenNextHint(state: ItemState): string {
  if (state === 'unassigned') return 'already unassigned; assign role="execute" instead';
  if (state === 'working') return 'already working; use perch op=send to follow up or op=release first';
  return 'item is closed — create a new item instead';
}

function completeNextHint(state: ItemState): string {
  if (state === 'unassigned') return 'assign an executor first or cancel it';
  if (state === 'reviewing') return 'approve, reject, reopen, or release the active review first';
  return 'item is already closed';
}

const PROVIDER_PREFIX_RE = /^(omp|agy|codex|claude):(.+)$/i;
const AGY_NATIVE_ID_RE = /^agy:native-[1-9]\d{0,9}\.[0-9a-f]{16}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function splitWorkerIdentity(raw: string): { provider?: string; token: string } {
  const trimmed = raw.trim();
  const agyNative = AGY_NATIVE_ID_RE.exec(trimmed);
  if (agyNative) return { provider: 'agy', token: agyNative[1].toLowerCase() };
  const prefixed = PROVIDER_PREFIX_RE.exec(trimmed);
  if (prefixed) {
    const provider = prefixed[1].toLowerCase();
    const rest = prefixed[2];
    return { provider, token: UUID_RE.test(rest) ? rest.toLowerCase() : rest };
  }
  return { token: UUID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed };
}

export function normalizeWorkerId(raw: string): string {
  const trimmed = raw.trim();
  const prefixed = PROVIDER_PREFIX_RE.exec(trimmed);
  if (!prefixed) return trimmed;
  return `${prefixed[1].toLowerCase()}:${prefixed[2]}`;
}

export function sameWorkerIdentity(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const left = a.trim();
  const right = b.trim();
  if (left === right) return true;
  if (left === 'main' || left === 'user' || right === 'main' || right === 'user') return false;
  const pa = splitWorkerIdentity(left);
  const pb = splitWorkerIdentity(right);
  if (!pa.token || pa.token !== pb.token) return false;
  if (pa.provider && pb.provider) return pa.provider === pb.provider;
  return true;
}

/** A session-scoped store. Actors are supplied by the trusted runtime, not by a model or browser. */
export class BoardStore {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', criteria TEXT NOT NULL,
        state TEXT NOT NULL, owner TEXT, reviewer TEXT, attempt INTEGER NOT NULL,
        priority INTEGER NOT NULL, source TEXT UNIQUE, parentId TEXT REFERENCES items(id)
      );
      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL, items_json TEXT NOT NULL,
        revision INTEGER NOT NULL, read INTEGER NOT NULL, supersededBy TEXT
      );
      CREATE TABLE IF NOT EXISTS bindings (
        id INTEGER PRIMARY KEY, worker TEXT NOT NULL, item TEXT NOT NULL REFERENCES items(id),
        role TEXT NOT NULL, attempt INTEGER NOT NULL, initial_attempt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS unique_worker_binding ON bindings(worker)
        WHERE worker NOT IN ('main', 'user');
      CREATE INDEX IF NOT EXISTS bindings_item ON bindings(item, worker, role);
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY, target TEXT NOT NULL, target_id TEXT NOT NULL, actor TEXT NOT NULL,
        text TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, attempt INTEGER, stale INTEGER
      );
      CREATE INDEX IF NOT EXISTS history_target ON history(target, target_id, id);
      CREATE TABLE IF NOT EXISTS receipts (
        worker TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, attempt INTEGER NOT NULL,
        PRIMARY KEY(worker, key)
      );
      CREATE TABLE IF NOT EXISTS receipt_notices (
        worker TEXT NOT NULL, key TEXT NOT NULL,
        PRIMARY KEY(worker, key),
        FOREIGN KEY(worker, key) REFERENCES receipts(worker, key)
      );
      CREATE TABLE IF NOT EXISTS spawns (
        token TEXT PRIMARY KEY, item TEXT NOT NULL REFERENCES items(id), role TEXT NOT NULL,
        state TEXT NOT NULL, worker TEXT, error TEXT
      );
      CREATE TABLE IF NOT EXISTS automatic_spawns (
        token TEXT PRIMARY KEY REFERENCES spawns(token)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS pending_spawn_item ON spawns(item) WHERE state = 'pending';
      CREATE TABLE IF NOT EXISTS discussion_requests (
        token TEXT PRIMARY KEY, target_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS discussion_active (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), token TEXT NOT NULL REFERENCES discussion_requests(token)
      );
      CREATE TABLE IF NOT EXISTS discussion_turns (
        key TEXT PRIMARY KEY, token TEXT NOT NULL REFERENCES discussion_requests(token), summary TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS discussion_pending (
        key TEXT PRIMARY KEY, token TEXT NOT NULL REFERENCES discussion_requests(token),
        user_entry TEXT NOT NULL, assistant_entry TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS discussion_seen (
        key TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS discussion_ended (
        token TEXT PRIMARY KEY REFERENCES discussion_requests(token)
      );
      CREATE TABLE IF NOT EXISTS discussion_scan (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), cursor TEXT, token TEXT
      );
      CREATE TABLE IF NOT EXISTS discussion_trace (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL, stage TEXT NOT NULL,
        token TEXT, user_entry TEXT, assistant_entry TEXT
      );
    `);
    const hasDescription = () => (this.db.query('PRAGMA table_info(items)').all() as { name: string }[])
      .some(column => column.name === 'description');
    if (!hasDescription()) this.db.transaction(() => {
      if (hasDescription()) return;
      this.db.exec("ALTER TABLE items ADD COLUMN description TEXT NOT NULL DEFAULT ''");
      const rows = this.db.query('SELECT id, title FROM items WHERE length(title) > 80 OR instr(title, char(0)) > 0')
        .all() as { id: string; title: string }[];
      const update = this.db.query('UPDATE items SET title = ?, description = ? WHERE id = ?');
      for (const row of rows) {
        const title = shortItemTitle(row.title);
        if (title !== row.title) update.run(title, row.title, row.id);
      }
    }).immediate();
    const hasParentId = () => (this.db.query('PRAGMA table_info(items)').all() as { name: string }[])
      .some(column => column.name === 'parentId');
    if (!hasParentId()) this.db.transaction(() => {
      if (!hasParentId()) this.db.exec('ALTER TABLE items ADD COLUMN parentId TEXT REFERENCES items(id)');
    }).immediate();
    // 旧记录缺少实例证据，保持 NULL，不能按全表推断已经退出。
    const hasDirector = (table: string) => (this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[])
      .some(column => column.name === 'director');
    if (!hasDirector('spawns') || !hasDirector('bindings')) this.db.transaction(() => {
      if (!hasDirector('spawns')) this.db.exec('ALTER TABLE spawns ADD COLUMN director TEXT');
      if (!hasDirector('bindings')) this.db.exec('ALTER TABLE bindings ADD COLUMN director TEXT');
    }).immediate();
  }

  close(): void {
    this.db.close();
  }

  snapshot(): Snapshot {
    return this.db.transaction(() => this.snapshotRows()).deferred();
  }

  private snapshotRows(): Snapshot {
    const entries = this.db.query('SELECT target, target_id, actor, text, at, kind, attempt, stale FROM history ORDER BY id').all() as HistoryRow[];
    const histories = new Map<string, HistoryEntry[]>();
    for (const row of entries) {
      const key = `${row.target}:${row.target_id}`;
      const history = histories.get(key) ?? [];
      const entry: HistoryEntry = { actor: row.actor, text: row.text, at: row.at, kind: row.kind };
      if (row.attempt !== null) entry.attempt = row.attempt;
      if (row.stale !== null) entry.stale = !!row.stale;
      history.push(entry);
      histories.set(key, history);
    }
    const items = (this.db.query(`SELECT * FROM items WHERE NOT EXISTS (
      SELECT 1 FROM spawns JOIN automatic_spawns USING(token)
      WHERE spawns.item = items.id AND spawns.state = 'pending'
    ) ORDER BY rowid`).all() as ItemRow[])
      .map(row => ({ ...row, history: histories.get(`item:${row.id}`) ?? [] }));
    const decisions = (this.db.query('SELECT * FROM decisions ORDER BY rowid').all() as DecisionRow[])
      .map(({ items_json, read, ...row }) => ({
        ...row, items: JSON.parse(items_json) as string[], read: !!read,
        history: histories.get(`decision:${row.id}`) ?? [],
      }));
    return { items, decisions };
  }

  private bindingRowForWorker(worker: string): (WorkerBinding & { worker: string; initial_attempt: number; director: string | null }) | undefined {
    const normalized = normalizeWorkerId(worker);
    if (normalized === 'main' || normalized === 'user') return undefined;
    const exact = (this.db.query('SELECT worker, item, role, attempt, initial_attempt, director FROM bindings WHERE worker = ?').get(normalized) as (WorkerBinding & { worker: string; initial_attempt: number; director: string | null }) | null)
      ?? (normalized !== worker
        ? (this.db.query('SELECT worker, item, role, attempt, initial_attempt, director FROM bindings WHERE worker = ?').get(worker) as (WorkerBinding & { worker: string; initial_attempt: number; director: string | null }) | null)
        : null);
    if (exact) return exact;
    const rows = this.db.query("SELECT worker, item, role, attempt, initial_attempt, director FROM bindings WHERE worker NOT IN ('main', 'user')")
      .all() as (WorkerBinding & { worker: string; initial_attempt: number; director: string | null })[];
    const matches = rows.filter(row => sameWorkerIdentity(row.worker, normalized));
    if (!matches.length) return undefined;
    if (matches.length === 1) return matches[0];
    const active = matches.filter(row => this.isActiveBinding(row, row.worker));
    return active.length === 1 ? active[0] : undefined;
  }

  hasWorker(worker: string): boolean {
    const row = this.bindingRowForWorker(worker);
    return !!row && this.isActiveBinding(row, row.worker);
  }

  bindingForWorker(worker: string): WorkerBinding | undefined {
    const row = this.bindingRowForWorker(worker);
    return row ? { item: row.item, role: row.role, attempt: row.attempt } : undefined;
  }

  dataVersion(): number {
    const row = this.db.query('PRAGMA data_version').get() as { data_version: number };
    return row.data_version;
  }
  reserveDiscussion(token: string, target: DiscussionTarget): void {
    required(token, 'discussion token');
    this.db.transaction(() => {
      for (const id of target.itemIds) this.item(id);
      if (target.decisionId) this.decision(target.decisionId);
      this.db.query('INSERT INTO discussion_requests(token,target_json) VALUES(?,?)').run(token, JSON.stringify(target));
    }).immediate();
  }

  activateDiscussion(token: string): DiscussionTarget | undefined {
    return this.db.transaction(() => {
      const row = this.db.query('SELECT target_json FROM discussion_requests WHERE token = ?').get(token) as { target_json: string } | null;
      if (!row || this.discussionEnded(token)) return undefined;
      this.db.query('INSERT INTO discussion_active(singleton,token) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET token = excluded.token').run(token);
      return JSON.parse(row.target_json) as DiscussionTarget;
    }).immediate();
  }

  activeDiscussion(): { token: string; target: DiscussionTarget; recent: string[] } | undefined {
    const row = this.db.query('SELECT r.token, r.target_json FROM discussion_active a JOIN discussion_requests r ON r.token = a.token WHERE a.singleton = 1')
      .get() as { token: string; target_json: string } | null;
    if (!row) return undefined;
    const recent = this.db.query('SELECT summary FROM discussion_turns WHERE token = ? ORDER BY rowid DESC LIMIT 5').all(row.token) as { summary: string }[];
    return { token: row.token, target: JSON.parse(row.target_json) as DiscussionTarget, recent: recent.reverse().map(entry => entry.summary) };
  }
  discussion(token: string): { token: string; target: DiscussionTarget; recent: string[] } | undefined {
    const row = this.db.query('SELECT token, target_json FROM discussion_requests WHERE token = ?').get(token) as { token: string; target_json: string } | null;
    if (!row) return undefined;
    const recent = this.db.query('SELECT summary FROM discussion_turns WHERE token = ? ORDER BY rowid DESC LIMIT 5').all(token) as { summary: string }[];
    return { token, target: JSON.parse(row.target_json) as DiscussionTarget, recent: recent.reverse().map(entry => entry.summary) };
  }

  startDiscussionScan(cursor: string | null, token: string | null): void {
    this.db.query('INSERT OR IGNORE INTO discussion_scan(singleton,cursor,token) VALUES(1,?,?)').run(cursor, token);
  }

  discussionScan(): { cursor: string | null; token: string | null } | undefined {
    return (this.db.query('SELECT cursor, token FROM discussion_scan WHERE singleton = 1').get() as { cursor: string | null; token: string | null } | null) ?? undefined;
  }

  advanceDiscussionScan(cursor: string, token: string | null): void {
    this.db.query('UPDATE discussion_scan SET cursor = ?, token = ? WHERE singleton = 1').run(cursor, token);
  }

  traceDiscussion(stage: string, token: string, userEntry: string, assistantEntry: string): void {
    this.db.query('INSERT INTO discussion_trace(at,stage,token,user_entry,assistant_entry) VALUES(?,?,?,?,?)')
      .run(new Date().toISOString(), stage, token, userEntry, assistantEntry);
    this.db.query('DELETE FROM discussion_trace WHERE id <= (SELECT MAX(id) - 200 FROM discussion_trace)').run();
  }

  queueDiscussion(token: string, key: string, userEntry: string, assistantEntry: string): void {
    required(key, 'discussion turn');
    required(token, 'discussion token');
    required(userEntry, 'user entry');
    required(assistantEntry, 'assistant entry');
    this.db.transaction(() => {
      if (this.discussionEnded(token)) return;
      if (this.db.query('SELECT 1 FROM discussion_turns WHERE key = ?').get(key)) return;
      const seen = this.db.query('INSERT OR IGNORE INTO discussion_seen(key) VALUES(?)').run(key);
      if (seen.changes) {
        this.db.query('INSERT INTO discussion_pending(key,token,user_entry,assistant_entry) VALUES(?,?,?,?)')
          .run(key, token, userEntry, assistantEntry);
        this.traceDiscussion('queued', token, userEntry, assistantEntry);
      }
    }).immediate();
  }

  pendingDiscussions(): { key: string; token: string; user_entry: string; assistant_entry: string }[] {
    return this.db.query('SELECT key, token, user_entry, assistant_entry FROM discussion_pending ORDER BY rowid LIMIT 3').all() as { key: string; token: string; user_entry: string; assistant_entry: string }[];
  }

  completeDiscussion(key: string): void {
    this.db.query('DELETE FROM discussion_pending WHERE key = ?').run(key);
  }
  deferDiscussion(key: string): void {
    this.db.query('UPDATE discussion_pending SET rowid = (SELECT COALESCE(MAX(rowid), 0) + 1 FROM discussion_pending) WHERE key = ?').run(key);
  }


  discussionEnded(token: string): boolean {
    return !!this.db.query('SELECT 1 FROM discussion_ended WHERE token = ?').get(token);
  }

  clearDiscussion(token: string): void {
    this.db.transaction(() => {
      this.db.query('INSERT OR IGNORE INTO discussion_ended(token) VALUES(?)').run(token);
      this.db.query('DELETE FROM discussion_active WHERE singleton = 1 AND token = ?').run(token);
    }).immediate();
  }


  archiveDiscussion(token: string, key: string, summary: string): void {
    required(key, 'discussion turn');
    required(summary, 'discussion summary');
    this.db.transaction(() => {
      const row = this.db.query('SELECT target_json FROM discussion_requests WHERE token = ?').get(token) as { target_json: string } | null;
      if (!row) throw new Error('discussion target not found');
      const target = JSON.parse(row.target_json) as DiscussionTarget;
      const inserted = this.db.query('INSERT OR IGNORE INTO discussion_turns(key,token,summary) VALUES(?,?,?)').run(key, token, summary);
      if (!inserted.changes) return;
      const origin = target.decisionId ? `decision ${target.decisionId} revision ${target.revision}` : `item ${target.itemIds[0]}`;
      const text = `Discussion (${origin}; clicked snapshot ${JSON.stringify(target.snapshot)}): ${summary}`;
      for (const id of target.itemIds) this.record('item', this.item(id).id, 'main', text, 'discussion');
      if (!target.itemIds.length && target.decisionId) this.record('decision', this.decision(target.decisionId).id, 'main', text, 'discussion');
    }).immediate();
  }


  workerDecisions(worker: string): WorkerDecision[] {
    required(worker, 'worker');
    if (worker === 'main' || worker === 'user') return [];
    return this.db.query(`
      SELECT d.id, d.revision, d.title, d.text
      FROM decisions d JOIN bindings b ON b.worker = ?
      WHERE d.supersededBy IS NULL AND (
        d.items_json = '[]' OR EXISTS (
          SELECT 1 FROM json_each(d.items_json) related WHERE related.value = b.item
        )
      )
      ORDER BY (d.items_json = '[]'), d.rowid
    `).all(worker) as WorkerDecision[];
  }

  workerItem(worker: string): Item | undefined {
    required(worker, 'worker');
    if (worker === 'main' || worker === 'user') return undefined;
    return this.db.transaction(() => {
      const item = this.db.query('SELECT items.* FROM items JOIN bindings ON bindings.item = items.id WHERE bindings.worker = ?')
        .get(worker) as ItemRow | null;
      if (!item) return undefined;
      const entries = this.db.query(`
        SELECT target, target_id, actor, text, at, kind, attempt, stale FROM history
        WHERE target = 'item' AND target_id = ? AND (
          kind = 'progress_handoff' OR
          id IN (SELECT id FROM history WHERE target = 'item' AND target_id = ? AND kind IN ('submit', 'reject', 'reopen') ORDER BY id DESC LIMIT 2) OR
          id IN (SELECT MAX(id) FROM history WHERE target = 'item' AND target_id = ? AND kind = 'progress' GROUP BY attempt, actor)
        )
        ORDER BY id DESC
      `).all(item.id, item.id, item.id) as HistoryRow[];
      const history = entries.reverse().map(row => {
        const entry: HistoryEntry = { actor: row.actor, text: row.text, at: row.at, kind: row.kind };
        if (row.attempt !== null) entry.attempt = row.attempt;
        return entry;
      });
      return { ...item, history };
    }).deferred();
  }

  releaseWorker(worker: string, reason: string, director?: string): boolean {
    required(worker, 'worker');
    required(reason, 'reason');
    return this.db.transaction(() => {
      const row = this.bindingRowForWorker(worker);
      if (!row) return false;
      if (director !== undefined && row.director !== director) return false;
      const item = this.item(row.item);
      const active = (row.role === 'execute' && item.state === 'working' && sameWorkerIdentity(item.owner, row.worker)) ||
        (row.role === 'review' && item.state === 'reviewing' && sameWorkerIdentity(item.reviewer, row.worker));
      if (!active) return false;
      this.applyCommand({ kind: 'main', id: 'main' }, { op: 'release', item: item.id, text: reason });
      return true;
    }).immediate();
  }

  // 只读预检看板交接前提条件，供 worker 实际关闭前校验，避免关闭失败后留下已修改的看板状态。
  private resolveHandoffPlan(
    fromWorker: string,
    toTarget: string,
    director?: string,
  ): {
    row: WorkerBinding & { worker: string; initial_attempt: number; director: string | null };
    item: ItemRow;
    activeExecute: boolean;
    activeReview: boolean;
    rawTarget: string;
    normalizedTo?: string;
    existingDest?: WorkerBinding & { worker: string; initial_attempt: number; director: string | null };
  } | undefined {
    const row = this.bindingRowForWorker(fromWorker);
    if (!row) return undefined;
    if (director !== undefined && row.director !== null && row.director !== director) return undefined;
    const item = this.item(row.item);
    const activeExecute = row.role === 'execute' && item.state === 'working' && sameWorkerIdentity(item.owner, row.worker);
    const activeReview = row.role === 'review' && item.state === 'reviewing' && sameWorkerIdentity(item.reviewer, row.worker);
    if (!activeExecute && !activeReview) return undefined;
    const rawTarget = toTarget.trim();
    if (rawTarget === 'director' || rawTarget === 'main') {
      return { row, item, activeExecute, activeReview, rawTarget };
    }
    const normalizedTo = normalizeWorkerId(rawTarget);
    if (normalizedTo === 'user') throw new Error('boardHandoff target cannot be user');
    if (sameWorkerIdentity(normalizedTo, row.worker)) throw new Error('boardHandoff target must be a different worker');
    const existingDest = this.bindingRowForWorker(normalizedTo);
    if (existingDest && this.isActiveBinding(existingDest, existingDest.worker)
      && (existingDest.item !== item.id || existingDest.role !== row.role)) {
      throw new Error('boardHandoff target worker is already assigned to another active item');
    }
    if (activeReview) {
      this.requireIndependentReviewer({ kind: 'worker', id: normalizedTo }, item, { kind: 'main', id: 'main' });
    }
    return { row, item, activeExecute, activeReview, rawTarget, normalizedTo, existingDest };
  }

  // 只读预检 worker 关闭前的看板交接合法性，不写入任何数据库变更。
  validateHandoffWorker(
    fromWorker: string,
    toTarget: string,
    director?: string,
  ): { item: string; role: Role } | undefined {
    required(fromWorker, 'worker');
    required(toTarget, 'handoff target');
    return this.db.transaction(() => {
      const plan = this.resolveHandoffPlan(fromWorker, toTarget, director);
      return plan ? { item: plan.item.id, role: plan.row.role } : undefined;
    }).deferred();
  }

  // 关闭 worker 确认后原子移交活跃看板项归属：支持移交给主控（director/main）保留可完成/可审批态，或移交给另一存活 worker。
  handoffWorker(
    fromWorker: string,
    toTarget: string,
    reason: string,
    director?: string,
  ): { item: string; role: Role; state: ItemState; assignee: string } | undefined {
    required(fromWorker, 'worker');
    required(toTarget, 'handoff target');
    required(reason, 'reason');
    return this.db.transaction(() => {
      const plan = this.resolveHandoffPlan(fromWorker, toTarget, director);
      if (!plan) return undefined;
      const { row, item, activeExecute, rawTarget, normalizedTo, existingDest } = plan;

      if (rawTarget === 'director' || rawTarget === 'main') {
        this.db.query('DELETE FROM bindings WHERE worker = ?').run(row.worker);
        if (activeExecute) {
          this.db.query("UPDATE items SET owner = 'main' WHERE id = ?").run(item.id);
          this.record('item', item.id, 'main', `Handoff execute from ${row.worker} to main: ${reason}`, 'handoff', item.attempt);
          return { item: item.id, role: 'execute', state: 'working', assignee: 'main' };
        }
        this.db.query("UPDATE items SET state = 'awaiting_review', reviewer = NULL WHERE id = ?").run(item.id);
        this.record('item', item.id, 'main', `Handoff review from ${row.worker} to main: ${reason}`, 'handoff', item.attempt);
        return { item: item.id, role: 'review', state: 'awaiting_review', assignee: 'main' };
      }

      if (existingDest && existingDest.worker !== normalizedTo) {
        this.db.query('DELETE FROM bindings WHERE worker = ?').run(existingDest.worker);
      }
      this.db.query('DELETE FROM bindings WHERE worker = ?').run(row.worker);
      if (activeExecute) {
        this.db.query('UPDATE items SET owner = ? WHERE id = ?').run(normalizedTo!, item.id);
      } else {
        this.db.query('UPDATE items SET reviewer = ? WHERE id = ?').run(normalizedTo!, item.id);
      }
      this.db.query(
        "INSERT INTO bindings(worker,item,role,attempt,initial_attempt,director) VALUES(?,?,?,?,?,?) ON CONFLICT(worker) WHERE worker NOT IN ('main', 'user') DO UPDATE SET item=excluded.item, role=excluded.role, attempt=excluded.attempt, initial_attempt=CASE WHEN bindings.item = excluded.item THEN MIN(bindings.initial_attempt, excluded.initial_attempt) ELSE excluded.initial_attempt END, director=excluded.director",
      ).run(normalizedTo!, item.id, row.role, item.attempt, item.attempt, director ?? row.director ?? null);
      this.record('item', item.id, 'main', `Handoff ${row.role} from ${row.worker} to ${normalizedTo!}: ${reason}`, 'handoff', item.attempt);
      return { item: item.id, role: row.role, state: item.state, assignee: normalizedTo! };
    }).immediate();
  }

  beginAutomaticSpawn(token: string, title: string, prompt: string, director?: string): void {
    required(token, 'spawn token');
    required(title, 'title');
    required(prompt, 'prompt');
    this.db.transaction(() => {
      const id = `w-${crypto.randomUUID()}`;
      this.db.query("INSERT INTO items(id,title,description,criteria,state,owner,reviewer,attempt,priority,source) VALUES(?,?,?,'','unassigned',NULL,NULL,0,0,?)")
        .run(id, shortItemTitle(title), prompt, `vibe-spawn:${token}`);
      this.db.query("INSERT INTO spawns(token,item,role,state,director) VALUES(?,?,'execute','pending',?)").run(token, id, director ?? null);
      this.db.query('INSERT INTO automatic_spawns(token) VALUES(?)').run(token);
      this.record('item', id, 'main', 'Created from a Vibe dispatch; acceptance criteria were not supplied.', 'create', 0);
    }).immediate();
  }

  private discardAutomaticSpawn(spawn: SpawnRow): boolean {
    if (!this.db.query('SELECT 1 FROM automatic_spawns WHERE token = ?').get(spawn.token)) return false;
    this.db.query('DELETE FROM automatic_spawns WHERE token = ?').run(spawn.token);
    this.db.query('DELETE FROM spawns WHERE token = ?').run(spawn.token);
    this.db.query("DELETE FROM history WHERE target = 'item' AND target_id = ?").run(spawn.item);
    this.db.query('DELETE FROM items WHERE id = ?').run(spawn.item);
    return true;
  }

  beginSpawn(token: string, item: string, role: Role, director?: string): void {
    required(token, 'spawn token');
    if (role !== 'execute' && role !== 'review') throw new Error('role must be execute or review');
    this.db.transaction(() => {
      const work = this.item(item);
      if (role === 'execute' && work.state !== 'unassigned') throw assignStateError(work, 'execute');
      if (role === 'review' && work.state !== 'awaiting_review') throw assignStateError(work, 'review');
      this.requireNoPendingSpawn(work.id);
      if (this.db.query('SELECT 1 FROM spawns WHERE token = ?').get(token)) throw new Error('spawn token already exists');
      this.db.query("INSERT INTO spawns(token,item,role,state,director) VALUES(?,?,?,'pending',?)").run(token, work.id, role, director ?? null);
    }).immediate();
  }

  commitSpawn(token: string, worker: string): void {
    required(token, 'spawn token');
    const normalized = normalizeWorkerId(required(worker, 'worker'));
    if (normalized === 'main' || normalized === 'user') throw new Error('spawned worker cannot use a reserved identity');
    this.db.transaction(() => {
      const spawn = this.db.query('SELECT * FROM spawns WHERE token = ?').get(token) as SpawnRow | null;
      if (!spawn) throw new Error('spawn reservation not found');
      if (spawn.state === 'committed' && spawn.worker === normalized) return;
      if (spawn.state !== 'pending') throw new Error('spawn reservation is not pending');
      this.applyCommand({ kind: 'main', id: 'main' }, { op: 'assign', item: spawn.item, worker: normalized, role: spawn.role }, token);
      this.db.query('UPDATE bindings SET director = ? WHERE worker = ? AND item = ? AND role = ?')
        .run(spawn.director, normalized, spawn.item, spawn.role);
      this.db.query("UPDATE spawns SET state = 'committed', worker = ? WHERE token = ?").run(normalized, token);
    }).immediate();
  }

  rebindWorker(oldWorker: string, newWorker: string, director?: string): string | undefined {
    required(oldWorker, 'old worker');
    required(newWorker, 'new worker');
    const normalizedOld = normalizeWorkerId(oldWorker);
    const normalizedNew = normalizeWorkerId(newWorker);
    if (normalizedNew === 'main' || normalizedNew === 'user') return undefined;
    return this.db.transaction(() => {
      const binding = this.bindingRowForWorker(normalizedOld);
      if (!binding) return undefined;
      const destination = this.bindingRowForWorker(normalizedNew);
      if (destination && this.isActiveBinding(destination, destination.worker) && (destination.item !== binding.item || destination.role !== binding.role)) return undefined;
      const item = this.db.query('SELECT * FROM items WHERE id = ?').get(binding.item) as ItemRow | null;
      if (!item || item.state === 'done' || item.state === 'cancelled' || item.state === 'archived') return undefined;

      // Case 1: item was released when oldWorker closed -> re-assign via normal assign transition
      if (binding.role === 'execute' && item.state === 'unassigned') {
        try {
          this.requireNoPendingSpawn(item.id);
          this.applyCommand({ kind: 'main', id: 'main' }, { op: 'assign', item: item.id, worker: normalizedNew, role: 'execute' });
          this.db.query('UPDATE bindings SET director = ? WHERE worker = ?').run(director ?? null, normalizedNew);
          return item.id;
        } catch {
          return undefined;
        }
      }
      if (binding.role === 'review' && item.state === 'awaiting_review' && !sameWorkerIdentity(item.owner, normalizedNew)) {
        try {
          this.requireNoPendingSpawn(item.id);
          this.applyCommand({ kind: 'main', id: 'main' }, { op: 'assign', item: item.id, worker: normalizedNew, role: 'review' });
          this.db.query('UPDATE bindings SET director = ? WHERE worker = ?').run(director ?? null, normalizedNew);
          return item.id;
        } catch {
          return undefined;
        }
      }

      // Case 2: item is still actively held by oldWorker (e.g. crashed native worker revived with new session ID)
      const activeMatch = (binding.role === 'execute' && item.state === 'working' && sameWorkerIdentity(item.owner, binding.worker)) ||
        (binding.role === 'review' && item.state === 'reviewing' && sameWorkerIdentity(item.reviewer, binding.worker));
      if (!activeMatch) return undefined;
      if (normalizedNew === binding.worker) {
        this.db.query('UPDATE bindings SET director = ? WHERE worker = ?').run(director ?? null, normalizedNew);
        return item.id;
      }

      if (destination && !this.isActiveBinding(destination, destination.worker) && destination.worker !== normalizedNew) {
        this.db.query('DELETE FROM bindings WHERE worker = ?').run(destination.worker);
      }
      if (binding.role === 'execute') {
        this.db.query('UPDATE items SET owner = ? WHERE id = ?').run(normalizedNew, item.id);
      } else {
        this.db.query('UPDATE items SET reviewer = ? WHERE id = ?').run(normalizedNew, item.id);
      }
      this.db.query(
        "INSERT INTO bindings(worker,item,role,attempt,initial_attempt,director) VALUES(?,?,?,?,?,?) ON CONFLICT(worker) WHERE worker NOT IN ('main', 'user') DO UPDATE SET item=excluded.item, role=excluded.role, attempt=excluded.attempt, initial_attempt=CASE WHEN bindings.item = excluded.item THEN MIN(bindings.initial_attempt, excluded.initial_attempt) ELSE excluded.initial_attempt END, director=excluded.director",
      ).run(normalizedNew, item.id, binding.role, item.attempt, item.attempt, director ?? null);
      this.record('item', item.id, 'main', `Worker ${binding.worker} resumed as ${normalizedNew}.`, 'assign', item.attempt);
      return item.id;
    }).immediate();
  }

  failSpawn(token: string, reason: string): void {
    required(token, 'spawn token');
    required(reason, 'spawn failure reason');
    this.db.transaction(() => {
      const spawn = this.db.query('SELECT * FROM spawns WHERE token = ?').get(token) as SpawnRow | null;
      if (!spawn) throw new Error('spawn reservation not found');
      if (spawn.state === 'failed' && spawn.error === reason) return;
      if (spawn.state !== 'pending') throw new Error('spawn reservation is not pending');
      if (this.discardAutomaticSpawn(spawn)) return;
      const item = this.item(spawn.item);
      this.db.query("UPDATE spawns SET state = 'failed', error = ? WHERE token = ?").run(reason, token);
      this.record('item', item.id, 'main', `Spawn failed: ${reason}`, 'spawn_failed', item.attempt);
    }).immediate();
  }

  failPendingSpawns(reason: string): number {
    required(reason, 'spawn failure reason');
    return this.db.transaction(() => {
      const pending = this.db.query("SELECT * FROM spawns WHERE state = 'pending'").all() as SpawnRow[];
      for (const spawn of pending) {
        if (this.discardAutomaticSpawn(spawn)) continue;
        const item = this.item(spawn.item);
        this.db.query("UPDATE spawns SET state = 'failed', error = ? WHERE token = ?").run(reason, spawn.token);
        this.record('item', item.id, 'main', `Spawn failed: ${reason}`, 'spawn_failed', item.attempt);
      }
      return pending.length;
    }).immediate();
  }

  /** 只列出持久记录携带的实例；NULL 旧记录不参与恢复。 */
  directors(): string[] {
    return (this.db.query(`SELECT director FROM spawns WHERE director IS NOT NULL AND state = 'pending'
      UNION SELECT director FROM bindings WHERE director IS NOT NULL`).all() as { director: string }[])
      .map(row => row.director);
  }

  /** 1. 按实例释放预留；2. 在同一写事务中核对任务、角色和代际再释放绑定。 */
  recoverDirector(director: string, reason: string, releaseBindings = true, preserveWorkers: readonly string[] = []): void {
    required(director, 'director');
    required(reason, 'reason');
    this.db.transaction(() => {
      const pending = this.db.query("SELECT token FROM spawns WHERE director = ? AND state = 'pending'")
        .all(director) as { token: string }[];
      for (const spawn of pending) this.failSpawn(spawn.token, reason);
      if (!releaseBindings) return;
      const bindings = this.db.query('SELECT worker, item, role, attempt FROM bindings WHERE director = ?')
        .all(director) as (WorkerBinding & { worker: string })[];
      for (const binding of bindings) {
        // 未确认关闭的 worker 仍可能执行；解绑 director 后保留任务，避免重启恢复时释放。
        if (preserveWorkers.some(worker => sameWorkerIdentity(worker, binding.worker))) continue;
        const item = this.item(binding.item);
        if (item.attempt !== binding.attempt) continue;
        const active = binding.role === 'execute'
          ? item.state === 'working' && item.owner === binding.worker
          : item.state === 'reviewing' && item.reviewer === binding.worker;
        if (active) this.releaseWorker(binding.worker, reason);
      }
      this.db.query('UPDATE bindings SET director = NULL WHERE director = ?').run(director);
    }).immediate();
  }

  getSpawn(token: string): SpawnStatus | undefined {
    const spawn = this.db.query('SELECT state, worker, error FROM spawns WHERE token = ?')
      .get(required(token, 'spawn token')) as Pick<SpawnRow, 'state' | 'worker' | 'error'> | null;
    if (!spawn) return undefined;
    const status: SpawnStatus = { state: spawn.state };
    if (spawn.worker !== null) status.worker = spawn.worker;
    if (spawn.error !== null) status.error = spawn.error;
    return status;
  }

  private requireNoPendingSpawn(item: string, allowedToken?: string): void {
    const spawn = this.db.query("SELECT token FROM spawns WHERE item = ? AND state = 'pending'").get(item) as { token: string } | null;
    if (spawn && spawn.token !== allowedToken) throw new Error('item has a pending spawn');
  }

  private item(id: unknown): ItemRow {
    const row = this.db.query('SELECT * FROM items WHERE id = ?').get(required(id, 'item')) as ItemRow | null;
    if (!row) throw new Error('item not found');
    return row;
  }

  private decision(id: unknown): DecisionRow {
    const row = this.db.query('SELECT * FROM decisions WHERE id = ?').get(required(id, 'decision')) as DecisionRow | null;
    if (!row) throw new Error('decision not found');
    return row;
  }

  private record(target: 'item' | 'decision', id: string, actor: string, text: string, kind: string, attempt: number | null = null, stale: boolean | null = null): void {
    this.db.query('INSERT INTO history(target,target_id,actor,text,at,kind,attempt,stale) VALUES(?,?,?,?,?,?,?,?)')
      .run(target, id, actor, text, new Date().toISOString(), kind, attempt, stale === null ? null : Number(stale));
  }

  private requireManager(actor: Actor): void {
    if (actor.kind === 'worker') {
      const actions = ['progress', 'submit', 'approve', 'reject', 'decide', 'note_decision', 'replace'];
      throw attachAllowedActions(`only main or user may perform this operation (allowed_actions: [${actions.join(', ')}])`, actions);
    }
  }

  private requireCurrentWorker(actor: Actor, item: ItemRow, role?: Role): void {
    if (actor.kind !== 'worker') return;
    if (actor.attempt !== item.attempt) {
      throw stateError('worker turn attempt is missing or stale', item, 'refresh board snapshot before retrying', actor, ['snapshot']);
    }
    const executing = item.state === 'working' && sameWorkerIdentity(item.owner, actor.id);
    const reviewing = item.state === 'reviewing' && sameWorkerIdentity(item.reviewer, actor.id);
    if ((role === 'execute' && !executing) || (role === 'review' && !reviewing) || (!role && !executing && !reviewing)) {
      const actions = allowedActionsForItem(item, actor);
      throw stateError('worker is not currently assigned to this item and role', item, 'check your current board assignment', actor, actions);
    }
  }

  // 判断某条 worker 绑定是否仍处于活跃占用态；已完成、已取消、已归档或已释放的旧绑定允许热复用改绑新项。
  private isActiveBinding(binding: WorkerBinding, worker: string): boolean {
    const item = this.db.query('SELECT state, owner, reviewer FROM items WHERE id = ?').get(binding.item) as Pick<ItemRow, 'state' | 'owner' | 'reviewer'> | null;
    if (!item) return false;
    return (binding.role === 'execute' && item.state === 'working' && sameWorkerIdentity(item.owner, worker))
      || (binding.role === 'review' && item.state === 'reviewing' && sameWorkerIdentity(item.reviewer, worker));
  }

  private requireIndependentReviewer(actor: Actor, item: ItemRow, callerActor: Actor = actor): void {
    const rejectSelfReview = () => {
      const actions = callerActor.kind === 'worker'
        ? ['snapshot']
        : ['assign(role="review", worker="<other-worker>")', 'reopen', 'complete', 'cancel'];
      throw stateError('an executor cannot review their own item', item, 'assign a different independent reviewer', callerActor, actions);
    };
    if (sameWorkerIdentity(item.owner, actor.id)) rejectSelfReview();
    const previousBindings = this.db.query("SELECT worker FROM bindings WHERE item = ? AND role = 'execute'")
      .all(item.id) as { worker: string }[];
    if (previousBindings.some(row => sameWorkerIdentity(row.worker, actor.id))) {
      rejectSelfReview();
    }
    // 即使执行者后续热复用、连续交接、改绑或切换 provider 前缀/原生代际，仍须通过历史记录禁止其回头审查自己执行过的项。
    const previousHistory = this.db.query(
      "SELECT actor, kind, text FROM history WHERE target = 'item' AND target_id = ? AND kind IN ('submit', 'assign', 'handoff')",
    ).all(item.id) as { actor: string; kind: string; text: string }[];
    for (const entry of previousHistory) {
      if (entry.kind === 'submit' && sameWorkerIdentity(entry.actor, actor.id)) {
        rejectSelfReview();
      }
      if (entry.kind === 'assign') {
        const assigned = /^Assigned (.+) to execute$/.exec(entry.text);
        if (assigned && sameWorkerIdentity(assigned[1], actor.id)) {
          rejectSelfReview();
        }
      }
      if (entry.kind === 'handoff') {
        const handed = /^Handoff execute from (.+?) to (.+?): /.exec(entry.text);
        if (handed && (sameWorkerIdentity(handed[1], actor.id) || sameWorkerIdentity(handed[2], actor.id))) {
          rejectSelfReview();
        }
      }
    }
  }

  private decisionItems(value: unknown, actor: Actor): string[] {
    if (value === undefined) value = [];
    if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('items must be an array of item IDs');
    }
    const ids = value as string[];
    if (new Set(ids).size !== ids.length) throw new Error('decision item IDs must be unique');
    if (actor.kind === 'worker' && ids.length === 0) throw new Error('worker decisions require assigned items');
    for (const id of ids) this.requireCurrentWorker(actor, this.item(id));
    return ids;
  }

  private requireRevision(decision: DecisionRow, revision: unknown): void {
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision !== decision.revision) {
      throw new Error('decision revision has changed');
    }
  }

  apply(actor: Actor, cmd: Command): Snapshot {
    if (!actor || !['main', 'user', 'worker'].includes(actor.kind)) throw new Error('invalid actor');
    required(actor.id, 'actor id');
    if ((actor.kind === 'main' && actor.id !== 'main') || (actor.kind === 'user' && actor.id !== 'user') ||
        (actor.kind === 'worker' && (actor.id === 'main' || actor.id === 'user'))) throw new Error('invalid actor identity');
    if (!cmd || typeof cmd !== 'object') throw new Error('invalid command');
    return this.db.transaction(() => {
      this.applyCommand(actor, cmd);
      return this.snapshotRows();
    }).immediate();
  }

  private applyCommand(actor: Actor, cmd: Command, spawnToken?: string): void {
    switch (cmd.op) {
      case 'create': {
        this.requireManager(actor);
        const title = itemTitle(cmd.title);
        const details = cmd.description === undefined ? '' : description(cmd.description);
        const criteria = required(cmd.criteria, 'criteria');
        const source = cmd.source === undefined ? null : required(cmd.source, 'source');
        const rank = cmd.priority === undefined ? 0 : priority(cmd.priority);
        if (source !== null && this.db.query('SELECT id FROM items WHERE source = ?').get(source)) return;
        const parentId = cmd.parentId == null ? null : this.item(cmd.parentId).id;
        if (parentId !== null) this.requireNoPendingSpawn(parentId);
        const id = `w-${crypto.randomUUID()}`;
        this.db.query('INSERT INTO items(id,title,description,criteria,state,owner,reviewer,attempt,priority,source,parentId) VALUES(?,?,?,?,\'unassigned\',NULL,NULL,0,?,?,?)')
          .run(id, title, details, criteria, rank, source, parentId);
        this.record('item', id, actor.id, `Created: ${title}; criteria: ${criteria}`, 'create', 0);
        return;
      }
      case 'edit': {
        this.requireManager(actor);
        if (cmd.parentId != null) throw new Error('parentId cannot be changed');
        const item = this.item(cmd.item);
        this.requireNoPendingSpawn(item.id);
        if (item.state === 'done' || item.state === 'cancelled' || item.state === 'archived') throw stateError('cannot edit a closed item', item, 'create a new item instead', actor);
        if (cmd.title === undefined && cmd.description === undefined && cmd.criteria === undefined && cmd.priority === undefined) throw new Error('no item fields to edit');
        const title = cmd.title === undefined ? item.title : itemTitle(cmd.title);
        const details = cmd.description === undefined ? item.description : description(cmd.description);
        const criteria = cmd.criteria === undefined ? item.criteria : required(cmd.criteria, 'criteria');
        const rank = cmd.priority === undefined ? item.priority : priority(cmd.priority);
        this.db.query('UPDATE items SET title = ?, description = ?, criteria = ?, priority = ? WHERE id = ?').run(title, details, criteria, rank, item.id);
        this.record('item', item.id, actor.id, `Edited: title ${JSON.stringify(item.title)} → ${JSON.stringify(title)}; description ${JSON.stringify(item.description)} → ${JSON.stringify(details)}; criteria ${JSON.stringify(item.criteria)} → ${JSON.stringify(criteria)}; priority ${item.priority} → ${rank}`, 'edit', item.attempt);
        return;
      }
      case 'assign': {
        this.requireManager(actor);
        const item = this.item(cmd.item);
        this.requireNoPendingSpawn(item.id, spawnToken);
        const worker = normalizeWorkerId(required(cmd.worker, 'worker'));
        if (cmd.role !== 'execute' && cmd.role !== 'review') throw new Error('role must be execute or review');
        if (cmd.role === 'execute' && item.state !== 'unassigned') throw assignStateError(item, 'execute', actor);
        if (cmd.role === 'review' && item.state !== 'awaiting_review') throw assignStateError(item, 'review', actor);
        if (worker !== 'main' && worker !== 'user') {
          const allBindings = this.db.query("SELECT worker, item, role, attempt FROM bindings WHERE worker NOT IN ('main', 'user')")
            .all() as (WorkerBinding & { worker: string })[];
          for (const existing of allBindings) {
            if (!sameWorkerIdentity(existing.worker, worker)) continue;
            if (this.isActiveBinding(existing, existing.worker)) throw new Error('worker ID was already assigned');
            if (existing.worker !== worker) this.db.query('DELETE FROM bindings WHERE worker = ?').run(existing.worker);
          }
        }
        if (cmd.role === 'review') this.requireIndependentReviewer({ kind: worker === 'main' ? 'main' : worker === 'user' ? 'user' : 'worker', id: worker }, item, actor);
        const attempt = cmd.role === 'execute' ? item.attempt + 1 : item.attempt;
        // 复用已结束或已释放旧项的 worker 时覆盖绑定；若为同项重绑则保留更早的 initial_attempt 以便延迟回执归档。
        this.db.query(
          "INSERT INTO bindings(worker,item,role,attempt,initial_attempt) VALUES(?,?,?,?,?) ON CONFLICT(worker) WHERE worker NOT IN ('main', 'user') DO UPDATE SET item=excluded.item, role=excluded.role, attempt=excluded.attempt, initial_attempt=CASE WHEN bindings.item = excluded.item THEN MIN(bindings.initial_attempt, excluded.initial_attempt) ELSE excluded.initial_attempt END, director=NULL",
        ).run(worker, item.id, cmd.role, attempt, attempt);
        if (cmd.role === 'execute') {
          this.db.query("UPDATE items SET state = 'working', owner = ?, reviewer = NULL, attempt = ? WHERE id = ?")
            .run(worker, attempt, item.id);
        } else {
          this.db.query("UPDATE items SET state = 'reviewing', reviewer = ? WHERE id = ?").run(worker, item.id);
        }
        this.record('item', item.id, actor.id, `Assigned ${worker} to ${cmd.role}`, 'assign', attempt);
        return;
      }
      case 'progress': {
        const item = this.item(cmd.item);
        if (item.state === 'done' || item.state === 'cancelled' || item.state === 'archived') throw stateError('cannot update a closed item', item, 'no further progress updates are allowed', actor);
        this.requireCurrentWorker(actor, item);
        const text = required(cmd.text, 'text');
        if (cmd.handoff !== undefined && typeof cmd.handoff !== 'boolean') throw new Error('handoff must be a boolean');
        this.record('item', item.id, actor.id, `Progress: ${text}`, cmd.handoff ? 'progress_handoff' : 'progress', item.attempt);
        return;
      }
      case 'submit': {
        const item = this.item(cmd.item);
        if (item.state !== 'working') throw stateError('item is not working', item, submitNextHint(item.state), actor);
        this.requireCurrentWorker(actor, item, 'execute');
        if (actor.kind === 'main' && item.owner !== actor.id) throw stateError('main must be the assigned executor to submit', item, 'use op=complete or wait for the assigned executor to submit', actor);
        const text = required(cmd.text, 'evidence');
        this.db.query("UPDATE items SET state = 'awaiting_review', reviewer = NULL WHERE id = ?").run(item.id);
        this.record('item', item.id, actor.id, `Submitted: ${text}`, 'submit', item.attempt);
        return;
      }
      case 'accept':
      case 'approve':
      case 'reject': {
        const item = this.item(cmd.item);
        if (cmd.op === 'accept') this.requireManager(actor);
        const atomicManagerApprove = (cmd.op === 'approve' || cmd.op === 'accept')
          && actor.kind !== 'worker' && item.state === 'awaiting_review';
        if (atomicManagerApprove) {
          this.requireNoPendingSpawn(item.id);
          this.requireIndependentReviewer(actor, item);
          const text = required(cmd.text, 'evidence');
          this.db.query("UPDATE items SET state = 'done', reviewer = ? WHERE id = ?").run(actor.id, item.id);
          this.record('item', item.id, actor.id, `Approved: ${text}`, 'approve', item.attempt);
          return;
        }
        if (item.state !== 'reviewing') throw stateError('item is not being reviewed', item, reviewNextHint(item.state), actor);
        this.requireCurrentWorker(actor, item, 'review');
        if (actor.kind === 'main' && item.reviewer !== actor.id) throw stateError('main must be the assigned reviewer', item, 'wait for the assigned reviewer or use op=release/reopen first', actor);
        this.requireIndependentReviewer(actor, item);
        const text = required(cmd.text, cmd.op === 'reject' ? 'reason' : 'evidence');
        if (cmd.op === 'approve' || cmd.op === 'accept') {
          this.db.query("UPDATE items SET state = 'done' WHERE id = ?").run(item.id);
          this.record('item', item.id, actor.id, `Approved: ${text}`, 'approve', item.attempt);
          return;
        }
        if (cmd.target !== 'same' && cmd.target !== 'pool') throw new Error('reject target must be same or pool');
        if (cmd.target === 'same') {
          if (!item.owner) throw new Error('there is no executor to resume');
          this.db.query("UPDATE bindings SET attempt = ? WHERE item = ? AND worker = ? AND role = 'execute' AND attempt = ?")
            .run(item.attempt + 1, item.id, item.owner, item.attempt);
          this.db.query("UPDATE items SET state = 'working', reviewer = NULL, attempt = ? WHERE id = ?")
            .run(item.attempt + 1, item.id);
        } else {
          this.db.query("UPDATE items SET state = 'unassigned', owner = NULL, reviewer = NULL WHERE id = ?").run(item.id);
        }
        this.record('item', item.id, actor.id, `Rejected to ${cmd.target}: ${text}`, 'reject', item.attempt);
        return;
      }
      case 'reopen': {
        this.requireManager(actor);
        const item = this.item(cmd.item);
        this.requireNoPendingSpawn(item.id);
        if (item.state !== 'awaiting_review' && item.state !== 'reviewing') {
          throw stateError('item cannot be reopened', item, reopenNextHint(item.state), actor);
        }
        const target = cmd.target ?? 'same';
        if (target !== 'same' && target !== 'pool') throw new Error('reopen target must be same or pool');
        const text = required(cmd.text, 'reason');
        if (target === 'same') {
          if (!item.owner) throw new Error('there is no executor to reopen');
          const nextAttempt = item.attempt + 1;
          if (item.owner !== 'main' && item.owner !== 'user') {
            const existing = this.bindingRowForWorker(item.owner);
            if (existing && existing.item !== item.id && this.isActiveBinding(existing, existing.worker)) {
              throw new Error('executor is currently assigned to another active item; use target="pool" instead');
            }
            if (existing && existing.item === item.id && existing.role === 'execute') {
              this.db.query('UPDATE bindings SET attempt = ? WHERE worker = ?').run(nextAttempt, existing.worker);
            } else {
              if (existing && existing.worker !== item.owner) {
                this.db.query('DELETE FROM bindings WHERE worker = ?').run(existing.worker);
              }
              this.db.query(
                "INSERT INTO bindings(worker,item,role,attempt,initial_attempt) VALUES(?,?,'execute',?,?) ON CONFLICT(worker) WHERE worker NOT IN ('main', 'user') DO UPDATE SET item=excluded.item, role='execute', attempt=excluded.attempt, initial_attempt=CASE WHEN bindings.item = excluded.item THEN MIN(bindings.initial_attempt, excluded.initial_attempt) ELSE excluded.initial_attempt END, director=CASE WHEN bindings.item = excluded.item THEN bindings.director ELSE NULL END",
              ).run(item.owner, item.id, nextAttempt, nextAttempt);
            }
          }
          this.db.query("UPDATE items SET state = 'working', reviewer = NULL, attempt = ? WHERE id = ?")
            .run(nextAttempt, item.id);
        } else {
          this.db.query("UPDATE items SET state = 'unassigned', owner = NULL, reviewer = NULL WHERE id = ?").run(item.id);
        }
        this.record('item', item.id, actor.id, `Reopened to ${target}: ${text}`, 'reopen', item.attempt);
        return;
      }
      case 'complete': {
        this.requireManager(actor);
        const item = this.item(cmd.item);
        this.requireNoPendingSpawn(item.id);
        if (item.state !== 'working' && item.state !== 'awaiting_review') {
          throw stateError('item cannot be completed directly', item, completeNextHint(item.state), actor);
        }
        const text = required(cmd.text, 'evidence');
        this.db.query("UPDATE items SET state = 'done', reviewer = NULL WHERE id = ?").run(item.id);
        this.record('item', item.id, actor.id, `Completed: ${text}`, 'complete', item.attempt);
        return;
      }
      case 'release': {
        this.requireManager(actor);
        const item = this.item(cmd.item);
        const text = required(cmd.text, 'reason');
        if (item.state === 'working') {
          this.db.query("UPDATE items SET state = 'unassigned', owner = NULL WHERE id = ?").run(item.id);
        } else if (item.state === 'reviewing') {
          this.db.query("UPDATE items SET state = 'awaiting_review', reviewer = NULL WHERE id = ?").run(item.id);
        } else throw stateError('item has no active assignment to release', item, 'only working or reviewing items can be released', actor);
        this.record('item', item.id, actor.id, `Released: ${text}`, 'release', item.attempt);
        return;
      }
      case 'cancel': {
        this.requireManager(actor);
        const item = this.item(cmd.item);
        this.requireNoPendingSpawn(item.id);
        if (item.state === 'done' || item.state === 'cancelled' || item.state === 'archived') {
          throw stateError('item is already closed', item, item.state === 'archived' ? 'no further transitions are allowed' : 'use op=archive to archive it', actor);
        }
        const text = required(cmd.text, 'reason');
        this.db.query("UPDATE items SET state = 'cancelled', owner = NULL, reviewer = NULL WHERE id = ?").run(item.id);
        this.db.query("DELETE FROM bindings WHERE item = ? AND worker NOT IN ('main', 'user')").run(item.id);
        this.record('item', item.id, actor.id, `Cancelled: ${text}`, 'cancel', item.attempt);
        return;
      }
      case 'archive': {
        this.requireManager(actor);
        const item = this.item(cmd.item);
        this.requireNoPendingSpawn(item.id);
        if (item.state === 'archived') throw stateError('item is already archived', item, 'no further transitions are allowed', actor);
        if (item.state !== 'done' && item.state !== 'cancelled') throw stateError('only done or cancelled items can be archived', item, archiveNextHint(item.state), actor);
        const note = cmd.text === undefined ? '' : required(cmd.text, 'reason');
        this.db.query("UPDATE items SET state = 'archived' WHERE id = ?").run(item.id);
        this.db.query("DELETE FROM bindings WHERE item = ? AND worker NOT IN ('main', 'user')").run(item.id);
        this.record('item', item.id, actor.id, note ? `Archived: ${note}` : 'Archived', 'archive', item.attempt);
        return;
      }
      case 'decide': {
        const title = required(cmd.title, 'title');
        const text = required(cmd.text, 'text');
        const items = this.decisionItems(cmd.items, actor);
        const id = `d-${crypto.randomUUID()}`;
        this.db.query('INSERT INTO decisions(id,title,text,items_json,revision,read,supersededBy) VALUES(?,?,?,?,1,0,NULL)')
          .run(id, title, text, JSON.stringify(items));
        this.record('decision', id, actor.id, `Decided: ${title}; ${text}; items: ${JSON.stringify(items)}`, 'decide');
        return;
      }
      case 'note_decision': {
        const decision = this.decision(cmd.decision);
        this.requireRevision(decision, cmd.revision);
        if (actor.kind === 'worker') this.decisionItems(JSON.parse(decision.items_json), actor);
        const text = required(cmd.text, 'text');
        this.db.query('UPDATE decisions SET revision = revision + 1, read = 0 WHERE id = ?').run(decision.id);
        this.record('decision', decision.id, actor.id, `Discussion note: ${text}`, 'note_decision');
        return;
      }
      case 'replace': {
        const decision = this.decision(cmd.decision);
        this.requireRevision(decision, cmd.revision);
        if (decision.supersededBy !== null) throw new Error('decision is already superseded');
        if (actor.kind === 'worker') this.decisionItems(JSON.parse(decision.items_json), actor);
        const title = required(cmd.title, 'title');
        const text = required(cmd.text, 'text');
        const items = this.decisionItems(cmd.items, actor);
        const id = `d-${crypto.randomUUID()}`;
        this.db.query('INSERT INTO decisions(id,title,text,items_json,revision,read,supersededBy) VALUES(?,?,?,?,?,0,NULL)')
          .run(id, title, text, JSON.stringify(items), decision.revision + 1);
        this.db.query('UPDATE decisions SET supersededBy = ?, revision = revision + 1 WHERE id = ?').run(id, decision.id);
        this.record('decision', decision.id, actor.id, `Superseded by ${id}`, 'replace');
        this.record('decision', id, actor.id, `Replaces ${decision.id}: ${title}; ${text}; items: ${JSON.stringify(items)}`, 'decide');
        return;
      }
      case 'read': {
        if (actor.kind !== 'user') throw new Error('only user may mark a decision read');
        const decision = this.decision(cmd.decision);
        this.requireRevision(decision, cmd.revision);
        if (!decision.read) {
          this.db.query('UPDATE decisions SET read = 1, revision = revision + 1 WHERE id = ?').run(decision.id);
          this.record('decision', decision.id, actor.id, 'Marked read', 'read');
        }
        return;
      }
      default:
        throw new Error('unknown board operation');
    }
  }

  receipt(worker: string, key: string, text: string, attempt?: number): void {
    required(worker, 'worker');
    required(key, 'receipt key');
    if (typeof text !== 'string') throw new Error('receipt text must be a string');
    if (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 1)) throw new Error('invalid receipt attempt');
    this.db.transaction(() => {
      const row = this.bindingRowForWorker(worker);
      if (!row) throw new Error('worker has no board binding');
      const prior = this.db.query('SELECT text, attempt FROM receipts WHERE worker = ? AND key = ?').get(row.worker, key) as { text: string; attempt: number } | null;
      if (prior) {
        if (prior.text !== text || (attempt !== undefined && prior.attempt !== attempt)) throw new Error('receipt key is already used');
        return;
      }
      const receiptAttempt = attempt ?? row.attempt;
      if (receiptAttempt < row.initial_attempt || receiptAttempt > row.attempt) throw new Error('receipt attempt is outside the worker binding');
      const item = this.item(row.item);
      const currentHolder = row.role === 'execute' ? item.owner : item.reviewer;
      const stale = receiptAttempt !== item.attempt || !currentHolder || !sameWorkerIdentity(currentHolder, row.worker);
      this.db.query('INSERT INTO receipts(worker,key,text,attempt) VALUES(?,?,?,?)').run(row.worker, key, text, receiptAttempt);
      this.db.query('INSERT INTO receipt_notices(worker,key) VALUES(?,?)').run(row.worker, key);
      this.record('item', item.id, row.worker, `${stale ? 'Stale return' : 'Return'} (attempt ${receiptAttempt}): ${text}`, 'receipt', receiptAttempt, stale);
    }).immediate();
  }

  private pendingReceiptRows(): ReceiptNotice[] {
    this.db.query(`DELETE FROM receipt_notices WHERE NOT EXISTS (
      SELECT 1 FROM receipts r JOIN bindings b ON b.worker = r.worker
      JOIN items i ON i.id = b.item
      WHERE r.worker = receipt_notices.worker AND r.key = receipt_notices.key
        AND r.attempt = b.attempt AND r.attempt = i.attempt
        AND ((b.role = 'execute' AND i.owner = b.worker AND i.state IN ('working', 'awaiting_review', 'reviewing', 'done'))
          OR (b.role = 'review' AND i.reviewer = b.worker AND i.state IN ('reviewing', 'done')))
    )`).run();
    return this.db.query(`SELECT n.worker, n.key, b.item, r.attempt
      FROM receipt_notices n JOIN receipts r ON r.worker = n.worker AND r.key = n.key
      JOIN bindings b ON b.worker = r.worker ORDER BY n.rowid LIMIT 100`).all() as ReceiptNotice[];
  }

  pendingReceiptNotices(): ReceiptNotice[] {
    return this.db.transaction(() => this.pendingReceiptRows()).immediate();
  }

  deliverReceiptNotices(deliver: (items: { item: string; attempt: number }[]) => void, selected?: readonly ReceiptNotice[]): boolean {
    return this.db.transaction(() => {
      const pending = this.pendingReceiptRows();
      const keys = selected && new Set(selected.map(({ worker, key }) => JSON.stringify([worker, key])));
      const rows = keys ? pending.filter(({ worker, key }) => keys.has(JSON.stringify([worker, key]))) : pending;
      if (!rows.length) return false;
      const items = [...new Map(rows.map(({ item, attempt }) => [item, { item, attempt }])).values()];
      deliver(items);
      const remove = this.db.query('DELETE FROM receipt_notices WHERE worker = ? AND key = ?');
      for (const row of rows) remove.run(row.worker, row.key);
      return pending.length === 100;
    }).immediate();
  }
}
