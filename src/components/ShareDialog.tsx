import {useCallback, useEffect, useState} from 'react';
import {Dialog, DialogHeader} from '@astryxdesign/core/Dialog';
import {Layout, LayoutContent, LayoutFooter, HStack, VStack, StackItem} from '@astryxdesign/core/Layout';
import {Button} from '@astryxdesign/core/Button';
import {Text, Heading} from '@astryxdesign/core/Text';
import {TextInput} from '@astryxdesign/core/TextInput';
import {SegmentedControl, SegmentedControlItem} from '@astryxdesign/core/SegmentedControl';
import {List, ListItem} from '@astryxdesign/core/List';
import {DropdownMenu} from '@astryxdesign/core/DropdownMenu';
import {Banner} from '@astryxdesign/core/Banner';
import {Spinner} from '@astryxdesign/core/Spinner';
import {Avatar} from '@astryxdesign/core/Avatar';
import {useToast} from '@astryxdesign/core/Toast';
import {api, errorMessage, type DriveItem, type Member, type Role} from '../api';

const ROLE_NAMES: Record<Member['role'], string> = {
  owner: 'Właściciel',
  writer: 'Edytor',
  commenter: 'Komentujący',
  reader: 'Przeglądający',
};

interface Props {
  project: DriveItem | null;
  onClose: () => void;
}

/** Who has access to a project: invite by e-mail as editor or viewer, change roles, remove. */
export default function ShareDialog({project, onClose}: Props) {
  const showToast = useToast();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('writer');
  const [isInviting, setIsInviting] = useState(false);

  const load = useCallback(async () => {
    if (!project) return;
    setError(null);
    try {
      setMembers(await api.members(project.id));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [project]);

  useEffect(() => {
    setMembers(null);
    setEmail('');
    void load();
  }, [load]);

  const invite = async () => {
    if (!project || !email.trim()) return;
    setIsInviting(true);
    try {
      await api.invite(project.id, email, role);
      showToast({body: `Wysłano zaproszenie do ${email.trim()}.`});
      setEmail('');
      await load();
    } catch (e) {
      showToast({body: errorMessage(e), type: 'error'});
    } finally {
      setIsInviting(false);
    }
  };

  const change = async (member: Member, next: Role | null) => {
    if (!project) return;
    try {
      if (next) await api.setRole(project.id, member.id, next);
      else await api.removeMember(project.id, member.id);
      await load();
    } catch (e) {
      showToast({body: errorMessage(e), type: 'error'});
    }
  };

  return (
    <Dialog isOpen={project !== null} onOpenChange={open => !open && onClose()} width="min(92vw, 560px)" maxHeight="90dvh">
      {project && (
        <Layout
          header={<DialogHeader title={`Udostępnij: ${project.name}`} subtitle="Zaproszone osoby widzą cały projekt ze wszystkimi folderami." onOpenChange={() => onClose()} />}
          content={
            <LayoutContent>
              <VStack gap={5}>
                <VStack gap={3}>
                  <TextInput
                    type="email"
                    label="Adres e-mail"
                    description="Google wyśle tej osobie wiadomość z zaproszeniem."
                    value={email}
                    onChange={setEmail}
                    onEnter={() => void invite()}
                  />
                  <HStack gap={3} vAlign="center" wrap="wrap">
                    <SegmentedControl label="Rola" value={role} onChange={value => setRole(value as Role)}>
                      <SegmentedControlItem value="writer" label="Edytor" />
                      <SegmentedControlItem value="reader" label="Przeglądający" />
                    </SegmentedControl>
                    <StackItem size="fill">
                      <Text type="supporting" color="secondary">
                        {role === 'writer' ? 'Może wysyłać, zmieniać i usuwać pliki.' : 'Może tylko oglądać i pobierać pliki.'}
                      </Text>
                    </StackItem>
                    <Button label="Zaproś" variant="primary" isLoading={isInviting} isDisabled={!email.trim()} onClick={() => void invite()} />
                  </HStack>
                </VStack>

                <VStack gap={2}>
                  <Heading level={3}>Osoby z dostępem</Heading>
                  {error && <Banner status="error" title="Nie udało się wczytać listy" description={error} />}
                  {!members && !error && <Spinner label="Wczytywanie" />}
                  {members && (
                    <List density="compact" edge="flush" hasDividers>
                      {members.map(m => {
                        const who = m.name ?? m.email ?? (m.type === 'anyone' ? 'Każdy z linkiem' : m.type === 'domain' ? 'Cała domena' : 'Nieznana osoba');
                        const editable = m.role !== 'owner' && m.type !== 'anyone' && m.type !== 'domain';
                        return (
                          <ListItem
                            key={m.id}
                            itemKey={m.id}
                            startContent={<Avatar name={who} size="sm" tooltip={false} />}
                            label={who}
                            description={m.name && m.email ? m.email : undefined}
                            endContent={
                              editable ? (
                                <DropdownMenu
                                  button={{label: ROLE_NAMES[m.role], variant: 'ghost', size: 'sm'}}
                                  alignment="end"
                                  items={[
                                    {label: 'Edytor', onClick: () => void change(m, 'writer')},
                                    {label: 'Przeglądający', onClick: () => void change(m, 'reader')},
                                    {type: 'divider' as const},
                                    {label: 'Usuń dostęp', variant: 'destructive' as const, onClick: () => void change(m, null)},
                                  ]}
                                />
                              ) : (
                                <Text type="supporting" color="secondary">
                                  {ROLE_NAMES[m.role]}
                                </Text>
                              )
                            }
                          />
                        );
                      })}
                    </List>
                  )}
                </VStack>

                <Text type="supporting" color="secondary">
                  Pliki wysłane przez inne osoby zajmują miejsce na ich koncie Google. Jeśli są w Twojej grupie rodzinnej Google One,
                  korzystają z jej wspólnego miejsca.
                </Text>
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter>
              <HStack>
                <StackItem size="fill" />
                <Button label="Gotowe" variant="secondary" onClick={onClose} />
              </HStack>
            </LayoutFooter>
          }
        />
      )}
    </Dialog>
  );
}
