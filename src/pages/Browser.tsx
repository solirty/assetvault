import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  Layout,
  LayoutContent,
  LayoutFooter,
  LayoutHeader,
  LayoutPanel,
  VStack,
  HStack,
  StackItem,
} from '@astryxdesign/core/Layout';
import {Text, Heading} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Icon} from '@astryxdesign/core/Icon';
import {DropdownMenu} from '@astryxdesign/core/DropdownMenu';
import {AlertDialog} from '@astryxdesign/core/AlertDialog';
import {Banner} from '@astryxdesign/core/Banner';
import {EmptyState} from '@astryxdesign/core/EmptyState';
import {Breadcrumbs, BreadcrumbItem} from '@astryxdesign/core/Breadcrumbs';
import {useToast} from '@astryxdesign/core/Toast';
import {useClipboard} from '@astryxdesign/core/hooks';
import {
  Table,
  TableSelectionToolbar,
  useTableSelection,
  useTableSelectionState,
  useTableSortable,
  useTableSortableState,
  proportional,
  pixel,
} from '@astryxdesign/core/Table';
import type {TableColumn} from '@astryxdesign/core/Table';
import {VisuallyHidden} from '@astryxdesign/core/VisuallyHidden';
import {
  ArrowDownTrayIcon as DownloadIcon,
  ArrowTopRightOnSquareIcon as OpenIcon,
  ArrowUpTrayIcon as UploadIcon,
  ArrowPathIcon as RefreshIcon,
  ArrowsUpDownIcon as TransfersIcon,
  Cog6ToothIcon as SettingsIcon,
  ComputerDesktopIcon as ExplorerIcon,
  DocumentTextIcon as GoogleDocIcon,
  DocumentIcon as FileIcon,
  EllipsisHorizontalIcon as MoreHorizontalIcon,
  EyeIcon as PreviewIcon,
  FolderIcon,
  FolderPlusIcon,
  LinkIcon,
  ShareIcon,
  TrashIcon,
  UserCircleIcon,
} from '@heroicons/react/24/outline';
import {
  api,
  errorMessage,
  files,
  formatBytes,
  formatDate,
  googleTypeName,
  isActive,
  isNotSignedIn,
  plural,
  type CloudLocalUse,
  type CloudStatus,
  type DriveItem,
  type Listing,
  type Place,
  type Quota,
  type Snapshot,
  type TransferEvent,
} from '../api';
import PlacesPanel from '../components/PlacesPanel';
import PreviewDialog from '../components/PreviewDialog';
import ShareDialog from '../components/ShareDialog';
import RowThumb from '../components/RowThumb';
import {cancelThumbs, type ThumbSource} from '../viewers/thumbs';
import PromptDialog from '../components/PromptDialog';
import TransfersBar from '../components/TransfersBar';
import TransferManager from '../components/TransferManager';
import LocalMark from '../components/LocalMark';
import UpdateBanner from '../components/UpdateBanner';
import SettingsDialog from '../components/SettingsDialog';

const LAST_PLACE_KEY = 'assetvault.lastPlace';

interface Crumb {
  id: string;
  name: string;
}

interface Row extends Record<string, unknown> {
  id: string;
  kind: 'folder' | 'file';
  label: string;
  /** -1 for Google Docs, which have no size. */
  size: number;
  updated: string;
  item: DriveItem;
}

// Folders always come before files; within a group rows sort by the column.
const byKindThen =
  (f: (a: Row, b: Row) => number) =>
  (a: Row, b: Row): number =>
    a.kind !== b.kind ? (a.kind === 'folder' ? -1 : 1) : f(a, b);

const comparators = {
  label: byKindThen((a, b) => a.label.localeCompare(b.label, 'pl', {numeric: true})),
  size: byKindThen((a, b) => a.size - b.size),
  updated: byKindThen((a, b) => a.updated.localeCompare(b.updated)),
};

function toRows(listing: Listing | null): Row[] {
  return (listing?.items ?? []).map(item => ({
    id: item.id,
    kind: item.isFolder ? 'folder' : 'file',
    label: item.name,
    size: item.size ?? -1,
    updated: item.modifiedTime ?? '',
    item,
  }));
}

const projectPlace = (p: DriveItem): Place => ({kind: 'project', id: p.id, name: p.name});

const elements = (n: number) => plural(n, 'element', 'elementy', 'elementów');

interface Props {
  snapshot: Snapshot;
  onSnapshot: (s: Snapshot) => void;
  /** Signed out: show the OAuth client setup. */
  onEditSetup: () => void;
}

export default function Browser({snapshot, onSnapshot, onEditSetup}: Props) {
  const showToast = useToast();
  const {copy} = useClipboard();

  const [places, setPlaces] = useState<Place[]>([]);
  const [placesLoading, setPlacesLoading] = useState(true);
  const [placesError, setPlacesError] = useState<string | null>(null);
  const [quota, setQuota] = useState<Quota | null>(null);
  const [place, setPlace] = useState<Place | null>(null);
  /** Folders from the place's top level down to the one being viewed. */
  const [path, setPath] = useState<Crumb[]>([]);
  const [listing, setListing] = useState<Listing | null>(null);
  const [listingLoading, setListingLoading] = useState(false);
  const [listingError, setListingError] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [transfers, setTransfers] = useState<Map<number, TransferEvent>>(() => new Map());
  const [transfersPaused, setTransfersPaused] = useState(false);
  const [isTransfersOpen, setIsTransfersOpen] = useState(false);
  const [isNewFolderOpen, setIsNewFolderOpen] = useState(false);
  const [pendingTrash, setPendingTrash] = useState<DriveItem[] | null>(null);
  const [preview, setPreview] = useState<ThumbSource | null>(null);
  const [projects, setProjects] = useState<DriveItem[]>([]);
  const [cloud, setCloud] = useState<CloudStatus | null>(null);
  const [isMapping, setIsMapping] = useState(false);
  const [isRelocateOpen, setIsRelocateOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isNewProjectOpen, setIsNewProjectOpen] = useState(false);
  const [shareTarget, setShareTarget] = useState<DriveItem | null>(null);

  const placeRef = useRef(place);
  placeRef.current = place;
  const folderId = path.at(-1)?.id ?? null;
  // "Shared with me" is a view, not a folder: nothing can be added to its top level.
  const canAdd = folderId !== null && !(place?.kind === 'shared' && path.length === 1);

  // Errors that mean the session is gone send the user back to the sign-in screen.
  const handleError = useCallback(
    (e: unknown, show: (msg: string) => void) => {
      if (isNotSignedIn(e)) {
        void api.snapshot().then(onSnapshot);
        return;
      }
      show(errorMessage(e));
    },
    [onSnapshot],
  );

  const toastError = useCallback(
    (e: unknown) => handleError(e, msg => showToast({body: msg, type: 'error'})),
    [handleError, showToast],
  );

  const openPlace = useCallback((p: Place) => {
    setPlace(p);
    setPath([{id: p.id, name: p.name}]);
    localStorage.setItem(LAST_PLACE_KEY, p.id);
  }, []);

  // ---- Places and quota ----------------------------------------------------

  const loadQuota = useCallback(() => {
    api.quota().then(setQuota, () => setQuota(null));
  }, []);

  const loadPlaces = useCallback(async () => {
    setPlacesLoading(true);
    setPlacesError(null);
    try {
      const [list, projectList] = await Promise.all([api.places(), api.projects().catch(() => [] as DriveItem[])]);
      api.cloudStatus().then(setCloud, () => setCloud(null));
      setPlaces(list);
      setProjects(projectList);
      const all = [...projectList.map(projectPlace), ...list];
      const current = placeRef.current;
      if (!current || !all.some(p => p.id === current.id)) {
        const last = localStorage.getItem(LAST_PLACE_KEY);
        const next = all.find(p => p.id === last) ?? list[0];
        if (next) openPlace(next);
      }
    } catch (e) {
      handleError(e, setPlacesError);
    } finally {
      setPlacesLoading(false);
    }
  }, [handleError, openPlace]);

  useEffect(() => {
    void loadPlaces();
    loadQuota();
  }, [loadPlaces, loadQuota]);

  // ---- Listing -------------------------------------------------------------

  const listRequest = useRef(0);
  const loadListing = useCallback(async () => {
    if (!folderId) {
      setListing(null);
      return;
    }
    const request = ++listRequest.current;
    setListingLoading(true);
    setListingError(null);
    try {
      const result = await api.listFolder(folderId);
      if (request === listRequest.current) setListing(result);
    } catch (e) {
      if (request === listRequest.current) {
        setListing(null);
        handleError(e, setListingError);
      }
    } finally {
      if (request === listRequest.current) setListingLoading(false);
    }
  }, [folderId, handleError]);

  useEffect(() => {
    setSelectedKeys(new Set());
    cancelThumbs();
    void loadListing();
  }, [loadListing]);

  /**
   * Where a file lives, for the viewers: a root folder and the folder names below it, so a
   * model's relative texture paths map to Drive folders. Inside "Shared with me" the shared
   * folder itself is the root.
   */
  const sourceFor = (item: DriveItem): ThumbSource => {
    const rootIndex = place?.kind === 'shared' && path.length > 1 ? 1 : 0;
    return {item, rootId: path[rootIndex]?.id ?? 'root', folders: path.slice(rootIndex + 1).map(c => c.name)};
  };

  const currentProject = place?.kind === 'project' ? (projects.find(p => p.id === place.id) ?? null) : null;
  const currentMount = currentProject ? (cloud?.mounts.find(m => m.id === currentProject.targetId) ?? null) : null;

  // What of the mapped project takes space on this computer; refreshed when Explorer changes it.
  const [localUse, setLocalUse] = useState<CloudLocalUse | null>(null);
  const mountId = currentMount?.id ?? null;
  useEffect(() => {
    setLocalUse(null);
    if (!mountId) return;
    let isCurrent = true;
    const load = () => void api.cloudLocalUse(mountId).then(u => isCurrent && setLocalUse(u), () => {});
    load();
    const stop = api.onCloudLocal(load);
    window.addEventListener('focus', load);
    return () => {
      isCurrent = false;
      stop();
      window.removeEventListener('focus', load);
    };
  }, [mountId]);

  // ---- Projects in File Explorer ---------------------------------------------

  const mapProject = async (project: DriveItem) => {
    setIsMapping(true);
    try {
      const r = await api.cloudMount(project.targetId);
      setCloud(await api.cloudStatus());
      const notes = [
        r.skipped ? `${r.skipped} dokumentów Google pominięto (nie mają pliku).` : '',
        r.pending ? `${r.pending} elementów nie dało się teraz utworzyć.` : '',
      ].filter(Boolean);
      showToast({
        body: `Projekt ${project.name} jest w Eksploratorze: ${r.files} ${plural(r.files, 'plik', 'pliki', 'plików')}, pobierają się dopiero przy otwarciu. To, co tam zapiszesz lub dodasz, samo trafi na Dysk. Dopóki projekt jest zmapowany, AssetVault działa w tle (ikona w zasobniku). ${notes.join(' ')}`.trim(),
      });
    } catch (e) {
      toastError(e);
    } finally {
      setIsMapping(false);
    }
  };

  const remapProject = async (project: DriveItem) => {
    setIsMapping(true);
    try {
      const r = await api.cloudRepair(project.targetId);
      setCloud(await api.cloudStatus());
      const notes = [
        r.added ? `Dodano ${r.added} ${plural(r.added, 'brakujący element', 'brakujące elementy', 'brakujących elementów')}.` : '',
        r.swept ? `Usunięto ${r.swept} ${plural(r.swept, 'zbędną zaślepkę', 'zbędne zaślepki', 'zbędnych zaślepek')}.` : '',
        r.pending ? `${r.pending} ${plural(r.pending, 'element czeka', 'elementy czekają', 'elementów czeka')} na wysłanie albo nie dało się ich teraz utworzyć.` : '',
      ].filter(Boolean);
      showToast({
        body: `Projekt ${project.name} jest zmapowany od nowa: ${r.files} ${plural(r.files, 'plik', 'pliki', 'plików')}. ${notes.join(' ') || 'Wszystko zgadza się z Dyskiem.'}`,
      });
    } catch (e) {
      toastError(e);
    } finally {
      setIsMapping(false);
    }
  };

  const relocate = async () => {
    setIsRelocateOpen(false);
    setIsMapping(true);
    try {
      const r = await api.cloudRelocate();
      if (!r) return;
      setCloud(await api.cloudStatus());
      showToast({
        body:
          r.root === r.oldRoot
            ? `Projekty już są w ${r.root}.`
            : `Projekty są teraz w ${r.root}.${r.left ? ` W ${r.oldRoot} zostały pliki spoza Dysku (${r.left}); przenieś je sam albo usuń.` : ''}`,
      });
    } catch (e) {
      toastError(e);
    } finally {
      setIsMapping(false);
    }
  };

  const unmapProject = async (project: DriveItem) => {
    try {
      const {left} = await api.cloudUnmount(project.targetId);
      setCloud(await api.cloudStatus());
      showToast({
        body: left
          ? `Odłączono ${project.name}. Zostało ${left} ${plural(left, 'element', 'elementy', 'elementów')}: pliki otwarte w programie albo zapisane tam poza Dyskiem.`
          : `Odłączono ${project.name} z Eksploratora. Pliki na Dysku zostały bez zmian.`,
      });
    } catch (e) {
      toastError(e);
    }
  };

  const openFolder = (item: DriveItem) => setPath(p => [...p, {id: item.targetId, name: item.name}]);

  // ---- Transfers -----------------------------------------------------------

  const refreshTimer = useRef<number | undefined>(undefined);
  const currentFolder = useRef(folderId);
  currentFolder.current = folderId;
  const loadListingRef = useRef(loadListing);
  loadListingRef.current = loadListing;

  // The main process keeps the list (Explorer uploads too); events keep it current from there.
  const reloadTransfers = useCallback(() => {
    void api.transfers().then(
      ({items, paused}) => {
        setTransfers(new Map(items.map(t => [t.id, t])));
        setTransfersPaused(paused);
      },
      () => {},
    );
  }, []);
  useEffect(reloadTransfers, [reloadTransfers]);

  useEffect(() => {
    return api.onTransfer(payload => {
      setTransfers(prev => new Map(prev).set(payload.id, payload));
      // Show finished uploads in the folder being viewed (debounced for many files).
      if (payload.kind === 'upload' && payload.state === 'done') {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = window.setTimeout(() => {
          if (payload.folderId === currentFolder.current) void loadListingRef.current();
          loadQuota();
        }, 600);
      }
    });
  }, [loadQuota]);

  const startUpload = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      if (!folderId || !canAdd) {
        showToast({body: 'Otwórz folder na Moim dysku albo na dysku współdzielonym, aby wysłać do niego pliki.'});
        return;
      }
      try {
        await api.upload(folderId, paths);
      } catch (e) {
        toastError(e);
      }
    },
    [folderId, canAdd, showToast, toastError],
  );

  // Files and folders dropped onto the window are uploaded to the current folder.
  const startUploadRef = useRef(startUpload);
  startUploadRef.current = startUpload;
  useEffect(() => {
    // Without preventDefault the window would navigate to the dropped file.
    const onDragOver = (e: DragEvent) => e.preventDefault();
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      const paths = [...(e.dataTransfer?.files ?? [])].map(f => api.pathForFile(f)).filter(Boolean);
      void startUploadRef.current(paths);
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  const pickAndUpload = async (directory: boolean) => {
    try {
      await startUpload(await (directory ? api.pickFolders() : api.pickFiles()));
    } catch (e) {
      toastError(e);
    }
  };

  const download = async (ids: string[]) => {
    const dest = await api.pickDestination().catch(() => null);
    if (!dest) return;
    try {
      const {count, skipped} = await api.download(ids, dest);
      const skippedNote = skipped > 0 ? ` Pominięto ${elements(skipped)}: skróty w folderach i pliki Google bez wersji do pobrania (np. Formularze).` : '';
      showToast({body: count === 0 ? `Nie ma plików do pobrania.${skippedNote}` : `Pobieranie: ${files(count)}.${skippedNote}`});
    } catch (e) {
      toastError(e);
    }
  };

  const openInBrowser = (item: DriveItem) => {
    if (item.webViewLink) void api.openExternal(item.webViewLink).catch(toastError);
  };

  const copyLink = (item: DriveItem) => {
    if (!item.webViewLink) return;
    void copy(item.webViewLink).then(ok => showToast({body: ok ? 'Skopiowano link' : 'Nie udało się skopiować'}));
  };

  // ---- Trash ---------------------------------------------------------------

  const confirmTrash = async () => {
    if (!pendingTrash) return;
    const items = pendingTrash;
    setPendingTrash(null);
    try {
      const count = await api.trash(items.map(i => i.id));
      showToast({body: `Przeniesiono do kosza: ${elements(count)}`});
    } catch (e) {
      toastError(e);
    }
    setSelectedKeys(new Set());
    void loadListing();
    loadQuota();
  };

  const trashTitle = !pendingTrash
    ? ''
    : pendingTrash.length === 1
      ? `Przenieść „${pendingTrash[0].name}” do kosza?`
      : `Przenieść do kosza ${elements(pendingTrash.length)}?`;
  const trashHasFolders = pendingTrash?.some(i => i.isFolder && !i.isShortcut) ?? false;

  // ---- Table ---------------------------------------------------------------

  const rows = useMemo(() => toRows(listing), [listing]);
  const rowById = useMemo(() => new Map(rows.map(r => [r.id, r.item])), [rows]);
  const selectedItems = () => [...selectedKeys].map(k => rowById.get(k)).filter((i): i is DriveItem => i !== undefined);

  const {sortedData, sortConfig} = useTableSortableState<Row>({
    data: rows,
    defaultSort: [{sortKey: 'label', direction: 'ascending'}],
    comparators,
  });
  const sortablePlugin = useTableSortable<Row>(sortConfig);
  const {selectionConfig, selectionState} = useTableSelectionState<Row>({
    data: rows,
    idKey: 'id',
    selectedKeys,
    setSelectedKeys,
  });
  const selectionPlugin = useTableSelection<Row>({...selectionConfig, getRowLabel: row => row.label});

  const columns: TableColumn<Row>[] = [
    {
      key: 'label',
      header: 'Nazwa',
      width: proportional(1),
      sortable: true,
      renderCell: row => (
        <HStack gap={2} vAlign="center">
          <RowThumb
            source={sourceFor(row.item)}
            icon={row.kind === 'folder' ? FolderIcon : googleTypeName(row.item.mimeType) ? GoogleDocIcon : FileIcon}
            color={row.kind === 'folder' ? 'accent' : 'secondary'}
          />
          <Button
            label={row.label}
            variant="ghost"
            size="sm"
            onClick={() => (row.kind === 'folder' ? openFolder(row.item) : setPreview(sourceFor(row.item)))}
          />
          <LocalMark id={row.id} isFolder={row.kind === 'folder'} use={localUse} />
        </HStack>
      ),
    },
    {
      key: 'size',
      header: 'Rozmiar',
      width: pixel(176),
      sortable: true,
      renderCell: row => (
        <Text type="body" color="secondary" hasTabularNumbers>
          {row.kind === 'folder' ? '' : row.size >= 0 ? formatBytes(row.size) : (googleTypeName(row.item.mimeType) ?? '')}
        </Text>
      ),
    },
    {
      key: 'updated',
      header: 'Zmodyfikowano',
      width: pixel(176),
      sortable: true,
      renderCell: row => (
        <Text type="supporting" color="secondary">
          {formatDate(row.updated || null)}
        </Text>
      ),
    },
    {
      key: 'actions',
      header: <VisuallyHidden>Akcje</VisuallyHidden>,
      width: pixel(56),
      renderCell: row => (
        <DropdownMenu
          button={{
            label: `Akcje: ${row.label}`,
            variant: 'ghost',
            size: 'sm',
            icon: <Icon icon={MoreHorizontalIcon} size="sm" />,
            isIconOnly: true,
          }}
          hasChevron={false}
          alignment="end"
          items={[
            row.kind === 'folder'
              ? {label: 'Otwórz', icon: FolderIcon, onClick: () => openFolder(row.item)}
              : {label: 'Podgląd', icon: PreviewIcon, onClick: () => setPreview(sourceFor(row.item))},
            {label: 'Pobierz', icon: DownloadIcon, onClick: () => void download([row.id])},
            ...(row.item.webViewLink
              ? [
                  {label: 'Otwórz w przeglądarce', icon: OpenIcon, onClick: () => openInBrowser(row.item)},
                  {label: 'Kopiuj link', icon: LinkIcon, onClick: () => copyLink(row.item)},
                ]
              : []),
            {type: 'divider' as const},
            {label: 'Przenieś do kosza', icon: TrashIcon, variant: 'destructive' as const, onClick: () => setPendingTrash([row.item])},
          ]}
        />
      ),
    },
  ];

  const allTransfers = [...transfers.values()];
  const runningCount = allTransfers.filter(isActive).length;
  const current = path.at(-1);

  return (
    <>
      <Layout
        height="fill"
        start={
          <LayoutPanel hasDivider padding={4} width={260} label="Miejsca">
            <PlacesPanel
              places={places}
              projects={projects.map(projectPlace)}
              onNewProject={() => setIsNewProjectOpen(true)}
              quota={quota}
              selected={place?.id ?? null}
              isLoading={placesLoading}
              error={placesError}
              onSelect={openPlace}
              onRefresh={() => {
                void loadPlaces();
                loadQuota();
              }}
            />
          </LayoutPanel>
        }
        header={
          <LayoutHeader hasDivider padding={4}>
            <VStack gap={3}>
              <UpdateBanner />
              <HStack wrap="wrap" gap={3} vAlign="center">
                <StackItem size="fill">
                  <Heading level={1}>{current?.name ?? 'AssetVault'}</Heading>
                </StackItem>
                {currentProject && cloud?.isSupported && !currentMount && (
                  <Button
                    label="Pokaż w Eksploratorze"
                    variant="secondary"
                    icon={<Icon icon={ExplorerIcon} />}
                    isLoading={isMapping}
                    tooltip="Pliki projektu pojawią się w Eksploratorze jak w OneDrive. Nie zajmują miejsca, dopóki ich nie otworzysz, a zapisane tam zmiany same trafiają na Dysk."
                    onClick={() => void mapProject(currentProject)}
                  />
                )}
                {currentMount && localUse && localUse.count > 0 && (
                  <Text type="supporting" color="secondary" hasTabularNumbers>
                    {`Na tym komputerze: ${formatBytes(localUse.bytes)} (${files(localUse.count)})`}
                  </Text>
                )}
                {currentProject && currentMount && (
                  <DropdownMenu
                    button={{label: 'W Eksploratorze', variant: 'secondary', icon: <Icon icon={ExplorerIcon} />}}
                    alignment="end"
                    items={[
                      {label: 'Otwórz folder', onClick: () => void api.cloudOpen(currentMount.id).catch(toastError)},
                      {label: 'Zmapuj ponownie (napraw)', onClick: () => void remapProject(currentProject)},
                      {label: 'Odłącz z Eksploratora', onClick: () => void unmapProject(currentProject)},
                    ]}
                  />
                )}
                {currentProject?.canShare && (
                  <Button label="Udostępnij" variant="secondary" icon={<Icon icon={ShareIcon} />} onClick={() => setShareTarget(currentProject)} />
                )}
                <Button
                  label={runningCount > 0 ? `Transfery (${runningCount})` : 'Transfery'}
                  variant="ghost"
                  icon={<Icon icon={TransfersIcon} />}
                  tooltip="Wysyłane i pobierane pliki: postęp, wstrzymywanie, ponawianie"
                  onClick={() => setIsTransfersOpen(true)}
                />
                <Button
                  label="Ustawienia"
                  variant="ghost"
                  isIconOnly
                  icon={<Icon icon={SettingsIcon} />}
                  tooltip="Ustawienia i aktualizacje"
                  onClick={() => setIsSettingsOpen(true)}
                />
                <DropdownMenu
                  button={{
                    label: snapshot.email ?? 'Konto',
                    variant: 'ghost',
                    icon: <Icon icon={UserCircleIcon} />,
                  }}
                  alignment="end"
                  items={[
                    {label: 'Ustawienia', onClick: () => setIsSettingsOpen(true)},
                    {
                      label: 'Wyloguj',
                      onClick: () => void api.signOut().then(onSnapshot, toastError),
                    },
                  ]}
                />
              </HStack>
              {path.length > 1 && (
                <Breadcrumbs>
                  {path.map((c, i) => (
                    <BreadcrumbItem key={`${c.id}-${i}`} onClick={() => setPath(p => p.slice(0, i + 1))} isCurrent={i === path.length - 1}>
                      {c.name}
                    </BreadcrumbItem>
                  ))}
                </Breadcrumbs>
              )}
              {folderId &&
                (selectionState.hasSelection ? (
                  <TableSelectionToolbar
                    selection={selectionState}
                    startContent={
                      <>
                        <Button
                          label="Pobierz"
                          variant="ghost"
                          icon={<Icon icon={DownloadIcon} />}
                          onClick={() => void download([...selectionState.selectedKeys])}
                        />
                        <Button
                          label="Przenieś do kosza"
                          variant="ghost"
                          icon={<Icon icon={TrashIcon} />}
                          onClick={() => setPendingTrash(selectedItems())}
                        />
                      </>
                    }
                  />
                ) : (
                  <HStack gap={2} wrap="wrap" vAlign="center">
                    <Button
                      label="Wyślij pliki"
                      variant="primary"
                      icon={<Icon icon={UploadIcon} />}
                      isDisabled={!canAdd}
                      onClick={() => void pickAndUpload(false)}
                    />
                    <Button label="Wyślij folder" variant="secondary" isDisabled={!canAdd} onClick={() => void pickAndUpload(true)} />
                    <Button
                      label="Nowy folder"
                      variant="secondary"
                      icon={<Icon icon={FolderPlusIcon} />}
                      isDisabled={!canAdd}
                      onClick={() => setIsNewFolderOpen(true)}
                    />
                    <Button
                      label="Odśwież"
                      variant="ghost"
                      icon={<Icon icon={RefreshIcon} />}
                      isLoading={listingLoading}
                      onClick={() => void loadListing()}
                    />
                    <StackItem size="fill">
                      <Text type="supporting" color="secondary" justify="end">
                        {listing ? `${elements(listing.items.length)}${canAdd ? ' · przeciągnij pliki tutaj, aby je wysłać' : ''}` : ''}
                      </Text>
                    </StackItem>
                  </HStack>
                ))}
            </VStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent role="main" padding={0}>
            {!folderId ? (
              <EmptyState title="Wczytywanie Dysku Google…" />
            ) : (
              <VStack gap={0}>
                {listingError && (
                  <VStack padding={4}>
                    <Banner status="error" title="Nie udało się wczytać folderu" description={listingError} />
                  </VStack>
                )}
                {listing?.truncated && (
                  <VStack padding={4}>
                    <Banner status="info" title="Pokazano pierwsze 5000 elementów tego folderu." />
                  </VStack>
                )}
                <Table<Row>
                  data={sortedData}
                  columns={columns}
                  idKey="id"
                  density="balanced"
                  dividers="rows"
                  textOverflow="truncate"
                  hasHover
                  plugins={{selection: selectionPlugin, sortable: sortablePlugin}}
                  emptyState={
                    listingLoading ? (
                      <EmptyState isCompact title="Wczytywanie…" />
                    ) : (
                      <EmptyState
                        isCompact
                        title="Pusty folder"
                        description={canAdd ? 'Przeciągnij tu pliki albo użyj przycisku Wyślij pliki.' : undefined}
                      />
                    )
                  }
                />
              </VStack>
            )}
          </LayoutContent>
        }
        footer={
          allTransfers.length > 0 ? (
            <LayoutFooter hasDivider padding={4}>
              <TransfersBar
                transfers={allTransfers}
                paused={transfersPaused}
                onOpenManager={() => setIsTransfersOpen(true)}
                onClearFinished={() => void api.clearFinishedTransfers().catch(toastError).finally(reloadTransfers)}
              />
            </LayoutFooter>
          ) : undefined
        }
      />

      <TransferManager
        isOpen={isTransfersOpen}
        onClose={() => setIsTransfersOpen(false)}
        transfers={allTransfers}
        paused={transfersPaused}
        onChanged={reloadTransfers}
        onError={toastError}
      />

      <SettingsDialog
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        email={snapshot.email}
        cloud={cloud}
        onSignOut={() => void api.signOut().then(onSnapshot, toastError)}
        onChangeClient={() =>
          void api.signOut().then(s => {
            onSnapshot(s);
            onEditSetup();
          }, toastError)
        }
        onRelocate={() => {
          setIsSettingsOpen(false);
          setIsRelocateOpen(true);
        }}
        onError={toastError}
      />

      <AlertDialog
        isOpen={isRelocateOpen}
        onOpenChange={setIsRelocateOpen}
        title="Miejsce projektów w Eksploratorze"
        description={`Teraz: ${cloud?.root ?? ''}. Wybierz folder (np. na dysku D:), w którym powstanie folder AssetVault. ${
          cloud?.mounts.length
            ? 'Zmapowane projekty przeniosą się tam; pobrane pliki zwolnią miejsce i pobiorą się ponownie, gdy je otworzysz.'
            : 'Tam pojawią się projekty, które pokażesz w Eksploratorze.'
        } Dysk musi być NTFS.`}
        actionLabel="Wybierz folder…"
        onAction={() => void relocate()}
      />

      <AlertDialog
        isOpen={pendingTrash !== null}
        onOpenChange={isOpen => !isOpen && setPendingTrash(null)}
        title={trashTitle}
        description={`${trashHasFolders ? 'Foldery trafią do kosza z całą zawartością. ' : ''}Możesz je przywrócić z kosza na drive.google.com przez 30 dni.`}
        actionLabel="Przenieś do kosza"
        onAction={() => void confirmTrash()}
      />

      <PromptDialog
        isOpen={isNewFolderOpen}
        title="Nowy folder"
        subtitle={current ? `w folderze ${current.name}` : undefined}
        label="Nazwa folderu"
        actionLabel="Utwórz"
        onClose={() => setIsNewFolderOpen(false)}
        onSubmit={async name => {
          if (!folderId) return;
          await api.createFolder(folderId, name);
          void loadListing();
        }}
      />

      <PromptDialog
        isOpen={isNewProjectOpen}
        title="Nowy projekt"
        subtitle="Na Twoim dysku powstanie folder z podfolderami: Modele, Animacje, Tekstury, Dźwięki, Muzyka, Grafika i Dokumenty."
        label="Nazwa projektu"
        actionLabel="Utwórz projekt"
        onClose={() => setIsNewProjectOpen(false)}
        onSubmit={async name => {
          const project = await api.createProject(name);
          setProjects(list => [...list, project].sort((a, b) => a.name.localeCompare(b.name, 'pl')));
          openPlace(projectPlace(project));
          showToast({body: `Utworzono projekt ${project.name}. Udostępnij go zespołowi przyciskiem Udostępnij.`});
        }}
      />

      <ShareDialog project={shareTarget} onClose={() => setShareTarget(null)} />

      <PreviewDialog
        source={preview}
        onClose={() => setPreview(null)}
        onDownload={item => void download([item.id])}
        onOpenInBrowser={openInBrowser}
      />
    </>
  );
}
