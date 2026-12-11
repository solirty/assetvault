import {useCallback, useEffect, useState} from 'react';
import {VStack} from '@astryxdesign/core/Layout';
import {Spinner} from '@astryxdesign/core/Spinner';
import {Banner} from '@astryxdesign/core/Banner';
import {api, errorMessage, type Snapshot} from './api';
import Setup from './pages/Setup';
import SignIn from './pages/SignIn';
import Browser from './pages/Browser';

export default function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isEditingSetup, setIsEditingSetup] = useState(false);

  const reload = useCallback(() => {
    api.snapshot().then(setSnapshot, e => setError(errorMessage(e)));
  }, []);

  useEffect(reload, [reload]);

  if (error) {
    return (
      <VStack padding={6}>
        <Banner status="error" title="Nie udało się uruchomić aplikacji" description={error} />
      </VStack>
    );
  }
  if (!snapshot) {
    return (
      <VStack height="100%" hAlign="center" vAlign="center">
        <Spinner size="lg" label="Wczytywanie" />
      </VStack>
    );
  }
  if (!snapshot.configured || isEditingSetup) {
    return (
      <Setup
        snapshot={snapshot}
        onSaved={s => {
          setSnapshot(s);
          setIsEditingSetup(false);
        }}
        onCancel={snapshot.configured ? () => setIsEditingSetup(false) : undefined}
      />
    );
  }
  if (!snapshot.signedIn) {
    return <SignIn onSignedIn={setSnapshot} onEditSetup={() => setIsEditingSetup(true)} />;
  }
  return <Browser snapshot={snapshot} onSnapshot={setSnapshot} onEditSetup={() => setIsEditingSetup(true)} />;
}
