#!/bin/sh
# Proposals for vulnerable and outdated npm dependencies, one JSON object per line (title, body, fingerprint).
# Run in a checkout of the default branch, without node_modules. A routine's command: sh "$WERK_ROUTINE_DIR/deps.sh"

[ -f package.json ] || exit 0

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT

# Both commands exit non-zero when they find something; only output that is not JSON is a failure.
npm audit --json >"$tmp/audit.json" 2>"$tmp/audit.err"
npm outdated --json >"$tmp/outdated.json" 2>"$tmp/outdated.err"

for f in audit outdated; do
  if ! node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$tmp/$f.json" 2>/dev/null; then
    echo "npm $f --json printed no JSON: $(head -c 300 "$tmp/$f.err" | tr '\n' ' ')" >&2
    exit 1
  fi
done

node - "$tmp/audit.json" "$tmp/outdated.json" <<'JS'
const fs = require('fs');
const [auditFile, outdatedFile] = process.argv.slice(2);
const audit = JSON.parse(fs.readFileSync(auditFile, 'utf8'));
const outdated = JSON.parse(fs.readFileSync(outdatedFile, 'utf8'));
if (audit && audit.error) {
  const e = audit.error;
  const named = e && typeof e === 'object' && (e.code || e.summary) ? [e.code, e.summary].filter(Boolean).join(' ') : JSON.stringify(e).slice(0, 300);
  console.error(`npm audit --json reported an error: ${named}`);
  process.exit(1);
}
let lock = {};
try {
  lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8')).packages || {};
} catch {
  // no lockfile: only dependencies with a `current` are considered
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const major = (v) => parseInt(String(v).replace(/^[^0-9]*/, ''), 10);
const out = [];
const print = (title, body, fingerprint) => out.push(JSON.stringify({ title, body, fingerprint }));

const rank = { critical: 4, high: 3, moderate: 2, low: 1, info: 0 };
const vulnerable = Object.values(audit.vulnerabilities || {})
  .filter((v) => (rank[v.severity] ?? 0) >= rank.moderate)
  .sort((a, b) => rank[b.severity] - rank[a.severity] || a.name.localeCompare(b.name));
for (const v of vulnerable) {
  const advisories = (v.via || []).filter((x) => typeof x === 'object');
  const lines = advisories.map((a) => `- ${a.title} (${a.url}), affects ${a.range}`);
  if (!lines.length) lines.push(`- through ${(v.via || []).join(', ')}, affects ${v.range}`);
  const body = [
    `\`npm audit\` reports a ${v.severity} vulnerability in \`${v.name}\`, a dependency in \`package.json\` (or one of its dependencies), range ${v.range}.`,
    '',
    ...lines,
    '',
    v.fixAvailable && typeof v.fixAvailable === 'object'
      ? `Suggested change: \`npm install ${v.fixAvailable.name}@${v.fixAvailable.version}\`${v.fixAvailable.isSemVerMajor ? ' (a major update)' : ''}, or \`npm audit fix\`.`
      : 'Suggested change: `npm audit fix`; where it cannot fix the package, update or replace the dependency that pulls it in.',
    '',
    "The project's gate must pass after the change.",
  ].join('\n');
  print(`Fix ${v.severity} vulnerability in ${v.name}`, body, `audit-${slug(v.name)}`);
}

for (const name of Object.keys(outdated).sort()) {
  const o = outdated[name];
  const current = o.current || (lock[`node_modules/${name}`] || {}).version;
  if (!current || !o.latest || !(major(o.latest) > major(current))) continue;
  const body = [
    `\`${name}\` is at ${current} (\`package.json\` wants ${o.wanted || 'unknown'}); the latest is ${o.latest}, a new major version.`,
    '',
    `Suggested change: \`npm install ${name}@${o.latest}\`, then adjust the code to what the major version changed (see the package's changelog).`,
    '',
    "The project's gate must pass after the change.",
  ].join('\n');
  print(`Update ${name} from ${current} to ${o.latest}`, body, `outdated-${slug(name)}-${major(o.latest)}`);
}
if (out.length) console.log(out.join('\n'));
JS
