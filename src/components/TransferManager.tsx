import {useEffect, useMemo, useRef, useState} from 'react';
import {Dialog, DialogHeader} from '@astryxdesign/core/Dialog';
import {Layout, LayoutContent, LayoutFooter, HStack, VStack, StackItem} from '@astryxdesign/core/Layout';
import {Button} from '@astryxdesign/core/Button';
import {Text} from '@astryxdesign/core/Text';
import {Icon} from '@astryxdesign/core/Icon';
import {Badge} from '@astryxdesign/core/Badge';
import {Banner} from '@astryxdesign/core/Banner';
import {EmptyState} from '@astryxdesign/core/EmptyState';
import {ProgressBar} from '@astryxdesign/core/ProgressBar';
import {DropdownMenu} from '@astryxdesign/core/DropdownMenu';
import {SegmentedControl, SegmentedControlItem} from '@astryxdesign/core/SegmentedControl';
import {List, ListItem} from '@astryxdesign/core/List';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowUpTrayIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisHorizontalIcon,
  FolderIcon,
  PauseIcon,
  PlayIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import {api, baseName, files, formatBytes, isActive, type TransferEvent} from '../api';
import {ProgressTracker, formatCounts, formatEstimate, formatTimeLeft} from '../progress';
import {rowCategory, transferRows, type FolderRow, type TransferRow} from '../transferRows';

/** Rows drawn at most; the counts above the list still cover everything. */
const MAX_ROWS = 300;
/** Files listed under an opened folder at most. */
const MAX_FOLDER_FILES = 200;

type Filter = 'all' | 'active' | 'failed' | 'finished';
type Act = (work: () => Promise<unknown>) => Promise<void>;

const time = (ms: number) => new Date(ms).toLocaleTimeString('pl-PL', {hour: '2-digit', minute: '2-digit'});
const perSecond = (bytes: number) => `${formatBytes(bytes)}/s`;

/** One line about where a transfer is: "W kolejce", "3 MB z 10 MB · 1,2 MB/s", "Wysłano o 12:31"… */
export function transferStatus(t: TransferEvent, paused: boolean): string {
  switch (t.state) {
    case 'queued':
      return paused ? 'Wstrzymano (w kolejce)' : 'W kolejce';
    case 'running': {
      const amount = t.total > 0 ? `${formatBytes(t.bytes)} z ${formatBytes(t.total)}` : `${formatBytes(t.bytes)} (eksport z Google)`;
      if (paused) return `${amount} · wstrzymano`;
      return t.speed ? `${amount} · ${perSecond(t.speed)}` : amount;
    }
    case 'done': {
      const what = `${t.kind === 'upload' ? 'Wysłano' : 'Pobrano'} ${formatBytes(t.bytes)}`;
      const took = t.startedAt && t.finishedAt ? (t.finishedAt - t.startedAt) / 1000 : 0;
      const avg = took >= 1 && t.bytes > 0 ? ` · średnio ${perSecond(t.bytes / took)}` : '';
      return `${what}${t.finishedAt ? ` o ${time(t.finishedAt)}` : ''}${avg}`;
    }
    case 'cancelled':
      return 'Przerwano';
    case 'error':
      return t.error ?? 'Błąd';
  }
}

/** "12 z 25 plików · 3 MB z 8 MB · 1,2 MB/s · zostało ok. 2 min", or how the folder ended. */
export function folderStatus(r: FolderRow, paused: boolean): string {
  if (r.active > 0) {
    const pace = paused
      ? 'wstrzymano'
      : r.speed !== null && r.secondsLeft !== null
        ? `${perSecond(r.speed)} · zostało ${formatTimeLeft(r.secondsLeft)}`
        : r.state === 'queued'
          ? 'w kolejce'
          : null;
    const amount = r.total > 0 ? `${formatBytes(r.bytes)} z ${formatBytes(r.total)}` : formatBytes(r.bytes);
    return [`${r.done} z ${files(r.files)}`, amount, pace].filter(Boolean).join(' · ');
  }
  const verb = r.kind === 'upload' ? 'Wysłano' : 'Pobrano';
  const count = r.done === r.files ? files(r.files) : `${r.done} z ${files(r.files)}`;
  const parts = [`${verb} ${count} (${formatBytes(r.bytes)})${r.finishedAt ? ` o ${time(r.finishedAt)}` : ''}`];
  if (r.failed) parts.push(`nieudane: ${r.failed}`);
  if (r.cancelled) parts.push(`przerwane: ${r.cancelled}`);
  return parts.join(' · ');
}

/** Progress of a folder for a bar: bytes, or files when sizes are unknown (Google exports). */
export const folderProgress = (r: FolderRow) => (r.total > 0 ? {value: r.bytes, max: r.total} : {value: r.done, max: Math.max(r.files, 1)});

interface Props {
  isOpen: boolean;
  onClose: () => void;
  transfers: TransferEvent[];
  paused: boolean;
  /** Something changed that events do not carry (retried, cleared, paused): load the list again. */
  onChanged: () => void;
  onError: (e: unknown) => void;
}

/**
 * Every upload and download of this session, the ones from Explorer too. A folder sent or
 * fetched together is one row with its own progress, and opens into its files. Pause and
 * resume, cancel, retry, and opening the files.
 */
export default function TransferManager({isOpen, onClose, transfers, paused, onChanged, onError}: Props) {
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<Set<number>>(() => new Set());

  const tracker = useRef<ProgressTracker | null>(null);
  tracker.current ??= new ProgressTracker();
  for (const t of transfers) tracker.current.update(t);
  const active = transfers.filter(isActive);
  // Re-render every second while busy, so estimates move even when no progress arrives.
  const [tick, setTick] = useState(0);
  const isBusy = isOpen && active.length > 0;
  useEffect(() => {
    if (!isBusy) return;
    const timer = setInterval(() => setTick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [isBusy]);
  const summary = tracker.current.summary();

  // eslint-disable-next-line react-hooks/exhaustive-deps -- tick: folder speeds are measured up to now
  const rows = useMemo(() => transferRows(transfers), [transfers, tick]);
  const counts = useMemo(() => {
    const c = {all: rows.length, active: 0, failed: 0, finished: 0, retryable: 0};
    for (const r of rows) c[rowCategory(r)]++;
    c.retryable = transfers.filter(t => t.state === 'error' && t.canRetry).length;
    return c;
  }, [rows, transfers]);
  const shown = filter === 'all' ? rows : rows.filter(r => rowCategory(r) === filter);

  const act: Act = async work => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const toggle = (id: number) =>
    setOpened(prev => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const headline =
    active.length > 0
      ? `${formatCounts(summary)} · ${formatBytes(summary.done)} z ${formatBytes(summary.total)}`
      : transfers.length > 0
        ? 'Nic się teraz nie przesyła.'
        : 'Tu pojawią się pliki wysyłane i pobierane.';
  const pace = paused ? 'Wstrzymano' : summary.speed ? `${perSecond(summary.speed)} · ${formatEstimate(summary)}` : formatEstimate(summary);

  return (
    <Dialog isOpen={isOpen} onOpenChange={open => !open && onClose()} width="min(94vw, 760px)" maxHeight="88dvh">
      <Layout
        header={
          <DialogHeader
            title="Transfery"
            subtitle={active.length > 0 ? `${headline} · ${pace}` : headline}
            onOpenChange={() => onClose()}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={4}>
              {active.length > 0 && (
                <ProgressBar
                  label="Postęp wszystkich transferów"
                  isLabelHidden
                  hasValueLabel
                  variant={paused ? 'neutral' : 'accent'}
                  value={summary.done}
                  max={Math.max(summary.total, 1)}
                />
              )}
              {paused && (
                <Banner
                  status="info"
                  title="Transfery są wstrzymane"
                  description="Nowe nie ruszają, a duże pliki stoją w miejscu, w którym je zatrzymano. Małe pliki, które już szły, zostały dokończone."
                />
              )}
              <HStack gap={2} wrap="wrap" vAlign="center">
                <SegmentedControl label="Pokaż" size="sm" value={filter} onChange={v => setFilter(v as Filter)}>
                  <SegmentedControlItem value="all" label={`Wszystkie (${counts.all})`} />
                  <SegmentedControlItem value="active" label={`W toku (${counts.active})`} />
                  <SegmentedControlItem value="failed" label={`Nieudane (${counts.failed})`} />
                  <SegmentedControlItem value="finished" label={`Zakończone (${counts.finished})`} />
                </SegmentedControl>
                <StackItem size="fill" />
                {(paused || active.length > 0) && (
                  <Button
                    label={paused ? 'Wznów' : 'Wstrzymaj'}
                    variant="secondary"
                    size="sm"
                    icon={<Icon icon={paused ? PlayIcon : PauseIcon} size="sm" />}
                    isDisabled={busy}
                    onClick={() => void act(() => api.setTransfersPaused(!paused))}
                  />
                )}
                {counts.retryable > 0 && (
                  <Button
                    label="Ponów nieudane"
                    variant="secondary"
                    size="sm"
                    icon={<Icon icon={ArrowPathIcon} size="sm" />}
                    isDisabled={busy}
                    onClick={() => void act(() => api.retryFailedTransfers())}
                  />
                )}
                {active.length > 0 && (
                  <Button label="Przerwij wszystkie" variant="ghost" size="sm" isDisabled={busy} onClick={() => void act(() => api.cancelAllTransfers())} />
                )}
                {counts.failed + counts.finished > 0 && (
                  <Button label="Wyczyść zakończone" variant="ghost" size="sm" isDisabled={busy} onClick={() => void act(() => api.clearFinishedTransfers())} />
                )}
              </HStack>

              {shown.length === 0 ? (
                <EmptyState
                  isCompact
                  icon={<Icon icon={ArrowUpTrayIcon} />}
                  title={transfers.length === 0 ? 'Brak transferów' : 'Nic tu nie pasuje'}
                  description={
                    transfers.length === 0
                      ? 'Wysłane i pobrane pliki, także te zapisane w projektach w Eksploratorze, będą widoczne tutaj do zamknięcia aplikacji.'
                      : 'Wybierz inny widok powyżej.'
                  }
                />
              ) : (
                <List density="compact" edge="flush" hasDividers>
                  {shown.slice(0, MAX_ROWS).map((r: TransferRow) =>
                    r.type === 'folder' ? (
                      <FolderItem key={r.key} r={r} paused={paused} isOpen={opened.has(r.id)} onToggle={() => toggle(r.id)} onAct={act} />
                    ) : (
                      <TransferItem key={r.key} t={r.t} paused={paused} onAct={act} />
                    ),
                  )}
                </List>
              )}
              {shown.length > MAX_ROWS && (
                <Text type="supporting" color="secondary">
                  {`Pokazano ${MAX_ROWS} z ${shown.length} pozycji.`}
                </Text>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack vAlign="center" gap={3}>
              <StackItem size="fill">
                <Text type="supporting" color="secondary">
                  Lista obejmuje transfery od uruchomienia aplikacji.
                </Text>
              </StackItem>
              <Button label="Zamknij" variant="secondary" onClick={onClose} />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}

function FolderItem({r, paused, isOpen, onToggle, onAct}: {r: FolderRow; paused: boolean; isOpen: boolean; onToggle: () => void; onAct: Act}) {
  const {value, max} = folderProgress(r);
  const where = r.kind === 'upload' ? `Z: ${r.path}` : `Do: ${r.path}`;
  return (
    <ListItem
      itemKey={r.key}
      align="first-line"
      startContent={<Icon icon={FolderIcon} size="sm" />}
      label={
        <HStack gap={2} vAlign="center">
          <Text type="label" maxLines={1}>
            {r.name}
          </Text>
          <Icon icon={r.kind === 'upload' ? ArrowUpTrayIcon : ArrowDownTrayIcon} size="sm" />
          {r.failed > 0 && <Badge variant="error" label={`Nieudane: ${r.failed}`} />}
          {r.origin === 'explorer' && <Badge label="Eksplorator" />}
        </HStack>
      }
      description={
        <VStack gap={1}>
          {r.active > 0 && (
            <ProgressBar label={`Postęp folderu ${r.name}`} isLabelHidden variant={paused ? 'neutral' : 'accent'} value={value} max={max} />
          )}
          <Text type="supporting" color="secondary" maxLines={2}>
            {folderStatus(r, paused)}
          </Text>
          <Text type="supporting" color="secondary" maxLines={1}>
            {where}
          </Text>
          {isOpen && (
            <List density="compact" edge="flush" hasDividers>
              {r.items.slice(0, MAX_FOLDER_FILES).map(t => (
                <TransferItem key={t.id} t={t} paused={paused} onAct={onAct} isInFolder />
              ))}
            </List>
          )}
          {isOpen && r.items.length > MAX_FOLDER_FILES && (
            <Text type="supporting" color="secondary">{`Pokazano ${MAX_FOLDER_FILES} z ${files(r.items.length)}.`}</Text>
          )}
        </VStack>
      }
      endContent={
        <HStack gap={1} vAlign="center">
          <Button
            label={isOpen ? `Zwiń ${r.name}` : `Pokaż pliki: ${r.name}`}
            variant="ghost"
            size="sm"
            isIconOnly
            icon={<Icon icon={isOpen ? ChevronDownIcon : ChevronRightIcon} size="sm" />}
            onClick={onToggle}
          />
          {r.active > 0 && (
            <Button
              label={`Przerwij folder ${r.name}`}
              variant="ghost"
              size="sm"
              isIconOnly
              icon={<Icon icon={XMarkIcon} size="sm" />}
              onClick={() => void onAct(() => api.cancelTransferGroup(r.id))}
            />
          )}
          {r.canRetry && (
            <Button
              label={`Ponów nieudane z ${r.name}`}
              variant="ghost"
              size="sm"
              isIconOnly
              icon={<Icon icon={ArrowPathIcon} size="sm" />}
              onClick={() => void onAct(() => api.retryTransferGroup(r.id))}
            />
          )}
          <DropdownMenu
            button={{label: `Więcej: ${r.name}`, variant: 'ghost', size: 'sm', icon: <Icon icon={EllipsisHorizontalIcon} size="sm" />, isIconOnly: true}}
            hasChevron={false}
            alignment="end"
            items={[{label: 'Otwórz folder', onClick: () => void onAct(() => api.openTransferGroup(r.id))}]}
          />
        </HStack>
      }
    />
  );
}

function TransferItem({t, paused, onAct, isInFolder = false}: {t: TransferEvent; paused: boolean; onAct: Act; isInFolder?: boolean}) {
  // Inside a folder the path from the folder is enough; on its own the full local path helps.
  const name = isInFolder ? t.name : baseName(t.name);
  const where = t.kind === 'upload' ? `Z: ${t.path}` : `Do: ${t.path}`;
  const menu = [
    {label: 'Pokaż w folderze', onClick: () => void onAct(() => api.openTransfer(t.id, true))},
    ...(t.kind === 'download' && t.state === 'done' ? [{label: 'Otwórz plik', onClick: () => void onAct(() => api.openTransfer(t.id, false))}] : []),
  ];
  return (
    <ListItem
      itemKey={t.id}
      align="first-line"
      startContent={<Icon icon={t.kind === 'upload' ? ArrowUpTrayIcon : ArrowDownTrayIcon} size="sm" />}
      label={
        <HStack gap={2} vAlign="center">
          <Text type="label" maxLines={1}>
            {name}
          </Text>
          {t.state === 'error' && <Badge variant="error" label="Nieudane" />}
          {!isInFolder && t.origin === 'explorer' && <Badge label="Eksplorator" />}
        </HStack>
      }
      description={
        <VStack gap={1}>
          {t.state === 'running' && (
            <ProgressBar
              label={`Postęp: ${name}`}
              isLabelHidden
              variant={paused ? 'neutral' : 'accent'}
              value={t.bytes}
              max={Math.max(t.total, 1)}
              isIndeterminate={t.total === 0 && !paused}
            />
          )}
          <Text type="supporting" color="secondary" maxLines={2}>
            {transferStatus(t, paused)}
          </Text>
          {!isInFolder && (
            <Text type="supporting" color="secondary" maxLines={1}>
              {where}
            </Text>
          )}
        </VStack>
      }
      endContent={
        <HStack gap={1} vAlign="center">
          {isActive(t) && (
            <Button
              label={`Przerwij ${name}`}
              variant="ghost"
              size="sm"
              isIconOnly
              icon={<Icon icon={XMarkIcon} size="sm" />}
              onClick={() => void onAct(() => api.cancelTransfer(t.id))}
            />
          )}
          {t.canRetry && (
            <Button
              label={`Ponów ${name}`}
              variant="ghost"
              size="sm"
              isIconOnly
              icon={<Icon icon={ArrowPathIcon} size="sm" />}
              onClick={() => void onAct(() => api.retryTransfer(t.id))}
            />
          )}
          <DropdownMenu
            button={{label: `Więcej: ${name}`, variant: 'ghost', size: 'sm', icon: <Icon icon={EllipsisHorizontalIcon} size="sm" />, isIconOnly: true}}
            hasChevron={false}
            alignment="end"
            items={menu}
          />
        </HStack>
      }
    />
  );
}
