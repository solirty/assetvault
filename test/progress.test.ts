import {describe, expect, it} from 'vitest';
import {ProgressTracker, formatCounts, formatEstimate, formatTimeLeft} from '../src/progress';
import {rowCategory, transferRows, type FolderRow} from '../src/transferRows';
import type {TransferEvent} from '../src/api';

const MB = 1024 * 1024;

describe('transfer progress', () => {
  it('counts files each way and estimates the time left from recent speed', () => {
    const p = new ProgressTracker();
    p.update({id: 1, kind: 'upload', state: 'running', bytes: 0, total: 10 * MB}, 0);
    p.update({id: 2, kind: 'upload', state: 'queued', bytes: 0, total: 10 * MB}, 0);
    p.update({id: 3, kind: 'download', state: 'queued', bytes: 0, total: 5 * MB}, 0);
    expect(p.summary(1000)).toMatchObject({uploads: 2, downloads: 1, remaining: 25 * MB, secondsLeft: null});

    // 1 MB/s for 4 s: 21 MB left, about 21 s.
    p.update({id: 1, kind: 'upload', state: 'running', bytes: 4 * MB, total: 10 * MB}, 4000);
    const s = p.summary(4000);
    expect(s.remaining).toBe(21 * MB);
    expect(s.secondsLeft).toBeCloseTo(21, 5);

    // The same final event twice counts once; finished files leave the count.
    p.update({id: 1, kind: 'upload', state: 'done', bytes: 10 * MB, total: 10 * MB}, 6000);
    p.update({id: 1, kind: 'upload', state: 'done', bytes: 10 * MB, total: 10 * MB}, 6000);
    const after = p.summary(6000);
    expect(after).toMatchObject({uploads: 1, downloads: 1, remaining: 15 * MB});
    expect(after.secondsLeft).toBeCloseTo(9, 5); // 10 MB in 6 s

    // A stall makes the estimate grow rather than freeze.
    expect(p.summary(12_000).secondsLeft!).toBeGreaterThan(after.secondsLeft!);

    // Nothing left: the next batch is measured afresh.
    p.update({id: 2, kind: 'upload', state: 'cancelled', bytes: 0, total: 10 * MB}, 13_000);
    p.update({id: 3, kind: 'download', state: 'error', bytes: 0, total: 5 * MB}, 13_000);
    expect(p.summary(13_000)).toMatchObject({uploads: 0, downloads: 0, remaining: 0, secondsLeft: null});
    p.update({id: 4, kind: 'upload', state: 'running', bytes: 0, total: MB}, 60_000);
    expect(p.summary(61_000).secondsLeft).toBeNull();
  });

  it('says it in Polish', () => {
    expect(formatCounts({uploads: 5, downloads: 2})).toBe('Do wysłania: 5 plików · do pobrania: 2 pliki');
    expect(formatCounts({uploads: 1, downloads: 0})).toBe('Do wysłania: 1 plik');
    expect(formatCounts({uploads: 0, downloads: 22})).toBe('Do pobrania: 22 pliki');
    expect(formatTimeLeft(30)).toBe('mniej niż minuta');
    expect(formatTimeLeft(185)).toBe('ok. 3 min');
    expect(formatTimeLeft(4800)).toBe('ok. 1 godz. 20 min');
    expect(formatTimeLeft(7200)).toBe('ok. 2 godz.');
    expect(formatEstimate({secondsLeft: null})).toBe('liczę, ile to potrwa…');
    expect(formatEstimate({secondsLeft: 185})).toBe('zostało ok. 3 min');
  });
});

describe('transfer manager rows', () => {
  const g = {id: 7, name: 'Paczka', path: 'C:\\Paczka'};
  const ev = (id: number, over: Partial<TransferEvent>): TransferEvent => ({
    id,
    kind: 'upload',
    folderId: null,
    name: `Paczka/${id}.png`,
    bytes: 0,
    total: MB,
    state: 'queued',
    error: null,
    origin: 'app',
    path: `C:\\Paczka\\${id}.png`,
    startedAt: null,
    finishedAt: null,
    speed: null,
    canRetry: false,
    group: g,
    ...over,
  });

  it('makes one row per folder with its counts, bytes and time left', () => {
    const list = [
      ev(1, {state: 'done', bytes: MB, startedAt: 0, finishedAt: 2000}),
      ev(2, {state: 'running', bytes: MB / 2, startedAt: 1000}),
      ev(3, {state: 'queued'}),
      ev(4, {state: 'error', error: 'x', canRetry: true, finishedAt: 3000}),
      {...ev(5, {state: 'done', bytes: 10, total: 10, finishedAt: 1000}), group: null, name: 'solo.txt'},
    ];
    const rows = transferRows(list, 6000);
    expect(rows.map(r => r.key)).toEqual(['g7', 't5']); // the running folder first
    const folder = rows[0] as FolderRow;
    expect(folder).toMatchObject({files: 4, done: 1, failed: 1, active: 2, bytes: 1.5 * MB, total: 4 * MB, state: 'running', canRetry: true});
    // 1.5 MB in 6 s: 0.25 MB/s, 2.5 MB left: 10 s.
    expect(folder.speed).toBeCloseTo(0.25 * MB, 5);
    expect(folder.secondsLeft).toBeCloseTo(10, 5);
    expect(rowCategory(folder)).toBe('active');
  });

  it('ends a folder as failed when a file failed, otherwise done', () => {
    const failed = transferRows([ev(1, {state: 'done', bytes: MB}), ev(2, {state: 'error'})])[0] as FolderRow;
    expect(failed).toMatchObject({state: 'error', speed: null, secondsLeft: null});
    expect(rowCategory(failed)).toBe('failed');
    const done = transferRows([ev(1, {state: 'done', bytes: MB}), ev(2, {state: 'cancelled'})])[0] as FolderRow;
    expect(done).toMatchObject({state: 'done', cancelled: 1});
    expect(transferRows([ev(1, {state: 'cancelled'})])[0]).toMatchObject({state: 'cancelled'});
  });
});
