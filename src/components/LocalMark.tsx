import {Icon} from '@astryxdesign/core/Icon';
import {Tooltip} from '@astryxdesign/core/Tooltip';
import {CheckCircleIcon as LocalIcon} from '@heroicons/react/24/outline';
import {CheckCircleIcon as PinnedIcon} from '@heroicons/react/24/solid';
import {files, formatBytes, type CloudLocalUse} from '../api';

const FREE_HINT = 'Miejsce zwolnisz w Eksploratorze: prawy przycisk na pliku lub folderze → Zwolnij miejsce.';

interface Props {
  /** Drive id of the file or folder in the list. */
  id: string;
  isFolder: boolean;
  use: CloudLocalUse | null;
}

/**
 * Marks a file of a mapped project that takes space on this computer (like Explorer's green
 * tick: outline when downloaded, filled when kept here always), or a folder with such files.
 */
export default function LocalMark({id, isFolder, use}: Props) {
  if (!use) return null;
  if (isFolder) {
    const folder = use.folders[id];
    if (!folder) return null;
    const label = `Na tym komputerze: ${files(folder.count)} z tego folderu, ${formatBytes(folder.bytes)}`;
    return (
      <Tooltip content={`${label}. ${FREE_HINT}`}>
        <Icon icon={LocalIcon} color="success" size="sm" label={label} />
      </Tooltip>
    );
  }
  const file = use.files[id];
  if (!file) return null;
  const isPinned = file.state === 'pinned';
  const label = isPinned
    ? `Zawsze na tym komputerze, zajmuje ${formatBytes(file.bytes)}`
    : `Pobrany na ten komputer, zajmuje ${formatBytes(file.bytes)}`;
  const hint = isPinned
    ? 'Ustawiono w Eksploratorze „Zawsze przechowuj na tym urządzeniu”; tam też to zmienisz.'
    : FREE_HINT;
  return (
    <Tooltip content={`${label}. ${hint}`}>
      <Icon icon={isPinned ? PinnedIcon : LocalIcon} color="success" size="sm" label={label} />
    </Tooltip>
  );
}
