import {useEffect, useState} from 'react';
import {Banner} from '@astryxdesign/core/Banner';
import {Button} from '@astryxdesign/core/Button';
import {api, type UpdateStatus} from '../api';

/**
 * Tells that a new version was downloaded and restarts into it. Hidden otherwise: the check and
 * the download run in the background, and an update also installs the next time the app quits.
 */
export default function UpdateBanner() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [isDismissed, setIsDismissed] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);

  useEffect(() => {
    void api.updateStatus().then(setStatus, () => {});
    return api.onUpdate(setStatus);
  }, []);

  if (!status || status.state !== 'ready' || isDismissed) return null;
  return (
    <Banner
      status="info"
      title={`Nowa wersja AssetVault ${status.version ?? ''} jest gotowa`}
      description={`Masz wersję ${status.current}. Aktualizacja zainstaluje się po ponownym uruchomieniu, także przy następnym zamknięciu aplikacji. Trwające transfery zostaną przerwane.`}
      isDismissable
      dismissLabel="Później"
      onDismiss={() => setIsDismissed(true)}
      endContent={
        <Button
          label="Uruchom ponownie"
          variant="primary"
          size="sm"
          isLoading={isInstalling}
          onClick={() => {
            setIsInstalling(true);
            void api.installUpdate().catch(() => setIsInstalling(false));
          }}
        />
      }
    />
  );
}
