---
every: 7d
command: sh "$WERK_ROUTINE_DIR/deps.sh"
labels: [dependencies]
max_issues: 2
timeout: 5m
---
Proposes dependency updates for a Node project. `deps.sh` runs `npm audit --json` and `npm outdated --json` in a fresh checkout of the default branch and prints one proposal per line: first a fix for each vulnerable package of severity moderate or higher (most severe first), then an update for each dependency whose latest major version is above the one in `package-lock.json`.

Copy `deps.md` and `deps.sh` together into `.werk/routines/`. werk sets `WERK_ROUTINE_DIR` to that folder, so the script is found before the files are committed. A project without a `package.json` gets no proposals. An npm command that prints no JSON (no network, no registry), and an audit that reports an error, fail the attempt.

werk ignores this body; it is for people.
