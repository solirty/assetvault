import {useState} from 'react';
import {VStack, HStack} from '@astryxdesign/core/Layout';
import {Center} from '@astryxdesign/core/Center';
import {Section} from '@astryxdesign/core/Section';
import {Button} from '@astryxdesign/core/Button';
import {Text} from '@astryxdesign/core/Text';
import {TextInput} from '@astryxdesign/core/TextInput';
import {Link} from '@astryxdesign/core/Link';
import {List, ListItem} from '@astryxdesign/core/List';
import {Divider} from '@astryxdesign/core/Divider';
import {Banner} from '@astryxdesign/core/Banner';
import {api, errorMessage, type Snapshot} from '../api';

const PROJECT_URL = 'https://console.cloud.google.com/projectcreate';
const DRIVE_API_URL = 'https://console.cloud.google.com/apis/library/drive.googleapis.com';
const CLIENTS_URL = 'https://console.cloud.google.com/auth/clients';
const BRANDING_URL = 'https://console.cloud.google.com/auth/branding';

function ExternalLink({href, children}: {href: string; children: string}) {
  return (
    <Link
      href={href}
      onClick={e => {
        e.preventDefault();
        void api.openExternal(href);
      }}>
      {children}
    </Link>
  );
}

interface Props {
  snapshot: Snapshot;
  onSaved: (snapshot: Snapshot) => void;
  onCancel?: () => void;
}

/** First run: the OAuth client the app signs in with. Free to create in any Google Cloud project. */
export default function Setup({snapshot, onSaved, onCancel}: Props) {
  const [clientId, setClientId] = useState(snapshot.clientId);
  const [clientSecret, setClientSecret] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const save = async () => {
    setIsSaving(true);
    setError(null);
    try {
      onSaved(await api.saveOAuthClient(clientId, clientSecret));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Center role="main" axis="horizontal">
      <VStack hAlign="center" width="100%">
        <Section width="100%" maxWidth={720} padding={6} paddingBlock={10} variant="section">
          <VStack gap={6}>
            <VStack gap={2}>
              <Text as="h1" type="display-2" weight="bold">
                Połącz AssetVault z Dyskiem Google
              </Text>
              <Text type="body" color="secondary">
                Aplikacja loguje się Twoim kontem Google i łączy bezpośrednio z Dyskiem. Pliki zajmują miejsce
                z Twojego planu Google One. Do logowania potrzebny jest klient OAuth z własnego projektu Google
                Cloud. Utworzenie go nic nie kosztuje i nie wymaga konta rozliczeniowego.
              </Text>
            </VStack>

            <List header={<Text type="label">Jak go utworzyć</Text>} hasDividers>
              <ListItem
                label="1. Projekt i Google Drive API"
                description={
                  <Text type="supporting" color="secondary">
                    <ExternalLink href={PROJECT_URL}>Utwórz projekt</ExternalLink> w konsoli Google Cloud, a potem
                    w nim <ExternalLink href={DRIVE_API_URL}>włącz Google Drive API</ExternalLink>.
                  </Text>
                }
              />
              <ListItem
                label="2. Ekran zgody"
                description={
                  <Text type="supporting" color="secondary">
                    W <ExternalLink href={BRANDING_URL}>Google Auth Platform</ExternalLink> wpisz nazwę
                    aplikacji i swój e-mail, typ odbiorców „Zewnętrzni”. Potem w zakładce Odbiorcy kliknij
                    „Opublikuj aplikację”, inaczej Google wyloguje Cię po 7 dniach.
                  </Text>
                }
              />
              <ListItem
                label="3. Klient OAuth"
                description={
                  <Text type="supporting" color="secondary">
                    W zakładce <ExternalLink href={CLIENTS_URL}>Klienci</ExternalLink> wybierz „Utwórz
                    klienta”, typ aplikacji „Aplikacja komputerowa”.
                  </Text>
                }
              />
              <ListItem
                label="4. Skopiuj dane"
                description={
                  <Text type="supporting" color="secondary">
                    Wklej poniżej identyfikator klienta i jego tajny klucz.
                  </Text>
                }
              />
            </List>

            <Divider />

            <VStack gap={4}>
              <TextInput
                label="Identyfikator klienta"
                placeholder="1234567890-abc.apps.googleusercontent.com"
                value={clientId}
                onChange={setClientId}
                hasSpellCheck={false}
                autoComplete="off"
              />
              <TextInput
                type="password"
                label="Tajny klucz klienta"
                placeholder="GOCSPX-..."
                value={clientSecret}
                onChange={setClientSecret}
                autoComplete="off"
              />
              {error && <Banner status="error" title={error} />}
            </VStack>

            <HStack gap={2} hAlign="end">
              {onCancel && <Button label="Anuluj" variant="secondary" onClick={onCancel} />}
              <Button
                label="Zapisz"
                variant="primary"
                size="lg"
                isLoading={isSaving}
                isDisabled={!clientId.trim() || !clientSecret.trim()}
                onClick={() => void save()}
              />
            </HStack>
          </VStack>
        </Section>
      </VStack>
    </Center>
  );
}
