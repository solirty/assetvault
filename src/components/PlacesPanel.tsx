import {VStack, HStack, StackItem} from '@astryxdesign/core/Layout';
import {Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Icon} from '@astryxdesign/core/Icon';
import {List, ListItem} from '@astryxdesign/core/List';
import {Banner} from '@astryxdesign/core/Banner';
import {Spinner} from '@astryxdesign/core/Spinner';
import {ProgressBar} from '@astryxdesign/core/ProgressBar';
import {ArrowPathIcon, CircleStackIcon, CubeIcon, PlusIcon, ServerStackIcon, UsersIcon} from '@heroicons/react/24/outline';
import {formatBytes, type Place, type Quota} from '../api';

interface Props {
  places: Place[];
  projects: Place[];
  quota: Quota | null;
  selected: string | null;
  isLoading: boolean;
  error: string | null;
  onSelect: (place: Place) => void;
  onRefresh: () => void;
  onNewProject: () => void;
}

const ICONS = {my: CircleStackIcon, shared: UsersIcon, drive: ServerStackIcon, project: CubeIcon};

function PlaceList({places, selected, onSelect}: Pick<Props, 'places' | 'selected' | 'onSelect'>) {
  return (
    <List density="compact" edge="flush">
      {places.map(p => (
        <ListItem
          key={p.id}
          itemKey={p.id}
          startContent={<Icon icon={ICONS[p.kind]} size="sm" />}
          label={p.name}
          isSelected={p.id === selected}
          onClick={() => onSelect(p)}
        />
      ))}
    </List>
  );
}

export default function PlacesPanel({places, projects, quota, selected, isLoading, error, onSelect, onRefresh, onNewProject}: Props) {
  const own = places.filter(p => p.kind !== 'drive');
  const drives = places.filter(p => p.kind === 'drive');

  return (
    <VStack gap={4} height="100%">
      <HStack gap={2} vAlign="center">
        <StackItem size="fill">
          <Text type="label">AssetVault</Text>
        </StackItem>
        <Button
          label="Odśwież"
          variant="ghost"
          size="sm"
          isIconOnly
          icon={<Icon icon={ArrowPathIcon} size="sm" />}
          onClick={onRefresh}
        />
      </HStack>

      {error && <Banner status="error" title={error} />}
      {isLoading && places.length === 0 && <Spinner label="Wczytywanie" />}

      <VStack gap={2}>
        <HStack gap={2} vAlign="center">
          <StackItem size="fill">
            <Text type="supporting" color="secondary">
              Projekty
            </Text>
          </StackItem>
          <Button
            label="Nowy projekt"
            variant="ghost"
            size="sm"
            isIconOnly
            tooltip="Nowy projekt z folderami na modele, animacje, tekstury, dźwięki, muzykę, grafikę i dokumenty"
            icon={<Icon icon={PlusIcon} size="sm" />}
            onClick={onNewProject}
          />
        </HStack>
        {projects.length > 0 ? (
          <PlaceList places={projects} selected={selected} onSelect={onSelect} />
        ) : (
          !isLoading && (
            <Button label="Utwórz pierwszy projekt" variant="secondary" size="sm" icon={<Icon icon={PlusIcon} size="sm" />} onClick={onNewProject} />
          )
        )}
      </VStack>

      <VStack gap={2}>
        <Text type="supporting" color="secondary">
          Dysk Google
        </Text>
        <PlaceList places={own} selected={selected} onSelect={onSelect} />
      </VStack>

      {drives.length > 0 && (
        <VStack gap={2}>
          <Text type="supporting" color="secondary">
            Dyski współdzielone
          </Text>
          <PlaceList places={drives} selected={selected} onSelect={onSelect} />
        </VStack>
      )}

      <StackItem size="fill" />

      {quota && (
        <VStack gap={2}>
          {quota.limit !== null && (
            <ProgressBar label="Zajęte miejsce" isLabelHidden value={quota.usage} max={Math.max(quota.limit, 1)} />
          )}
          <Text type="supporting" color="secondary">
            {quota.limit !== null
              ? `Użyto ${formatBytes(quota.usage)} z ${formatBytes(quota.limit)}`
              : `Użyto ${formatBytes(quota.usage)}`}
          </Text>
        </VStack>
      )}
    </VStack>
  );
}
