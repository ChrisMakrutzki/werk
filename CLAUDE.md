# werk

`README.md` is the short introduction; how werk works in full and what each command does is in `docs/reference.md`; read it before changing behaviour. This file holds what the README and the code don't say.

## Invariants

- The CLI never calls a model, and an agent never changes state. Agents write a result file; `werk report` validates it against the stage's schema (`src/results.ts`) before anything moves.
- `src/machine.ts` is pure: (job, event, config) → (job, effects). The engine performs the effects. A new transition goes in the machine with a row in `test/machine.test.ts`.
- `src/views/factory-layout.ts` is pure too (no `tui` import): the layout is text plus a role per cell, so `--print` and the tests read it without a terminal. `factory.ts` paints roles, animations and dialogs on top.
- Views use only the terminal's 16 palette colours, through the roles in `src/views/theme.ts`; no truecolor, so the user's terminal theme shows through.

## Tests

- `npm test` compiles to `dist/` and runs the compiled tests; a test file only exists after `tsc`.
- Update snapshots per file: `npx tsc -p . && node --test --test-update-snapshots dist/test/factory.test.js`. `npm test -- --test-update-snapshots` does not work (the flag lands after the glob). Check the snapshot diff before keeping it.
- Nothing touches GitHub: `source.kind = "fixture"` (`src/fixture.ts`) fakes the board, PRs and pushes. `test/walk.test.ts` drives the real CLI through a fixture; `test/views-fixture.ts` is a populated state for the views.
- Walk tests that journal token usage set `CLAUDE_CONFIG_DIR` to a temp dir, so the user's own transcripts never leak in.

## When behaviour changes

Keep in step in the same change: `docs/reference.md` (stage table, command table, the sample factory drawing), the README when a core concept or the install changes, `skills/werk/LOOP.md` for the session driver and `skills/werk/SKILL.md` for the console, `skills/werk-setup/config.example.toml` for config keys, and `src/doctor.ts` when a key can be misconfigured.

## werk on werk

This repo runs werk on itself: board project #6, config in `.werk/config.toml`, gate `npm test`. Issues are written for the agents that build them: what to change, the config keys and files involved, the tests that prove it, and dependencies as `Depends on #N`.
