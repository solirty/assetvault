import {useEffect, useState} from 'react';
import {Dialog, DialogHeader} from '@astryxdesign/core/Dialog';
import {Layout, LayoutContent, LayoutFooter, HStack, VStack} from '@astryxdesign/core/Layout';
import {Button} from '@astryxdesign/core/Button';
import {TextInput} from '@astryxdesign/core/TextInput';
import {Banner} from '@astryxdesign/core/Banner';
import {errorMessage} from '../api';

interface Props {
  isOpen: boolean;
  title: string;
  subtitle?: string;
  label: string;
  placeholder?: string;
  description?: string;
  initialValue?: string;
  actionLabel: string;
  onClose: () => void;
  /** Throw to keep the dialog open and show the error. */
  onSubmit: (value: string) => Promise<void>;
}

/** A dialog with one text field, for names and identifiers. */
export default function PromptDialog(props: Props) {
  const {isOpen, title, subtitle, label, placeholder, description, initialValue = '', actionLabel, onClose, onSubmit} =
    props;
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setValue(initialValue);
      setError(null);
    }
  }, [isOpen, initialValue]);

  const submit = async () => {
    setIsBusy(true);
    setError(null);
    try {
      await onSubmit(value);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <Dialog isOpen={isOpen} onOpenChange={open => !open && onClose()} purpose="form" width={480}>
      <Layout
        header={<DialogHeader title={title} subtitle={subtitle} onOpenChange={() => onClose()} />}
        content={
          <LayoutContent>
            <VStack gap={4}>
              <TextInput
                label={label}
                description={description}
                placeholder={placeholder}
                value={value}
                onChange={setValue}
                onEnter={() => void submit()}
                hasAutoFocus
                hasSpellCheck={false}
                autoComplete="off"
              />
              {error && <Banner status="error" title={error} />}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} hAlign="end">
              <Button label="Anuluj" variant="secondary" onClick={onClose} />
              <Button label={actionLabel} variant="primary" isLoading={isBusy} onClick={() => void submit()} />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
