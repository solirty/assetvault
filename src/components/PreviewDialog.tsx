import {useEffect, useState} from 'react';
import {Dialog, DialogHeader} from '@astryxdesign/core/Dialog';
import {Layout, LayoutContent, LayoutFooter, HStack, VStack, StackItem} from '@astryxdesign/core/Layout';
import {Button} from '@astryxdesign/core/Button';
import {Text} from '@astryxdesign/core/Text';
import {Banner} from '@astryxdesign/core/Banner';
import {Spinner} from '@astryxdesign/core/Spinner';
import {CodeBlock} from '@astryxdesign/core/CodeBlock';
import {api, errorMessage, formatBytes, formatDate, googleTypeName, type DriveItem} from '../api';
import ModelView from '../viewers/ModelView';
import AudioView from '../viewers/AudioView';
import ImageView from '../viewers/ImageView';
import {isModel, type ThumbSource} from '../viewers/thumbs';
import {BROWSER_IMAGES, TEXTURE_IMAGES} from '../viewers/decodeImage';
import {extOf} from '../viewers/format';

const MB = 1024 * 1024;
const TEXT_PREVIEW_BYTES = 256 * 1024;
// Each preview downloads the whole file into the local cache first.
const IMAGE_LIMIT = 200 * MB;
const AUDIO_LIMIT = 500 * MB;
const MODEL_LIMIT = 1024 * MB;

type Kind = 'model' | 'image' | 'audio' | 'text' | 'google' | 'none';

const TEXT_EXTENSIONS = /\.(txt|md|json|csv|tsv|xml|ya?ml|log|ini|toml|cfg|conf|js|ts|tsx|jsx|py|rs|go|java|c|h|cpp|cs|html|css|sql|sh|ps1|lua)$/i;
const AUDIO_EXTENSIONS = /\.(mp3|wav|ogg|oga|flac|m4a|aac|opus|webm)$/i;

export function kindOf(item: DriveItem): Kind {
  const type = item.mimeType;
  if (googleTypeName(type)) return 'google';
  const fits = (limit: number) => item.size === null || item.size <= limit;
  const ext = extOf(item.name);
  if (isModel(item.name) && fits(MODEL_LIMIT)) return 'model';
  if ((BROWSER_IMAGES.has(ext) || TEXTURE_IMAGES.has(ext)) && fits(IMAGE_LIMIT)) return 'image';
  if ((type.startsWith('audio/') || AUDIO_EXTENSIONS.test(item.name)) && fits(AUDIO_LIMIT)) return 'audio';
  if (type.startsWith('text/') || /json|xml|yaml|javascript/.test(type) || TEXT_EXTENSIONS.test(item.name)) return 'text';
  return 'none';
}

interface Props {
  source: ThumbSource | null;
  onClose: () => void;
  onDownload: (item: DriveItem) => void;
  onOpenInBrowser: (item: DriveItem) => void;
}

export default function PreviewDialog({source, onClose, onDownload, onOpenInBrowser}: Props) {
  const item = source?.item ?? null;
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const kind = item ? kindOf(item) : 'none';

  useEffect(() => {
    setText(null);
    setError(null);
    if (!item || kind !== 'text') return;
    let cancelled = false;
    setIsLoading(true);
    api
      .readFile(item.targetId, TEXT_PREVIEW_BYTES)
      .then(buffer => {
        if (cancelled) return;
        const decoded = new TextDecoder('utf-8', {fatal: false}).decode(buffer);
        setText(buffer.length >= TEXT_PREVIEW_BYTES ? `${decoded}\n…` : decoded);
      })
      .catch(e => !cancelled && setError(errorMessage(e)))
      .finally(() => !cancelled && setIsLoading(false));
    return () => {
      cancelled = true;
    };
  }, [item, kind]);

  const details = item
    ? [item.size !== null ? formatBytes(item.size) : null, googleTypeName(item.mimeType) ?? item.mimeType, formatDate(item.modifiedTime)]
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <Dialog isOpen={item !== null} onOpenChange={open => !open && onClose()} width="min(94vw, 1180px)" maxHeight="94dvh">
      {source && item && (
        <Layout
          header={<DialogHeader title={item.name} subtitle={details} onOpenChange={() => onClose()} />}
          content={
            <LayoutContent>
              <VStack gap={4} hAlign="center">
                {isLoading && <Spinner size="lg" label="Wczytywanie podglądu" />}
                {error && <Banner status="error" title={error} />}
                {kind === 'model' && <ModelView source={source} />}
                {kind === 'image' && <ImageView source={source} />}
                {kind === 'audio' && <AudioView source={source} />}
                {text !== null && <CodeBlock code={text} title={item.name} width="100%" maxHeight="60dvh" hasLineNumbers />}
                {kind === 'google' && (
                  <Text type="body" color="secondary">
                    {googleTypeName(item.mimeType)} działa tylko w aplikacjach Google. Otwórz go w przeglądarce albo pobierz:
                    Dokumenty zapiszą się jako .docx, Arkusze jako .xlsx, a Prezentacje jako .pptx.
                  </Text>
                )}
                {kind === 'none' && (
                  <Text type="body" color="secondary">
                    Brak podglądu dla tego typu pliku. Pobierz go, aby otworzyć w innym programie.
                  </Text>
                )}
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter>
              <HStack gap={2} vAlign="center">
                <StackItem size="fill" />
                {item.webViewLink && <Button label="Otwórz w przeglądarce" variant="ghost" onClick={() => onOpenInBrowser(item)} />}
                <Button label="Pobierz" variant="primary" onClick={() => onDownload(item)} />
              </HStack>
            </LayoutFooter>
          }
        />
      )}
    </Dialog>
  );
}
