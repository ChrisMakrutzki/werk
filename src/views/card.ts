// Cards: the dashboard's and the factory's sections and tiles, drawn like pal's: no border, a blank row above,
// the title in bold, the body under it. No fill: no colour of the 16 tints every background.

import { type Frame, type Rect, type StyleInput, text } from 'tui';

import { PAD } from './factory-layout.js';

export { PAD };

/**
 * Draws a card's title row: the title in bold (the accent while it has the focus), `detail`
 * muted after it, `right` against the right edge. Returns the body: under the title, `PAD` in from each side.
 */
export function drawCard(frame: Frame, rect: Rect, title: string, detail = '', focused = false, right: [string, StyleInput][] = []): Rect {
  const body = cardBody(rect);
  const row = { ...body, y: rect.y + 1, rows: 1 };
  if (title) {
    const x = text(frame, body.x, row.y, title, focused ? frame.theme.primary : { bold: true }, row);
    if (detail) text(frame, x + 1, row.y, detail, frame.theme.muted, row);
  }
  const width = right.reduce((n, [s]) => n + [...s].length, 0);
  let x = body.x + body.columns - width;
  for (const [s, style] of right) x = text(frame, x, row.y, s, style, row);
  return body;
}

/** A card's body: under its title row, `PAD` in from each side, to the card's bottom. */
export function cardBody(rect: Rect): Rect {
  return { x: rect.x + PAD, y: rect.y + 2, columns: Math.max(0, rect.columns - 2 * PAD), rows: Math.max(0, rect.rows - 2) };
}
