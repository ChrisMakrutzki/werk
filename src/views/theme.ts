// The views' colours: Hot Neon's roles in the terminal's own 16 colours, so any theme the terminal runs
// (Hot Neon, Soft, Light, or another) shows through. Hot Neon's Claude Code port gives the roles: bright
// blue for Claude and the accent, magenta for a prompt that needs you, green, red and gold for status.

import { defaultTheme, type StyleInput, type Theme } from 'tui';
import type { Stage } from '../types.js';
import type { Actor } from './model.js';

export const ANSI = { red: 1, green: 2, gold: 3, blue: 4, magenta: 5, cyan: 6, grey: 8, accent: 12 } as const;

export const NEON: Theme = {
  ...defaultTheme,
  primary: { fg: ANSI.accent, bold: true },
  highlight: { fg: ANSI.accent, inverse: true, bold: true },
  heading: { fg: 7, bold: true },
  link: { fg: ANSI.accent, underline: true },
  active: { fg: ANSI.accent, bold: true, underline: true },
  info: { fg: ANSI.accent },
  focusBorder: { fg: ANSI.accent, bold: true },
  border: { fg: ANSI.accent },
  muted: { fg: ANSI.grey },
  // No tint of the background: only the terminal's colours.
  surface: undefined,
};

/** Who acts next: an agent in Claude's blue, werk in cyan, you in magenta (Hot Neon's "permission"). */
export const ACTOR_STYLE: Record<Actor, StyleInput> = {
  agent: { fg: ANSI.accent },
  werk: { fg: ANSI.cyan },
  person: { fg: ANSI.magenta, bold: true },
  none: { fg: ANSI.grey },
};

export const STATUS_STYLE = {
  ok: { fg: ANSI.green, bold: true },
  pending: { fg: ANSI.gold },
  bad: { fg: ANSI.red, bold: true },
} satisfies Record<string, StyleInput>;

/** Who acts in a stage, for colouring the board. */
export const STAGE_ACTOR: Record<Stage, Actor | 'done' | 'rejected'> = {
  ready: 'werk',
  intake: 'agent',
  spec: 'agent',
  'spec-review': 'person',
  build: 'agent',
  gate: 'werk',
  review: 'agent',
  'ready-to-merge': 'werk',
  'needs-info': 'person',
  'needs-human': 'person',
  done: 'done',
  rejected: 'rejected',
};

export function stageStyle(stage: Stage): StyleInput {
  const a = STAGE_ACTOR[stage];
  return a === 'done' ? STATUS_STYLE.ok : a === 'rejected' ? { fg: ANSI.red } : ACTOR_STYLE[a];
}
