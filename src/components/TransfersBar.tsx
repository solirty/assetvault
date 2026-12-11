import {VStack, HStack, StackItem} from '@astryxdesign/core/Layout';
import {Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Icon} from '@astryxdesign/core/Icon';
import {ProgressBar} from '@astryxdesign/core/ProgressBar';
import {List, ListItem} from '@astryxdesign/core/List';
import {XMarkIcon, ArrowUpTrayIcon, ArrowDownTrayIcon, FolderIcon} from '@heroicons/react/24/outline';
import {useEffect, useMemo, useRef, useState} from 'react';
import {api, baseName, files, formatBytes, type TransferEvent} from '../api';
import {ProgressTracker, formatCounts, formatEstimate} from '../progress';
import {transferRows} from '../transferRows';
import {folderProgress, folderStatus, transferStatus} from './TransferManager';

const MAX_ROWS = 4;

interface Props {
  transfers: TransferEvent[];
  paused: boolean;
  onOpenManager: () => void;
  onClearFinished: () => void;
}

export default function TransfersBar({transfers, paused, onOpenManager, onClearFinished}: Props) {
  const active = transfers.filter(t => t.state === 'queued' || t.state === 'running');
  const failed = transfers.filter(t => t.state === 'error');
  const tracker = useRef<ProgressTracker | null>(null);
  tracker.current ??= new ProgressTracker();
  for (const t of transfers) tracker.current.update(t);
  // Re-render every second while busy, so the estimate moves even when no progress arrives.
  const [tick, setTick] = useState(0);
  const isBusy = active.length > 0;
  useEffect(() => {
    if (!isBusy) return;
    const timer = setInterval(() => setTick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [isBusy]);
  const summary = tracker.current.summary();
  // A folder is one row: active first, then failed, then the most recent finished ones.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- tick: folder speeds are measured up to now
  const shown = useMemo(() => transferRows(transfers).slice(0, MAX_ROWS), [transfers, tick]);

  return (
    <VStack gap={2}>
      <HStack gap={3} vAlign="center">
        <StackItem size="fill">
          <Text type="label">
            {active.length > 0
              ? `${formatCounts(summary)} · ${formatBytes(summary.done)} z ${formatBytes(summary.total)} · ${paused ? 'wstrzymano' : formatEstimate(summary)}`
              : failed.length > 0
                ? `Nieudane: ${files(failed.length)}`
                : 'Transfery zakończone'}
          </Text>
        </StackItem>
        {active.length < transfers.length && (
          <Button label="Wyczyść zakończone" variant="ghost" size="sm" onClick={onClearFinished} />
        )}
        <Button label={`Wszystkie transfery (${transfers.length})`} variant="secondary" size="sm" onClick={onOpenManager} />
      </HStack>
      {active.length > 1 && (
        <ProgressBar label="Postęp wszystkich transferów" isLabelHidden value={summary.done} max={Math.max(summary.total, 1)} />
      )}
      <List density="compact" edge="flush">
        {shown.map(r => {
          if (r.type === 'folder') {
            const {value, max} = folderProgress(r);
            return (
              <ListItem
                key={r.key}
                itemKey={r.key}
                startContent={<Icon icon={FolderIcon} size="sm" />}
                label={r.name}
                description={
                  <VStack gap={1}>
                    {r.active > 0 && <ProgressBar label={`Postęp folderu ${r.name}`} isLabelHidden value={value} max={max} />}
                    <Text type="supporting" color="secondary" maxLines={2}>
                      {folderStatus(r, paused)}
                    </Text>
                  </VStack>
                }
                endContent={
                  r.active > 0 ? (
                    <Button
                      label={`Przerwij folder ${r.name}`}
                      variant="ghost"
                      size="sm"
                      isIconOnly
                      icon={<Icon icon={XMarkIcon} size="sm" />}
                      onClick={() => void api.cancelTransferGroup(r.id)}
                    />
                  ) : undefined
                }
              />
            );
          }
          const t = r.t;
          return (
            <ListItem
              key={r.key}
              itemKey={r.key}
              startContent={<Icon icon={t.kind === 'upload' ? ArrowUpTrayIcon : ArrowDownTrayIcon} size="sm" />}
              label={baseName(t.name)}
              description={
                <VStack gap={1}>
                  {t.state === 'running' && (
                    <ProgressBar
                      label={`Postęp: ${baseName(t.name)}`}
                      isLabelHidden
                      value={t.bytes}
                      max={Math.max(t.total, 1)}
                      isIndeterminate={t.total === 0}
                    />
                  )}
                  <Text type="supporting" color="secondary" maxLines={2}>
                    {transferStatus(t, paused)}
                  </Text>
                </VStack>
              }
              endContent={
                t.state === 'queued' || t.state === 'running' ? (
                  <Button
                    label={`Przerwij ${baseName(t.name)}`}
                    variant="ghost"
                    size="sm"
                    isIconOnly
                    icon={<Icon icon={XMarkIcon} size="sm" />}
                    onClick={() => void api.cancelTransfer(t.id)}
                  />
                ) : undefined
              }
            />
          );
        })}
      </List>
    </VStack>
  );
}
