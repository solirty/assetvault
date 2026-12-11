/**
 * Prawdziwa częstotliwość próbkowania z nagłówka pliku. decodeAudioData przelicza
 * dźwięk na częstotliwość kontekstu, więc z niej tej informacji nie odczytamy.
 */
export function sniffSampleRate(buf: ArrayBuffer): number | null {
  const v = new DataView(buf);
  const b = new Uint8Array(buf);
  const ascii = (o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));
  if (b.length < 12) return null;

  // WAV: RIFF....WAVE, kawałek "fmt "
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') {
    let o = 12;
    while (o + 8 <= b.length) {
      const id = ascii(o, 4);
      const size = v.getUint32(o + 4, true);
      if (id === 'fmt ') return v.getUint32(o + 12, true);
      o += 8 + size + (size % 2);
    }
    return null;
  }

  // FLAC: blok STREAMINFO, 20 bitów częstotliwości
  if (ascii(0, 4) === 'fLaC' && b.length > 22) {
    return (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
  }

  // OGG: nagłówek identyfikacyjny Vorbis albo Opus
  if (ascii(0, 4) === 'OggS') {
    const scan = Math.min(b.length - 20, 512);
    for (let i = 0; i < scan; i++) {
      if (b[i] === 1 && ascii(i + 1, 6) === 'vorbis') return v.getUint32(i + 12, true);
      if (ascii(i, 8) === 'OpusHead') return v.getUint32(i + 12, true) || 48000;
    }
    return null;
  }

  // MP3: pomijamy tag ID3, potem pierwszy nagłówek ramki
  let o = 0;
  if (ascii(0, 3) === 'ID3' && b.length > 10) {
    o = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f));
  }
  const end = Math.min(b.length - 4, o + 65536);
  for (let i = o; i < end; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const version = (b[i + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (b[i + 1] >> 1) & 3;
    const rateIdx = (b[i + 2] >> 2) & 3;
    if (version === 1 || layer === 0 || rateIdx === 3) continue;
    const base = [44100, 48000, 32000][rateIdx];
    return version === 3 ? base : version === 2 ? base / 2 : base / 4;
  }
  return null;
}
