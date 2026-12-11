/**
 * Zamienia tokeny motywu na kolory, których może użyć canvas. Przeglądarka sama
 * rozwija var() i light-dark(), więc wynik zgadza się z aktywnym trybem.
 */
export function resolveTokens<K extends string>(el: HTMLElement, tokens: Record<K, string>): Record<K, string> {
  const out = {} as Record<K, string>;
  const prev = el.style.color;
  for (const key of Object.keys(tokens) as K[]) {
    el.style.color = `var(${tokens[key]})`;
    out[key] = getComputedStyle(el).color;
  }
  el.style.color = prev;
  return out;
}

export function withAlpha(color: string, alpha: number): string {
  const m = color.match(/rgba?\(([^)]+)\)/);
  if (!m) return color;
  const [r, g, b] = m[1].split(/[ ,/]+/).filter(Boolean);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function parse(color: string): [number, number, number, number] {
  const m = color.match(/rgba?\(([^)]+)\)/);
  if (!m) return [0, 0, 0, 1];
  const [r, g, b, a] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
  return [r, g, b, Number.isFinite(a) ? a : 1];
}

/** Kolor półprzezroczystego tokenu nałożony na tło, jako pełny rgb() dla WebGL. */
export function over(fg: string, bg: string): string {
  const [r1, g1, b1, a] = parse(fg);
  const [r2, g2, b2] = parse(bg);
  const mix = (x: number, y: number) => Math.round(x * a + y * (1 - a));
  return `rgb(${mix(r1, r2)}, ${mix(g1, g2)}, ${mix(b1, b2)})`;
}
