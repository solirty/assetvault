import {useEffect, useState} from 'react';
import {VStack, HStack, StackItem} from '@astryxdesign/core/Layout';
import {Card} from '@astryxdesign/core/Card';
import {Text} from '@astryxdesign/core/Text';
import {IconButton} from '@astryxdesign/core/IconButton';
import {Button} from '@astryxdesign/core/Button';
import {ToggleButton} from '@astryxdesign/core/ToggleButton';
import {Icon} from '@astryxdesign/core/Icon';
import {Banner} from '@astryxdesign/core/Banner';
import {Spinner} from '@astryxdesign/core/Spinner';
import {ScrollableArea} from '@astryxdesign/core/ScrollableArea';
import {HandRaisedIcon, MagnifyingGlassMinusIcon, MagnifyingGlassPlusIcon, Squares2X2Icon} from '@heroicons/react/24/outline';
import {api, errorMessage} from '../api';
import {decodeTexture, TEXTURE_IMAGES} from './decodeImage';
import {extOf, formatCount} from './format';
import type {ThumbSource} from './thumbs';

const ZOOMS = [0.125, 0.25, 0.5, 1, 2, 4, 8, 16];

type State = {status: 'loading'} | {status: 'error'; message: string} | {status: 'ready'; src: string; url: string};

/** Image viewer: fit or zoom, transparency shown on a checkerboard, size in pixels. */
export default function ImageView({source}: {source: ThumbSource}) {
  const {item} = source;
  const [state, setState] = useState<State>({status: 'loading'});
  const [size, setSize] = useState<{width: number; height: number} | null>(null);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [hasChecker, setHasChecker] = useState(true);
  const ext = extOf(item.name);

  useEffect(() => {
    let cancelled = false;
    setState({status: 'loading'});
    setSize(null);
    setZoom('fit');
    api
      .assetUrl(source.rootId, source.folders, item)
      .then(async url => {
        if (!TEXTURE_IMAGES.has(ext)) return {src: url, url};
        const decoded = await decodeTexture(url, ext);
        if (!cancelled) setSize({width: decoded.width, height: decoded.height});
        return {src: decoded.src, url};
      })
      .then(r => !cancelled && setState({status: 'ready', ...r}))
      .catch(err => !cancelled && setState({status: 'error', message: err instanceof Error ? err.message : errorMessage(err)}));
    return () => {
      cancelled = true;
    };
  }, [item, ext, source.rootId, source.folders]);

  const current = zoom === 'fit' ? null : zoom;
  const step = (dir: 1 | -1) => {
    const from = current ?? 1;
    const next = dir > 0 ? ZOOMS.find(z => z > from) : [...ZOOMS].reverse().find(z => z < from);
    if (next) setZoom(next);
  };

  const checker =
    'repeating-conic-gradient(var(--color-border-emphasized) 0% 25%, var(--color-background-body) 0% 50%) 0 0 / var(--spacing-4) var(--spacing-4)';

  return (
    <VStack gap={3} width="100%">
      {state.status === 'error' && <Banner status="error" title="Nie udało się otworzyć obrazu" description={state.message} />}
      <HStack gap={1} vAlign="center">
        <Button label="Dopasuj" variant={zoom === 'fit' ? 'secondary' : 'ghost'} size="sm" onClick={() => setZoom('fit')} />
        <Button label="100%" variant={zoom === 1 ? 'secondary' : 'ghost'} size="sm" onClick={() => setZoom(1)} />
        <IconButton label="Pomniejsz" tooltip="Pomniejsz" size="sm" variant="ghost" icon={<Icon icon={MagnifyingGlassMinusIcon} />} onClick={() => step(-1)} />
        <IconButton label="Powiększ" tooltip="Powiększ" size="sm" variant="ghost" icon={<Icon icon={MagnifyingGlassPlusIcon} />} onClick={() => step(1)} />
        <ToggleButton
          label="Szachownica pod przezroczystością"
          isIconOnly
          size="sm"
          isPressed={hasChecker}
          onPressedChange={setHasChecker}
          icon={<Icon icon={Squares2X2Icon} />}
          pressedIcon={<Icon icon={Squares2X2Icon} color="accent" />}
        />
        <Text type="supporting" color="secondary" hasTabularNumbers>
          {current ? `${Math.round(current * 100)}%` : 'dopasowane'}
        </Text>
        <StackItem size="fill" />
        {size && (
          <Text type="supporting" color="secondary" hasTabularNumbers>
            {formatCount(size.width)} × {formatCount(size.height)} px
          </Text>
        )}
        {state.status === 'ready' && (
          <Button
            label="Przeciągnij"
            size="sm"
            variant="ghost"
            icon={<Icon icon={HandRaisedIcon} />}
            tooltip="Przeciągnij do silnika gry, programu graficznego albo Eksploratora."
            draggable
            onDragStart={e => {
              e.preventDefault();
              api.startDrag([state.url]);
            }}
          />
        )}
      </HStack>
      <Card variant="muted" padding={0} width="100%">
        <ScrollableArea label={`Obraz ${item.name}`} axis="both" height="58dvh" width="100%">
          <VStack hAlign="center" vAlign="center" minHeight="58dvh" padding={zoom === 'fit' ? 2 : 0}>
            {state.status === 'loading' && <Spinner size="lg" label="Wczytywanie obrazu" />}
            {state.status === 'ready' && (
              <img
                src={state.src}
                alt={item.name}
                draggable={false}
                onLoad={e => {
                  const img = e.currentTarget;
                  if (!TEXTURE_IMAGES.has(ext)) setSize({width: img.naturalWidth, height: img.naturalHeight});
                }}
                style={{
                  display: 'block',
                  flexShrink: 0,
                  background: hasChecker ? checker : 'transparent',
                  imageRendering: current && current >= 2 ? 'pixelated' : 'auto',
                  ...(current && size
                    ? {width: size.width * current, height: size.height * current, maxWidth: 'none'}
                    : {maxWidth: '100%', maxHeight: 'calc(58dvh - var(--spacing-4))', objectFit: 'contain'}),
                }}
              />
            )}
          </VStack>
        </ScrollableArea>
      </Card>
    </VStack>
  );
}
