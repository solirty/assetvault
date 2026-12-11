import {useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent} from 'react';
import {VStack, HStack, StackItem} from '@astryxdesign/core/Layout';
import {Card} from '@astryxdesign/core/Card';
import {Heading, Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {IconButton} from '@astryxdesign/core/IconButton';
import {ToggleButton} from '@astryxdesign/core/ToggleButton';
import {Slider} from '@astryxdesign/core/Slider';
import {Icon} from '@astryxdesign/core/Icon';
import {Banner} from '@astryxdesign/core/Banner';
import {Spinner} from '@astryxdesign/core/Spinner';
import {List, ListItem} from '@astryxdesign/core/List';
import {MetadataList, MetadataListItem} from '@astryxdesign/core/MetadataList';
import {useTheme} from '@astryxdesign/core/theme';
import {
  ArrowPathIcon,
  CubeTransparentIcon,
  FilmIcon,
  HandRaisedIcon,
  PauseIcon,
  PlayIcon,
  Squares2X2Icon,
  ViewfinderCircleIcon,
} from '@heroicons/react/24/outline';
import {api, errorMessage} from '../api';
import {ModelViewer, type AnimState, type ModelInfo} from './viewer';
import {over, resolveTokens} from './colors';
import {extOf, formatClock, formatCount, formatDimension} from './format';
import type {ThumbSource} from './thumbs';

const NO_ANIM: AnimState = {clip: -1, isPlaying: false, time: 0, duration: 0};

type State = {status: 'loading'} | {status: 'error'; message: string} | {status: 'ready'; info: ModelInfo};

/** three.js messages are English and technical; the common ones get a plain explanation. */
function friendly(message: string, ext: string, err: unknown): string {
  if (/404|Nie znaleziono|not found/i.test(message)) return 'Nie znaleziono pliku na Dysku. Mógł zostać przeniesiony albo usunięty.';
  if (/FBX version not supported/i.test(message)) return 'To bardzo stara wersja FBX. Wyeksportuj model ponownie jako FBX 2013 lub nowszy albo jako GLB.';
  if (/ASCII FBX/i.test(message)) return 'Tekstowy (ASCII) FBX nie jest obsługiwany. Wyeksportuj model jako binarny FBX albo GLB.';
  if (/Unexpected token|JSON/i.test(message)) return 'Plik glTF jest uszkodzony albo niekompletny.';
  if (err instanceof TypeError || err instanceof RangeError) return `Plik ${ext.toUpperCase()} wygląda na uszkodzony albo ucięty (${message}).`;
  return message;
}

export default function ModelView({source}: {source: ThumbSource}) {
  const {item} = source;
  const viewerRef = useRef<ModelViewer | null>(null);
  const [generation, setGeneration] = useState(0);
  const [state, setState] = useState<State>({status: 'loading'});
  const [anim, setAnim] = useState<AnimState>(NO_ANIM);
  const [grid, setGrid] = useState(true);
  const [wireframe, setWireframe] = useState(false);
  const [autoRotate, setAutoRotate] = useState(false);
  const {mode} = useTheme();

  const canvasRef = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas) return;
    const viewer = new ModelViewer(canvas);
    // The panel follows the animation time at most ~12 times a second; clip or pause changes at once.
    let last = 0;
    let prev = NO_ANIM;
    viewer.onAnim = s => {
      const now = performance.now();
      if (s.clip !== prev.clip || s.isPlaying !== prev.isPlaying || now - last > 80 || !s.isPlaying) {
        last = now;
        setAnim(s);
      }
      prev = s;
    };
    viewerRef.current = viewer;
    setGeneration(g => g + 1);
    return () => {
      viewer.dispose();
      viewerRef.current = null;
    };
  }, []);

  useEffect(() => viewerRef.current?.setWireframe(wireframe), [wireframe, generation]);
  useEffect(() => viewerRef.current?.setGrid(grid), [grid, generation]);
  useEffect(() => viewerRef.current?.setAutoRotate(autoRotate), [autoRotate, generation]);

  // Floor grid colours come from the theme's tokens.
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const id = requestAnimationFrame(() => {
      const c = resolveTokens(viewer.renderer.domElement, {
        body: '--color-background-body',
        muted: '--color-background-muted',
        major: '--color-border-emphasized',
        minor: '--color-border',
      });
      const bg = over(c.muted, c.body);
      viewer.setColors({gridMajor: over(c.major, bg), gridMinor: over(c.minor, bg)});
    });
    return () => cancelAnimationFrame(id);
  }, [mode, generation]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    let cancelled = false;
    const ext = extOf(item.name);
    setState({status: 'loading'});
    setAnim(NO_ANIM);
    api
      .assetUrl(source.rootId, source.folders, item)
      .then(url => viewer.show(url, ext))
      .then(info => {
        if (!cancelled && info) setState({status: 'ready', info});
      })
      .catch(err => {
        if (cancelled) return;
        viewer.clear();
        const message = err instanceof Error ? err.message : errorMessage(err);
        setState({status: 'error', message: friendly(message, ext, err)});
      });
    return () => {
      cancelled = true;
      viewer.cancel();
    };
  }, [item, source.rootId, source.folders, generation]);

  const info = state.status === 'ready' ? state.info : null;
  const v = () => viewerRef.current;

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      v()?.orbit(e.key === 'ArrowLeft' ? -15 : 15);
    } else if (e.key === ' ' && info?.clips.length) {
      e.preventDefault();
      v()?.setPlaying(!anim.isPlaying);
    } else if (e.key.toLowerCase() === 'f') {
      v()?.frame();
    }
  };

  const onDragStart = (e: DragEvent) => {
    e.preventDefault();
    if (info) api.startDrag(info.files);
  };

  return (
    <VStack gap={4} width="100%">
      {state.status === 'loading' && (
        <HStack gap={2} vAlign="center">
          <Spinner size="sm" label="Wczytywanie modelu" />
          <Text type="supporting" color="secondary">
            Pobieranie modelu i tekstur z Dysku…
          </Text>
        </HStack>
      )}
      {state.status === 'error' && <Banner status="error" title="Nie udało się otworzyć modelu" description={state.message} />}
      {/* The canvas stays mounted and visible: the viewer sizes itself from it. */}
      <Card variant="muted" padding={0} height={state.status === 'error' ? '24dvh' : '58dvh'} width="100%">
          <canvas
            ref={canvasRef}
            tabIndex={0}
            role="img"
            aria-label={`Podgląd 3D: ${item.name}. Przeciągnij, aby obracać, kółkiem przybliżaj, strzałkami obracaj, F kadruje.`}
            onKeyDown={onKeyDown}
            style={{
              display: 'block',
              width: '100%',
              height: '100%',
              cursor: 'grab',
              touchAction: 'none',
              borderRadius: 'inherit',
            }}
          />
      </Card>

      {state.status === 'ready' && (
        <HStack gap={1} vAlign="center">
          <ToggleButton
            label="Podłoga"
            isIconOnly
            isPressed={grid}
            onPressedChange={setGrid}
            icon={<Icon icon={Squares2X2Icon} />}
            pressedIcon={<Icon icon={Squares2X2Icon} color="accent" />}
          />
          <ToggleButton
            label="Siatka (wireframe)"
            isIconOnly
            isPressed={wireframe}
            onPressedChange={setWireframe}
            icon={<Icon icon={CubeTransparentIcon} />}
            pressedIcon={<Icon icon={CubeTransparentIcon} color="accent" />}
          />
          <ToggleButton
            label="Obracaj automatycznie"
            isIconOnly
            isPressed={autoRotate}
            onPressedChange={setAutoRotate}
            icon={<Icon icon={ArrowPathIcon} />}
            pressedIcon={<Icon icon={ArrowPathIcon} color="accent" />}
          />
          <IconButton label="Wykadruj model" tooltip="Wykadruj model (F)" icon={<Icon icon={ViewfinderCircleIcon} />} variant="ghost" onClick={() => v()?.frame()} />
          <StackItem size="fill" />
          <Button
            label="Przeciągnij do silnika"
            variant="secondary"
            icon={<Icon icon={HandRaisedIcon} />}
            tooltip="Przeciągnij ten przycisk do Unity, Unreal, Godota, Blendera albo Eksploratora: model trafi tam razem z teksturami."
            draggable
            onDragStart={onDragStart}
          />
        </HStack>
      )}

      {info && info.missing.length > 0 && (
        <Banner
          status="warning"
          title={info.missing.length === 1 ? 'Brakuje 1 pliku' : `Brakuje plików: ${info.missing.length}`}
          description={`Nie znaleziono w projekcie: ${info.missing.slice(0, 6).join(', ')}${info.missing.length > 6 ? '…' : ''}. Wgraj je do folderu z modelem albo do Tekstury.`}
        />
      )}
      {info && !info.hasMesh && (
        <Banner
          status="info"
          title={info.bones ? 'Sam szkielet' : 'Pusty model'}
          description={info.bones ? 'Ten plik ma kości i animacje, ale nie ma siatki. Pokazujemy szkielet.' : 'W tym pliku nie ma niczego do narysowania.'}
        />
      )}

      {info && info.clips.length > 0 && (
        <VStack gap={2}>
          <HStack vAlign="center">
            <Heading level={3}>Animacje</Heading>
            <StackItem size="fill" />
            <Text type="supporting" color="secondary">
              {formatCount(info.clips.length)}
            </Text>
          </HStack>
          <HStack gap={3} vAlign="center">
            <Button
              label={anim.isPlaying ? 'Pauza' : 'Odtwórz'}
              variant="primary"
              size="sm"
              icon={<Icon icon={anim.isPlaying ? PauseIcon : PlayIcon} />}
              onClick={() => v()?.setPlaying(!anim.isPlaying)}
            />
            <StackItem size="fill">
              <Slider
                label="Czas animacji"
                isLabelHidden
                min={0}
                max={Math.max(1, Math.round(anim.duration * 100))}
                value={Math.round(anim.time * 100)}
                valueDisplay="none"
                onChange={(value: number) => v()?.seek(value / 100)}
                width="100%"
              />
            </StackItem>
            <Text type="supporting" hasTabularNumbers color={anim.isPlaying ? 'primary' : 'secondary'}>
              {formatClock(anim.time)}
            </Text>
          </HStack>
          <List density="compact" edge="flush">
            {info.clips.map((clip, i) => (
              <ListItem
                key={i}
                label={clip.name}
                isSelected={i === anim.clip}
                startContent={<Icon icon={FilmIcon} size="sm" color={i === anim.clip ? 'accent' : 'secondary'} />}
                endContent={
                  <Text type="supporting" color="secondary" hasTabularNumbers>
                    {formatClock(clip.duration)}
                  </Text>
                }
                onClick={() => v()?.playClip(i)}
              />
            ))}
          </List>
        </VStack>
      )}

      {info && (
        <MetadataList title={<Heading level={3}>Szczegóły</Heading>} label={{width: 140}}>
          <MetadataListItem label="Trójkąty">{formatCount(info.triangles)}</MetadataListItem>
          <MetadataListItem label="Wierzchołki">{formatCount(info.vertices)}</MetadataListItem>
          <MetadataListItem label="Siatki">{formatCount(info.meshes)}</MetadataListItem>
          <MetadataListItem label="Materiały">{formatCount(info.materials)}</MetadataListItem>
          <MetadataListItem label="Tekstury">{formatCount(info.textures)}</MetadataListItem>
          {info.bones > 0 && <MetadataListItem label="Kości">{formatCount(info.bones)}</MetadataListItem>}
          <MetadataListItem label="Wymiary">{formatDimension(info.size)}</MetadataListItem>
          <MetadataListItem label="Pliki">{formatCount(info.files.length)}</MetadataListItem>
        </MetadataList>
      )}
    </VStack>
  );
}
