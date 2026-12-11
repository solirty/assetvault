import {useState} from 'react';
import {VStack, HStack} from '@astryxdesign/core/Layout';
import {Center} from '@astryxdesign/core/Center';
import {Section} from '@astryxdesign/core/Section';
import {Button} from '@astryxdesign/core/Button';
import {Text} from '@astryxdesign/core/Text';
import {Banner} from '@astryxdesign/core/Banner';
import {Spinner} from '@astryxdesign/core/Spinner';
import {api, errorMessage, type Snapshot} from '../api';

interface Props {
  onSignedIn: (snapshot: Snapshot) => void;
  onEditSetup: () => void;
}

export default function SignIn({onSignedIn, onEditSetup}: Props) {
  const [isWaiting, setIsWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = async () => {
    setIsWaiting(true);
    setError(null);
    try {
      onSignedIn(await api.signIn());
    } catch (e) {
      const err = e as {code?: string};
      if (err?.code !== 'sign_in_cancelled') setError(errorMessage(e));
    } finally {
      setIsWaiting(false);
    }
  };

  return (
    <Center role="main" axis="horizontal">
      <VStack hAlign="center" width="100%">
        <Section width="100%" maxWidth={560} padding={6} paddingBlock={10} variant="section">
          <VStack gap={6}>
            <VStack gap={2}>
              <Text as="h1" type="display-2" weight="bold">
                AssetVault
              </Text>
              <Text type="body" color="secondary">
                Przeglądaj, wysyłaj i pobieraj pliki z Dysku Google. Zaloguj się kontem Google, na którym
                masz swoje pliki, i na ekranie zgody zaznacz dostęp do Dysku. Jeśli Google ostrzeże, że
                aplikacja nie jest zweryfikowana, wybierz „Zaawansowane”, a potem „Przejdź do…”: to Twój
                własny klient OAuth.
              </Text>
            </VStack>

            {error && <Banner status="error" title={error} />}

            {isWaiting ? (
              <VStack gap={4} hAlign="start">
                <HStack gap={3} vAlign="center">
                  <Spinner />
                  <Text type="body">Dokończ logowanie w przeglądarce.</Text>
                </HStack>
                <Button label="Anuluj logowanie" variant="secondary" onClick={() => void api.cancelSignIn()} />
              </VStack>
            ) : (
              <HStack gap={2} wrap="wrap">
                <Button label="Zaloguj się przez Google" variant="primary" size="lg" onClick={() => void signIn()} />
                <Button label="Zmień klienta OAuth" variant="ghost" size="lg" onClick={onEditSetup} />
              </HStack>
            )}
          </VStack>
        </Section>
      </VStack>
    </Center>
  );
}
