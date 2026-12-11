// A tab per project, for views given several folders: the bar on top and the keys that switch it.

import { type Frame, type Key, type Rect, split, Tabs } from 'tui';
import { type Live, type Snapshot, tabLabel } from './model.js';

export interface MultiUi {
  current: number;
}

/** Draws the tab bar when there is more than one project; returns the area left for the view. */
export function drawTabBar(frame: Frame, models: { snap: Snapshot; live: Live }[], multi: MultiUi): Rect {
  if (models.length < 2) return frame.rect;
  const [bar, rest] = split(frame.rect, 'rows', [1, -1]);
  Tabs.Root(
    frame,
    {
      id: 'projects',
      label: 'Projects',
      focusable: false,
      items: models.map((m, i) => ({ value: String(i), label: `${i < 9 ? `${i + 1} ` : ''}${tabLabel(m)}` })),
      value: String(multi.current),
      onValueChange: (v) => (multi.current = Number(v)),
    },
    (root) => Tabs.List(root, bar!),
  );
  return rest!;
}

/** `[` and `]` step through the tabs, 1–9 pick one. */
export function tabKey(key: Key, count: number, multi: MultiUi): boolean {
  if (count < 2 || key.name !== 'char' || key.ctrl || key.alt) return false;
  if (key.text === ']' || key.text === '[') {
    multi.current = (multi.current + (key.text === ']' ? 1 : count - 1)) % count;
    return true;
  }
  const n = Number(key.text);
  if (Number.isInteger(n) && n >= 1 && n <= Math.min(9, count)) {
    multi.current = n - 1;
    return true;
  }
  return false;
}
