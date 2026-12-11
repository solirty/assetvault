const LOCALE = 'pl-PL';

/** 1:05,25 (minutes, seconds with hundredths). */
export function formatClock(sec: number): string {
  const s = Math.max(0, sec || 0);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r.toFixed(2).padStart(5, '0').replace('.', ',')}`;
}

export function formatCount(n: number): string {
  return new Intl.NumberFormat(LOCALE).format(n);
}

/** Model size in file units: 1,2 × 0,8 × 2,05. */
export function formatDimension(size: {x: number; y: number; z: number}): string {
  const max = Math.max(size.x, size.y, size.z);
  if (!max) return '–';
  const digits = max >= 100 ? 0 : max >= 10 ? 1 : 2;
  const fmt = new Intl.NumberFormat(LOCALE, {maximumFractionDigits: digits});
  return `${fmt.format(size.x)} × ${fmt.format(size.y)} × ${fmt.format(size.z)}`;
}

export function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}
