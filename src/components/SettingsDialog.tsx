import {useCallback, useEffect, useState} from 'react';
import {Dialog, DialogHeader} from '@astryxdesign/core/Dialog';
import {Layout, LayoutContent, LayoutFooter, HStack, VStack, StackItem} from '@astryxdesign/core/Layout';
import {Button} from '@astryxdesign/core/Button';
import {Text} from '@astryxdesign/core/Text';
import {List, ListItem} from '@astryxdesign/core/List';
import {Switch} from '@astryxdesign/core/Switch';
import {ProgressBar} from '@astryxdesign/core/ProgressBar';
import {Spinner} from '@astryxdesign/core/Spinner';
import {useToast} from '@astryxdesign/core/Toast';
import {api, files, formatBytes, type AppSettings, type CloudStatus, type UpdateStatus} from '../api';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  email: string | null;
  cloud: CloudStatus | null;
  onSignOut: () => void;
  /** Signs out and opens the OAuth client setup. */
  onChangeClient: () => void;
  /** Asks to move the folder of mapped projects (the dialog lives in the page). */
  onRelocate: () => void;
  onError: (e: unknown) => void;
}

const time = (ms: number) => new Date(ms).toLocaleString('pl-PL', {day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'});

/** One line about updates: what is happening, or when the last check found nothing newer. */
function updateLine(u: UpdateStatus): string {
  switch (u.state) {
    case 'off':
      return 'Aktualizacje działają w zainstalowanej aplikacji, nie w wersji deweloperskiej.';
    case 'checking':
      return 'Sprawdzanie…';
    case 'downloading':
      return `Pobieranie wersji ${u.version ?? ''}${u.percent !== null ? ` (${u.percent}%)` : ''}…`;
    case 'ready':
      return `Wersja ${u.version ?? ''} jest pobrana. Zainstaluje się po ponownym uruchomieniu.`;
    case 'error':
      return u.error ?? 'Nie udało się sprawdzić aktualizacji.';
    case 'idle':
      return u.checkedAt ? `Masz najnowszą wersję. Sprawdzono ${time(u.checkedAt)}.` : 'Aplikacja sprawdza aktualizacje przy starcie i co 4 godziny.';
  }
}

/** Updates, account, start with Windows, the Explorer folder, the preview cache. */
export default function SettingsDialog({isOpen, onClose, email, cloud, onSignOut, onChangeClient, onRelocate, onError}: Props) {
  const showToast = useToast();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState<'login' | 'cache' | 'install' | null>(null);

  const load = useCallback(() => {
    api.settings().then(setSettings, onError);
    api.updateStatus().then(setUpdate, onError);
  }, [onError]);

  useEffect(() => {
    if (isOpen) load();
  }, [isOpen, load]);
  useEffect(() => api.onUpdate(setUpdate), []);

  const checkNow = () => {
    api.checkForUpdates().then(setUpdate, onError);
  };

  const setOpenAtLogin = async (value: boolean) => {
    setBusy('login');
    try {
      const now = await api.setOpenAtLogin(value);
      setSettings(s => (s ? {...s, openAtLogin: now} : s));
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  };

  const clearCache = async () => {
    setBusy('cache');
    try {
      const freed = await api.clearCache();
      showToast({body: freed > 0 ? `Zwolniono ${formatBytes(freed)}.` : 'Pamięć podglądów była już pusta.'});
      load();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  };

  const checking = update?.state === 'checking' || update?.state === 'downloading';

  return (
    <Dialog isOpen={isOpen} onOpenChange={open => !open && onClose()} width="min(94vw, 640px)" maxHeight="88dvh">
      <Layout
        header={<DialogHeader title="Ustawienia" subtitle={settings ? `AssetVault ${settings.version}` : undefined} onOpenChange={() => onClose()} />}
        content={
          <LayoutContent>
            {!settings || !update ? (
              <VStack padding={6} hAlign="center">
                <Spinner label="Wczytywanie ustawień" />
              </VStack>
            ) : (
              <VStack gap={6}>
                <List header={<Text type="label">Aktualizacje</Text>} hasDividers>
                  <ListItem
                    itemKey="version"
                    label={`Wersja ${settings.version}`}
                    description={
                      <VStack gap={2}>
                        <Text type="supporting" color="secondary">
                          {updateLine(update)}
                        </Text>
                        {update.state === 'downloading' && (
                          <ProgressBar label="Pobieranie aktualizacji" isLabelHidden value={update.percent ?? 0} max={100} />
                        )}
                      </VStack>
                    }
                    endContent={
                      update.state === 'ready' ? (
                        <Button
                          label="Uruchom ponownie"
                          variant="primary"
                          size="sm"
                          isLoading={busy === 'install'}
                          onClick={() => {
                            setBusy('install');
                            api.installUpdate().catch(e => {
                              setBusy(null);
                              onError(e);
                            });
                          }}
                        />
                      ) : (
                        <Button
                          label="Sprawdź aktualizacje"
                          variant="secondary"
                          size="sm"
                          isLoading={checking}
                          isDisabled={update.state === 'off'}
                          onClick={checkNow}
                        />
                      )
                    }
                  />
                  <ListItem
                    itemKey="notes"
                    label="Lista zmian"
                    description={<Text type="supporting" color="secondary">Wszystkie wydania z opisami na GitHubie.</Text>}
                    endContent={<Button label="Otwórz" variant="ghost" size="sm" onClick={() => void api.openExternal(settings.releasesUrl).catch(onError)} />}
                  />
                </List>

                <List header={<Text type="label">Konto Google</Text>} hasDividers>
                  <ListItem
                    itemKey="account"
                    label={email ?? 'Zalogowano'}
                    description={<Text type="supporting" color="secondary">Aplikacja widzi to, co to konto ma na Dysku Google.</Text>}
                    endContent={<Button label="Wyloguj" variant="secondary" size="sm" onClick={onSignOut} />}
                  />
                  <ListItem
                    itemKey="client"
                    label="Klient OAuth"
                    description={
                      <Text type="supporting" color="secondary">
                        Projekt Google Cloud, przez który aplikacja loguje się do Dysku. Zmiana wyloguje Cię z tego konta.
                      </Text>
                    }
                    endContent={<Button label="Zmień…" variant="ghost" size="sm" onClick={onChangeClient} />}
                  />
                </List>

                <List header={<Text type="label">Uruchamianie</Text>} hasDividers>
                  <ListItem
                    itemKey="login"
                    label={
                      <Switch
                        label="Uruchamiaj razem z Windows"
                        description={
                          settings.canOpenAtLogin
                            ? 'AssetVault startuje schowany w zasobniku, więc projekty w Eksploratorze działają od razu po zalogowaniu.'
                            : 'Dostępne w zainstalowanej aplikacji.'
                        }
                        value={settings.openAtLogin}
                        isDisabled={!settings.canOpenAtLogin}
                        isLoading={busy === 'login'}
                        onChange={value => void setOpenAtLogin(value)}
                      />
                    }
                  />
                </List>

                {cloud?.isSupported && (
                  <List header={<Text type="label">Projekty w Eksploratorze</Text>} hasDividers>
                    <ListItem
                      itemKey="root"
                      label="Folder projektów"
                      description={
                        <Text type="supporting" color="secondary" maxLines={2}>
                          {cloud.root}
                        </Text>
                      }
                      endContent={
                        <HStack gap={1}>
                          <Button label="Otwórz" variant="ghost" size="sm" onClick={() => void api.cloudOpenRoot().catch(onError)} />
                          <Button label="Zmień…" variant="ghost" size="sm" onClick={onRelocate} />
                        </HStack>
                      }
                    />
                  </List>
                )}

                <List header={<Text type="label">Na tym komputerze</Text>} hasDividers>
                  <ListItem
                    itemKey="cache"
                    label="Pobrane podglądy"
                    description={
                      <Text type="supporting" color="secondary">
                        {settings.cache.files > 0
                          ? `${files(settings.cache.files)}, ${formatBytes(settings.cache.bytes)}. Najstarsze znikają same powyżej 5 GB; otwarte ponownie pobiorą się z Dysku.`
                          : 'Pusto. Otwierane modele, grafiki i dźwięki zapisują się tu, żeby drugi raz otwierały się od razu.'}
                      </Text>
                    }
                    endContent={
                      <Button
                        label="Wyczyść"
                        variant="ghost"
                        size="sm"
                        isLoading={busy === 'cache'}
                        isDisabled={settings.cache.files === 0}
                        onClick={() => void clearCache()}
                      />
                    }
                  />
                  <ListItem
                    itemKey="data"
                    label="Folder ustawień"
                    description={
                      <Text type="supporting" color="secondary" maxLines={2}>
                        {settings.dataDir}
                      </Text>
                    }
                    endContent={<Button label="Otwórz" variant="ghost" size="sm" onClick={() => void api.openDataDir().catch(onError)} />}
                  />
                </List>
              </VStack>
            )}
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack vAlign="center" gap={3}>
              <StackItem size="fill" />
              <Button label="Zamknij" variant="secondary" onClick={onClose} />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
