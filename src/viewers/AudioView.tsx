import {useEffect, useRef, useState, type KeyboardEvent} from 'react';
import {VStack, HStack, StackItem} from '@astryxdesign/core/Layout';
import {Card} from '@astryxdesign/core/Card';
import {Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {IconButton} from '@astryxdesign/core/IconButton';
import {ToggleButton} from '@astryxdesign/core/ToggleButton';
import {Slider} from '@astryxdesign/core/Slider';
import {Icon} from '@astryxdesign/core/Icon';
import {Banner} from '@astryxdesign/core/Banner';
import {MetadataList, MetadataListItem} from '@astryxdesign/core/MetadataList';
import {ArrowPathRoundedSquareIcon, BackwardIcon, PauseIcon, PlayIcon, SpeakerWaveIcon} from '@heroicons/react/24/outline';
import {api, errorMessage} from '../api';
import {engine, type Peaks} from './audio';
import {Waveform} from './Waveform';
import {Spectrum} from './Spectrum';
import {extOf, formatClock} from './format';
import type {ThumbSource} from './thumbs';

const VOLUME_KEY = 'assetvault.volume';
const LOOP_KEY = 'assetvault.loop';

/** Player for sounds and music: waveform, live spectrum, loop and volume. */
export default function AudioView({source}: {source: ThumbSource}) {
  const {item} = source;
  const [isPlaying, setIsPlaying] = useState(false);
  const [duration, setDuration] = useState<number | null>(null);
  const [peaks, setPeaks] = useState<Peaks | null>(null);
  const [peaksState, setPeaksState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [volume, setVolume] = useState(() => Number(localStorage.getItem(VOLUME_KEY) ?? 0.8));
  const [loop, setLoop] = useState(() => localStorage.getItem(LOOP_KEY) === '1');
  const [now, setNow] = useState(0);
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => {
    engine.el.volume = volume;
    localStorage.setItem(VOLUME_KEY, String(volume));
  }, [volume]);

  useEffect(() => {
    engine.el.loop = loop;
    localStorage.setItem(LOOP_KEY, loop ? '1' : '0');
  }, [loop]);

  useEffect(() => {
    const el = engine.el;
    const onPlay = () => setIsPlaying(true);
    const onPause = () => setIsPlaying(false);
    const onMeta = () => Number.isFinite(el.duration) && setDuration(el.duration);
    const onTime = () => setNow(el.currentTime || 0);
    const onError = () => {
      if (!el.getAttribute('src')) return;
      setIsPlaying(false);
      setError('Tego pliku nie da się odtworzyć. Może być uszkodzony albo w formacie, którego Chromium nie obsługuje (np. AIFF lub WMA).');
    };
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onPause);
    el.addEventListener('loadedmetadata', onMeta);
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('error', onError);
    return () => {
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('ended', onPause);
      el.removeEventListener('loadedmetadata', onMeta);
      el.removeEventListener('timeupdate', onTime);
      el.removeEventListener('error', onError);
      engine.unload();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setDuration(null);
    setPeaks(null);
    setPeaksState('loading');
    setError(null);
    setNow(0);
    api
      .assetUrl(source.rootId, source.folders, item)
      .then(url => {
        if (cancelled) return;
        engine.load(url, true).catch(() => {
          /* the audio element's 'error' event shows the message */
        });
        return engine.peaks(url).then(p => {
          if (cancelled) return;
          setPeaks(p);
          setPeaksState('ready');
          setDuration(d => d ?? p.duration);
        });
      })
      .catch(err => {
        if (cancelled) return;
        setPeaksState('error');
        if (!(err instanceof Error)) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [item, source.rootId, source.folders]);

  const toggle = () => {
    if (!engine.el.getAttribute('src')) return;
    if (engine.el.paused) engine.play().catch(() => {});
    else engine.pause();
  };

  const restart = () => {
    engine.seek(0);
    engine.play().catch(() => {});
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === ' ') {
      e.preventDefault();
      toggle();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      engine.seek(engine.el.currentTime + (e.key === 'ArrowLeft' ? -5 : 5));
    } else if (e.key.toLowerCase() === 'l') {
      setLoop(l => !l);
    }
  };

  const ext = extOf(item.name).toUpperCase();

  return (
    <VStack gap={4} width="100%" ref={rootRef} onKeyDown={onKeyDown}>
      {error && <Banner status="error" title="Nie udało się odtworzyć" description={error} />}
      <Card variant="muted" padding={0} height={140} width="100%">
        <Waveform peaks={peaks} duration={duration} isLoading={peaksState === 'loading'} label={`Pozycja w ${item.name}`} onSeek={sec => engine.seek(sec)} />
      </Card>
      <Card variant="transparent" padding={0} height={56} width="100%">
        <Spectrum isPlaying={isPlaying} />
      </Card>
      <HStack gap={2} vAlign="center">
        <Button
          label={isPlaying ? 'Pauza' : 'Odtwórz'}
          variant="primary"
          icon={<Icon icon={isPlaying ? PauseIcon : PlayIcon} />}
          onClick={toggle}
          tooltip="Spacja"
        />
        <IconButton label="Od początku" tooltip="Od początku" icon={<Icon icon={BackwardIcon} />} variant="ghost" onClick={restart} />
        <ToggleButton
          label="Zapętlaj (L)"
          isIconOnly
          isPressed={loop}
          onPressedChange={setLoop}
          icon={<Icon icon={ArrowPathRoundedSquareIcon} />}
          pressedIcon={<Icon icon={ArrowPathRoundedSquareIcon} color="accent" />}
        />
        <Text type="supporting" hasTabularNumbers color="secondary">
          {formatClock(now)} / {formatClock(duration ?? 0)}
        </Text>
        <StackItem size="fill" />
        <Icon icon={SpeakerWaveIcon} size="sm" color="secondary" />
        <Slider
          label="Głośność"
          isLabelHidden
          min={0}
          max={100}
          value={Math.round(volume * 100)}
          valueDisplay="tooltip"
          formatValue={value => `${value}%`}
          onChange={(value: number) => setVolume(value / 100)}
          width={160}
        />
      </HStack>
      {peaks && (
        <MetadataList label={{width: 140}}>
          <MetadataListItem label="Format">{ext}</MetadataListItem>
          <MetadataListItem label="Długość">{formatClock(peaks.duration)}</MetadataListItem>
          {peaks.sampleRate > 0 && (
            <MetadataListItem label="Próbkowanie">{new Intl.NumberFormat('pl-PL').format(peaks.sampleRate)} Hz</MetadataListItem>
          )}
          <MetadataListItem label="Kanały">{peaks.channels === 1 ? 'mono' : peaks.channels === 2 ? 'stereo' : String(peaks.channels)}</MetadataListItem>
        </MetadataList>
      )}
    </VStack>
  );
}
