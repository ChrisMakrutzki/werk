// The dashboard's tiles: one number each in big pixel digits, its change, and its history as a two-tone
// area. Only the terminal's 16 colours: the area's top in the bright tone, its body in the normal one.

import { type Frame, type Rect, setCell, type StyleInput, text } from 'tui';
import type { Kpi, Tone } from './model.js';
import { ANSI, STATUS_STYLE } from './theme.js';

/** 3×5 pixel digits, a row a string; `.` and `–` too. */
const FONT: Record<string, string[]> = {
  '0': ['###', '#.#', '#.#', '#.#', '###'],
  '1': ['##.', '.#.', '.#.', '.#.', '###'],
  '2': ['###', '..#', '###', '#..', '###'],
  '3': ['###', '..#', '###', '..#', '###'],
  '4': ['#.#', '#.#', '###', '..#', '..#'],
  '5': ['###', '#..', '###', '..#', '###'],
  '6': ['###', '#..', '###', '#.#', '###'],
  '7': ['###', '..#', '..#', '..#', '..#'],
  '8': ['###', '#.#', '###', '#.#', '###'],
  '9': ['###', '#.#', '###', '..#', '###'],
  '.': ['.', '.', '.', '.', '#'],
  '–': ['...', '...', '###', '...', '...'],
};

/** The normal and the bright tone of each tile's colour. */
const TONES: Record<Tone, [number, number]> = { blue: [4, 12], green: [2, 10], gold: [3, 11], cyan: [6, 14], white: [8, 15] };

/** Columns the big digits of `s` take. */
export function bigWidth(s: string): number {
  return [...s].reduce((n, ch, i) => n + (FONT[ch]?.[0]!.length ?? 0) + (i ? 1 : 0), 0);
}

/** Draws `s` in pixel digits three rows tall from (x, y), two pixels a cell with half blocks. Returns the column after. */
export function drawBig(frame: Frame, x: number, y: number, s: string, style: StyleInput): number {
  const id = frame.styles.style(style);
  for (const ch of s) {
    const g = FONT[ch];
    if (!g) continue;
    for (let col = 0; col < g[0]!.length; col++) {
      for (let row = 0; row < 3; row++) {
        const top = g[row * 2]?.[col] === '#';
        const bottom = g[row * 2 + 1]?.[col] === '#';
        if (top || bottom) setCell(frame.cells, x + col, y + row, (top && bottom ? '█' : top ? '▀' : '▄').codePointAt(0)!, id);
      }
    }
    x += g[0]!.length + 1;
  }
  return x - 1;
}

/**
 * `values` fitted to `n` columns: several to a column keep their largest, too few spread over several
 * columns each, so a series always fills its chart.
 */
export function fit(values: number[], n: number): number[] {
  if (!values.length) return [];
  return Array.from({ length: n }, (_, c) => {
    const from = Math.floor((c * values.length) / n);
    const to = Math.max(from + 1, Math.floor(((c + 1) * values.length) / n));
    return Math.max(...values.slice(from, to));
  });
}

/** The braille dot for (column 0–1, row 0–3) of a cell. */
const DOT = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
];

/**
 * A line through `values` in braille dots, two across and four down a cell, from the left edge to the right:
 * zeros run along the bottom, so a quiet span is a flat line rather than a gap.
 */
function drawLine(frame: Frame, r: Rect, values: number[], tone: Tone): void {
  const w = r.columns * 2;
  const h = r.rows * 4;
  const top = Math.max(...values, 0) || 1;
  // One value a dot column, the series stretched across: the largest where several share one.
  const ys = fit(values, w).map((v) => h - 1 - Math.round((v / top) * (h - 1)));
  const dots = new Uint8Array(r.columns * r.rows);
  const plot = (x: number, y: number) => {
    dots[Math.floor(y / 4) * r.columns + Math.floor(x / 2)]! |= DOT[x % 2]![y % 4]!;
  };
  for (let x = 0; x < w; x++) {
    const y = ys[x]!;
    const next = ys[x + 1] ?? y;
    // Join to the next column: every row between the two, so steep steps stay connected.
    for (let yy = Math.min(y, next); yy <= Math.max(y, next); yy++) plot(yy === next && x + 1 < w ? x + 1 : x, yy);
    plot(x, y);
  }
  const id = frame.styles.style({ fg: TONES[tone][1] });
  for (let row = 0; row < r.rows; row++) {
    for (let col = 0; col < r.columns; col++) {
      const bits = dots[row * r.columns + col]!;
      if (bits) setCell(frame.cells, r.x + col, r.y + row, 0x2800 + bits, id);
    }
  }
}

/** The title, a blank row, and the digits three rows tall. */
export const TILE_ROWS = 5;
const TILE_MIN = 24;
const GAP = 4;

/** As many tiles as fit across `rect`, in the order given, four rows tall. */
export function drawTiles(frame: Frame, rect: Rect, tiles: Kpi[]): void {
  const n = Math.max(1, Math.min(tiles.length, Math.floor((rect.columns + GAP) / (TILE_MIN + GAP))));
  const width = Math.floor((rect.columns - GAP * (n - 1)) / n);
  const line = frame.styles.style(frame.theme.muted);
  tiles.slice(0, n).forEach((k, i) => {
    const x = rect.x + i * (width + GAP);
    // A hairline between tiles, in the middle of the gap.
    if (i) for (let y = 0; y < TILE_ROWS; y++) setCell(frame.cells, x - GAP / 2 - 1, rect.y + y, '│'.codePointAt(0)!, line);
    drawTile(frame, { x: x + (i ? 1 : 0), y: rect.y, columns: width - (i ? 1 : 0) - 1, rows: TILE_ROWS }, k);
  });
}

function drawTile(frame: Frame, r: Rect, k: Kpi): void {
  const muted = frame.theme.muted;
  let x = text(frame, r.x, r.y, k.title, { bold: true }, r);
  text(frame, x + 1, r.y, k.unit, muted, r);
  if (k.delta) {
    const style = k.delta.good === null ? muted : k.delta.good ? STATUS_STYLE.ok : STATUS_STYLE.bad;
    text(frame, r.x + r.columns - k.delta.text.length, r.y, k.delta.text, style, r);
  }
  const [, bright] = TONES[k.tone];
  x = drawBig(frame, r.x, r.y + 2, k.big, k.big === '–' ? { fg: ANSI.grey } : { bold: true });
  if (k.small) x = text(frame, x + 1, r.y + 4, k.small, { fg: bright, bold: true }, r);
  // The history fills the rest of the tile's right side.
  const area = Math.min(28, r.x + r.columns - x - 5);
  if (area >= 6 && k.series.length) drawLine(frame, { x: r.x + r.columns - area - 1, y: r.y + 2, columns: area, rows: 3 }, k.series, k.tone);
}
