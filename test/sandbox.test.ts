// `werk sandbox build`: the argv plan, the CLI against a fake `container`, and the shipped files.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planSandboxBuild, SHIPPED_SANDBOX } from '../src/sandbox.js';
import { config } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PKG = new URL('../../', import.meta.url);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'werk-sbx-'));
  mkdirSync(join(root, '.werk'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const withSandboxes = (sandboxes: Record<string, unknown>) => config({ sandboxes });
const touch = (rel: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), 'FROM werk-base\n');
};

describe('planSandboxBuild', () => {
  const shipped = '/pkg/sandbox/';
  it('plans the base, each sandbox in config order, then the builder stop', () => {
    touch('.werk/Containerfile');
    touch('ci/Containerfile');
    const plan = planSandboxBuild(withSandboxes({ b: { image: 'img-b' }, a: { containerfile: 'ci/Containerfile' } }), root, shipped, 501, 20);
    assert.ok('steps' in plan);
    const ids = ['--build-arg', 'UID=501', '--build-arg', 'GID=20'];
    assert.deepEqual(plan.steps.map((s) => s.argv), [
      ['build', ...ids, '-t', 'werk-base', '-f', '/pkg/sandbox/Containerfile', '/pkg/sandbox/'],
      ['build', ...ids, '-t', 'img-b', '-f', join(root, '.werk/Containerfile'), join(root, '.werk')],
      ['build', ...ids, '-t', plan.steps[2]!.image, '-f', join(root, 'ci/Containerfile'), join(root, 'ci')],
    ]);
    assert.match(plan.steps[2]!.image, /^werk-werk-sbx-/);
    assert.deepEqual(plan.steps.map((s) => s.sandbox), [undefined, 'b', 'a']);
    assert.deepEqual(plan.stop, ['builder', 'stop']);
  });
  it('builds only the named sandbox', () => {
    touch('.werk/Containerfile');
    const plan = planSandboxBuild(withSandboxes({ a: {}, b: {} }), root, shipped, 1, 2, 'b');
    assert.ok('steps' in plan);
    assert.deepEqual(plan.steps.map((s) => s.sandbox), [undefined, 'b']);
  });
  it('errors, naming the problem', () => {
    assert.deepEqual(planSandboxBuild(config(), root, shipped, 1, 2), { error: 'no [sandboxes] in the config', kind: 'usage' });
    const unknown = planSandboxBuild(withSandboxes({ a: {}, b: {} }), root, shipped, 1, 2, 'nope');
    assert.ok('error' in unknown && unknown.kind === 'usage' && /"nope".*a, b/.test(unknown.error), JSON.stringify(unknown));
    const missing = planSandboxBuild(withSandboxes({ a: {} }), root, shipped, 1, 2);
    assert.ok('error' in missing && missing.kind === 'failed');
    assert.ok(missing.error.includes(join(root, '.werk/Containerfile')) && /\/werk-setup writes a starter/.test(missing.error), missing.error);
  });
});

describe('werk sandbox build', () => {
  let bin: string;
  let calls: string;
  const fake = (failOn = '', failStop = false) => {
    bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    calls = join(root, 'calls.log');
    const sh = `#!/bin/sh
echo "$*" >> "${calls}"
echo "build output"
case "$*" in *"${failOn || 'NEVER-MATCHES'}"*) [ -n "${failOn}" ] && exit 3;; esac
${failStop ? 'case "$1" in builder) exit 4;; esac' : ''}
exit 0
`;
    writeFileSync(join(bin, 'container'), sh);
    chmodSync(join(bin, 'container'), 0o755);
  };
  const werk = (args: string[], path = `${bin}:${process.env.PATH}`) =>
    spawnSync(process.execPath, [CLI, '-C', root, ...args], { encoding: 'utf8', env: { ...process.env, PATH: path } });
  const cfg = (extra = '') => {
    writeFileSync(join(root, '.werk', 'config.toml'), `[agents.a]\nmodel = "m"\n[stages.intake]\nagent = "a"\n[stages.spec]\nagent = "a"\n[stages.build]\nagent = "a"\n[source]\nkind = "fixture"\ndir = "fixture"\n[gate]\ncommand = "true"\n[[reviewers]]\nname = "code"\nagent = "a"\n${extra}`);
  };
  const logged = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);
  const two = `[sandboxes.one]\nimage = "img-one"\n[sandboxes.two]\nimage = "img-two"\ncontainerfile = "two/Containerfile"\n`;

  it('builds in order, prints built lines and the json shape, and stops the builder', () => {
    fake();
    cfg(two);
    touch('.werk/Containerfile');
    touch('two/Containerfile');
    const r = werk(['sandbox', 'build']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'built img-one (sandbox one)\nbuilt img-two (sandbox two)\n');
    assert.match(r.stderr, /build output/);
    const c = logged();
    assert.equal(c.length, 4);
    assert.ok(c[0]!.includes('-t werk-base') && c[0]!.includes(`UID=${process.getuid!()}`) && c[0]!.includes(`GID=${process.getgid!()}`));
    assert.ok(c[1]!.includes('-t img-one') && c[1]!.endsWith(join(root, '.werk')));
    assert.ok(c[2]!.includes('-t img-two') && c[2]!.endsWith(join(root, 'two')));
    assert.equal(c[3], 'builder stop');
    const j = werk(['--json', 'sandbox', 'build', 'two']);
    assert.equal(j.status, 0, j.stderr);
    assert.deepEqual(JSON.parse(j.stdout), { base: 'werk-base', built: [{ sandbox: 'two', image: 'img-two' }] });
  });
  it('stops at a failing base build, still stops the builder', () => {
    fake('-t werk-base');
    cfg(two);
    touch('.werk/Containerfile');
    touch('two/Containerfile');
    const r = werk(['sandbox', 'build']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /werk-base/);
    assert.equal(r.stdout, '');
    assert.deepEqual(logged().map((l) => l.split(' ')[0]), ['build', 'builder']);
  });
  it('stops at a failing project build, naming the image', () => {
    fake('-t img-one');
    cfg(two);
    touch('.werk/Containerfile');
    touch('two/Containerfile');
    const r = werk(['--json', 'sandbox', 'build']);
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stdout).error, /img-one/);
    const c = logged();
    assert.equal(c.length, 3);
    assert.ok(!c.some((l) => l.includes('img-two')));
    assert.equal(c[2], 'builder stop');
  });
  it('warns, without changing the exit code, when the builder stop fails', () => {
    fake('', true);
    cfg(two);
    touch('.werk/Containerfile');
    touch('two/Containerfile');
    const r = werk(['sandbox', 'build']);
    assert.equal(r.status, 0);
    assert.match(r.stderr, /warning: container builder stop failed/);
  });
  it('exits 1 without container on PATH, 1 for a missing Containerfile with nothing run', () => {
    fake();
    cfg(two);
    touch('.werk/Containerfile');
    touch('two/Containerfile');
    const noContainer = werk(['sandbox', 'build'], '/nonexistent');
    assert.equal(noContainer.status, 1);
    assert.match(noContainer.stderr, /Apple container 1\.7\.1/);
    rmSync(join(root, 'two'), { recursive: true });
    const missing = werk(['sandbox', 'build']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /two\/Containerfile is missing; \/werk-setup/);
    assert.deepEqual(logged(), []);
  });
  it('exits 2 for usage errors and config errors, running nothing', () => {
    fake();
    cfg();
    assert.equal(werk(['sandbox', 'build']).status, 2);
    assert.match(werk(['sandbox', 'build']).stderr, /no \[sandboxes\] in the config/);
    cfg(two);
    for (const args of [['sandbox'], ['sandbox', 'foo'], ['sandbox', 'build', 'a', 'b']]) assert.equal(werk(args).status, 2, args.join(' '));
    const unknown = werk(['sandbox', 'build', 'nope']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /one, two/);
    assert.deepEqual(logged(), []);
  });
});

describe('shipped sandbox files', () => {
  const read = (rel: string) => readFileSync(new URL(rel, PKG), 'utf8');
  it('has a base Containerfile with the non-root agent user', () => {
    const f = read('sandbox/Containerfile');
    assert.match(f, /^FROM node:22$/m);
    assert.match(f, /^ARG UID$/m);
    assert.match(f, /^ARG GID$/m);
    assert.match(f, /useradd .*-u .*-g /);
    assert.match(f, /^USER agent$/m);
    assert.match(f, /^WORKDIR \/home\/agent$/m);
    assert.doesNotMatch(f, /\bgh\b|openssh|ssh|\.claude\b|^ENV /im);
    assert.ok(SHIPPED_SANDBOX.endsWith('/sandbox/') && existsSync(join(SHIPPED_SANDBOX, 'Containerfile')), SHIPPED_SANDBOX);
  });
  it('has managed settings that parse', () => {
    const s = JSON.parse(read('sandbox/managed-settings.json'));
    assert.equal(s.permissions.defaultMode, 'bypassPermissions');
    assert.equal(s.env.DISABLE_AUTOUPDATER, '1');
  });
  it('ships the sandbox folder', () => {
    assert.ok((JSON.parse(read('package.json')).files as string[]).includes('sandbox'));
  });
  it('has a starter Containerfile that builds on werk-base', () => {
    assert.match(read('skills/werk-setup/Containerfile.example'), /^(#.*\n)*FROM werk-base$/m);
    assert.ok(read('skills/werk-setup/Containerfile.example').split('\n').find((l) => !l.startsWith('#') && l.trim())!.startsWith('FROM werk-base'));
  });
});
