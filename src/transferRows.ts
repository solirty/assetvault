/**
 * Rows of the transfer manager: a folder sent or fetched together is one row with the totals of
 * its files; a file on its own is a row of its own. No DOM here.
 */
import type {TransferEvent, TransferState} from './api';

export interface FolderRow {
  type: 'folder';
  key: string;
  id: number;
  name: string;
  path: string;
  kind: 'upload' | 'download';
  origin: 'app' | 'explorer';
  items: TransferEvent[];
  files: number;
  /** Files sent or fetched, failed, cancelled, and still queued or running. */
  done: number;
  failed: number;
  cancelled: number;
  active: number;
  /** Bytes moved so far, of all the folder's files. */
  bytes: number;
  total: number;
  /** Average since the folder started, while something of it runs; null before it is known. */
  speed: number | null;
  secondsLeft: number | null;
  state: TransferState;
  canRetry: boolean;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface FileRow {
  type: 'file';
  key: string;
  t: TransferEvent;
  state: TransferState;
}

export type TransferRow = FolderRow | FileRow;

/** No speed before the folder has run this long. */
const MIN_SPAN_MS = 3_000;

const activeState = (s: TransferState) => s === 'queued' || s === 'running';

/** What a row is about, for the manager's filter. */
export function rowCategory(row: TransferRow): 'active' | 'failed' | 'finished' {
  if (activeState(row.state)) return 'active';
  return row.state === 'error' ? 'failed' : 'finished';
}

function folderRow(items: TransferEvent[], now: number): FolderRow {
  const g = items[0]!.group!;
  let done = 0;
  let failed = 0;
  let cancelled = 0;
  let running = 0;
  let queued = 0;
  let bytes = 0;
  let total = 0;
  let startedAt: number | null = null;
  let finishedAt: number | null = null;
  for (const t of items) {
    total += t.total;
    if (t.state === 'done') {
      done++;
      bytes += Math.max(t.bytes, t.total);
    } else if (t.state === 'running') {
      running++;
      bytes += t.total > 0 ? Math.min(t.bytes, t.total) : t.bytes;
    } else if (t.state === 'queued') queued++;
    else if (t.state === 'error') failed++;
    else cancelled++;
    if (t.startedAt !== null) startedAt = startedAt === null ? t.startedAt : Math.min(startedAt, t.startedAt);
    if (t.finishedAt !== null) finishedAt = finishedAt === null ? t.finishedAt : Math.max(finishedAt, t.finishedAt);
  }
  const active = running + queued;
  const state: TransferState =
    running > 0 ? 'running' : queued > 0 ? 'queued' : failed > 0 ? 'error' : cancelled === items.length ? 'cancelled' : 'done';
  let speed: number | null = null;
  let secondsLeft: number | null = null;
  if (active > 0 && startedAt !== null && now - startedAt >= MIN_SPAN_MS && bytes > 0) {
    speed = bytes / ((now - startedAt) / 1000);
    secondsLeft = Math.max(0, total - bytes) / speed;
  }
  return {
    type: 'folder',
    key: `g${g.id}`,
    id: g.id,
    name: g.name,
    path: g.path,
    kind: items[0]!.kind,
    origin: items[0]!.origin,
    items,
    files: items.length,
    done,
    failed,
    cancelled,
    active,
    bytes,
    total,
    speed,
    secondsLeft,
    state,
    canRetry: items.some(t => t.canRetry),
    startedAt,
    finishedAt: active > 0 ? null : finishedAt,
  };
}

const RANK: Record<TransferState, number> = {running: 0, queued: 1, error: 2, cancelled: 3, done: 3};

/** Folders and lone files: running first, then queued, failed, and the finished ones newest first. */
export function transferRows(list: TransferEvent[], now = Date.now()): TransferRow[] {
  const byGroup = new Map<number, TransferEvent[]>();
  const rows: TransferRow[] = [];
  for (const t of list) {
    if (!t.group) {
      rows.push({type: 'file', key: `t${t.id}`, t, state: t.state});
      continue;
    }
    const members = byGroup.get(t.group.id);
    if (members) members.push(t);
    else byGroup.set(t.group.id, [t]);
  }
  for (const items of byGroup.values()) {
    items.sort((a, b) => a.id - b.id);
    rows.push(folderRow(items, now));
  }
  const firstId = (r: TransferRow) => (r.type === 'file' ? r.t.id : r.items[0]!.id);
  const ended = (r: TransferRow) => (r.type === 'file' ? r.t.finishedAt : r.finishedAt) ?? firstId(r);
  return rows.sort((a, b) => {
    const rank = RANK[a.state] - RANK[b.state];
    if (rank !== 0) return rank;
    return activeState(a.state) ? firstId(a) - firstId(b) : ended(b) - ended(a);
  });
}
