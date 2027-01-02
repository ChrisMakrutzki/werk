// `werk sandbox build`: the argv plan, the CLI against a fake `container`, and the shipped files.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { repoSlug, sandboxImage } from '../src/config.js';
import { orphanedNetworks } from '../src/doctor.js';
import { StateStore } from '../src/state.js';
import { claudeConfigDir, containerName, DEFAULT_ALLOW, effectiveAllow, envFileContent, envFilePath, ensureOwnDir, hostPortsText, hostPortsWarning, commandExecArgs, execArgs, jobRunArgs, networkName, oneShotArgs, oneShotName, parseProbe, planSandboxBuild, proxyLogPath, readyJobContainer, removeJobSandbox, SandboxRefusal, SHIPPED_SANDBOX, startJobContainer, startLockPath, unsafeMarkerPath, verifyDir, volumeName } from '../src/sandbox.js';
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
  it('refuses root, whatever the config says', () => {
    touch('.werk/Containerfile');
    const uid = planSandboxBuild(withSandboxes({ a: {} }), root, shipped, 0, 20);
    assert.ok('error' in uid && uid.kind === 'usage' && /root/.test(uid.error) && /uid 0/.test(uid.error), JSON.stringify(uid));
    const gid = planSandboxBuild(withSandboxes({ a: {} }), root, shipped, 501, 0);
    assert.ok('error' in gid && gid.kind === 'usage' && /root/.test(gid.error) && /gid 0/.test(gid.error), JSON.stringify(gid));
    const both = planSandboxBuild(withSandboxes({ a: {} }), root, shipped, 0, 0);
    assert.ok('error' in both && /uid 0/.test(both.error), JSON.stringify(both));
    const bare = planSandboxBuild(config(), root, shipped, 0, 0);
    assert.ok('error' in bare && bare.kind === 'usage' && /root/.test(bare.error), JSON.stringify(bare));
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

describe('ensureOwnDir', () => {
  it('creates a missing dir and accepts a real one', () => {
    const d = join(root, 'a');
    ensureOwnDir(d);
    assert.ok(existsSync(d));
    ensureOwnDir(d);
  });
  it('refuses a symlink, a dangling symlink and a file, without following the link', () => {
    const target = join(root, 'target');
    mkdirSync(target);
    symlinkSync(target, join(root, 'link'));
    assert.throws(() => ensureOwnDir(join(root, 'link')), SandboxRefusal);
    symlinkSync(join(root, 'nowhere'), join(root, 'dangling'));
    assert.throws(() => ensureOwnDir(join(root, 'dangling')), SandboxRefusal);
    assert.ok(!existsSync(join(root, 'nowhere')), 'nothing created through the link');
    writeFileSync(join(root, 'file'), '');
    assert.throws(() => ensureOwnDir(join(root, 'file')), /not a directory owned by you/);
  });
});

describe('startJobContainer', () => {
  it('refuses a symlinked git hooks dir before any container run', async () => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Ada']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'ada@example.com']);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    rmSync(join(repo, '.git', 'hooks'), { recursive: true, force: true });
    symlinkSync(outside, join(repo, '.git', 'hooks'));
    const log = join(root, 'container.log');
    mkdirSync(join(root, 'bin'));
    writeFileSync(
      join(root, 'bin', 'container'),
      `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1 $2" in\n  "network inspect") [ -e "${root}/net" ] || exit 1; echo '[{"config":{"mode":"hostOnly"},"status":{"ipv4Gateway":"127.0.0.1","ipv4Subnet":"127.0.0.0/8"}}]';;\n  "network create") touch "${root}/net";;\n  "inspect "*) exit 1;;\nesac\n`,
    );
    chmodSync(join(root, 'bin', 'container'), 0o755);
    const env = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'), CLAUDE_CODE_OAUTH_TOKEN: 't' };
    const cfg = withSandboxes({ box: {} });
    await assert.rejects(startJobContainer({ root: repo, config: cfg, sandboxName: 'box', subject: { issue: 7 }, worktree: repo, log: join(root, 'run.log') }, env), (e: Error) => e instanceof SandboxRefusal && e.message.includes(join(repo, '.git', 'hooks')));
    assert.ok(!/^run /m.test(readFileSync(log, 'utf8')), 'no container run');
    assert.deepEqual(readdirSync(outside), []);
    assert.ok(!existsSync(envFilePath(repo, { issue: 7 }, undefined, env)));
  });
});

describe('startJobContainer mount race', () => {
  for (const swap of ['a symlink', 'a fresh directory']) it(`refuses a git hooks dir replaced by ${swap} during container run, removing the container`, async () => {
    const repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Ada']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'ada@example.com']);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    const hooks = join(repo, '.git', 'hooks');
    const log = join(root, 'container.log');
    mkdirSync(join(root, 'bin'));
    const replace = swap === 'a symlink' ? `ln -s "${outside}" "${hooks}"` : `mkdir "${hooks}"`;
    writeFileSync(
      join(root, 'bin', 'container'),
      `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1 $2" in\n  "network inspect") [ -e "${root}/net" ] || exit 1; echo '[{"config":{"mode":"hostOnly"},"status":{"ipv4Gateway":"127.0.0.1","ipv4Subnet":"127.0.0.0/8"}}]';;\n  "network create") touch "${root}/net";;\n  "inspect "*) exit 1;;\n  "run -d"*) rm -rf "${hooks}"; ${replace};;\nesac\n`,
    );
    chmodSync(join(root, 'bin', 'container'), 0o755);
    const env = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'), CLAUDE_CODE_OAUTH_TOKEN: 't' };
    const cfg = withSandboxes({ box: {} });
    await assert.rejects(startJobContainer({ root: repo, config: cfg, sandboxName: 'box', subject: { issue: 7 }, worktree: repo, log: join(root, 'run.log') }, env), (e: Error) => e instanceof SandboxRefusal && e.message.includes(hooks) && e.message.includes('changed'));
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    const run = calls.findIndex((c) => c.startsWith('run -d'));
    assert.ok(run >= 0 && calls.findIndex((c) => c === `delete --force ${containerName(repo, { issue: 7 })}`) > run, calls.join('\n'));
    assert.ok(!calls.some((c) => c.startsWith('exec ')), 'no probe, no setup');
    assert.ok(!existsSync(envFilePath(repo, { issue: 7 }, undefined, env)));
    assert.deepEqual(readdirSync(outside), []);
    assert.ok(!existsSync(unsafeMarkerPath(repo, { issue: 7 }, env)));
  });

  describe('when the container cannot be deleted', () => {
    const setup = (onRun = '') => {
      const repo = join(root, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 'Ada']);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 'ada@example.com']);
      const outside = join(root, 'outside');
      mkdirSync(outside);
      const hooks = join(repo, '.git', 'hooks');
      const log = join(root, 'container.log');
      const ran = join(root, 'ran');
      const delOk = join(root, 'delete-ok');
      mkdirSync(join(root, 'bin'));
      writeFileSync(
        join(root, 'bin', 'container'),
        `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1 $2" in\n  "network inspect") [ -e "${root}/net" ] || exit 1; echo '[{"config":{"mode":"hostOnly"},"status":{"ipv4Gateway":"127.0.0.1","ipv4Subnet":"127.0.0.0/8"}}]';;\n  "network create") touch "${root}/net";;\n  "inspect "*) [ -e "${ran}" ] && echo '[{"status":"running"}]' && exit 0; exit 1;;\n  "delete --force") [ -e "${delOk}" ] && rm -f "${ran}" && exit 0; echo boom >&2; exit 1;;\n  "run -d"*) touch "${ran}"; rm -rf "${hooks}"; ln -s "${outside}" "${hooks}"${onRun};;\nesac\n`,
      );
      chmodSync(join(root, 'bin', 'container'), 0o755);
      const env = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'), CLAUDE_CODE_OAUTH_TOKEN: 't' };
      const start = () => startJobContainer({ root: repo, config: withSandboxes({ box: {} }), sandboxName: 'box', subject: { issue: 7 }, worktree: repo, log: join(root, 'run.log') }, env);
      const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
      return { repo, hooks, env, start, calls, delOk, log, name: containerName(repo, { issue: 7 }), marker: unsafeMarkerPath(repo, { issue: 7 }, env) };
    };

    it('names the failed removal and marks the container', async () => {
      const t = setup();
      await assert.rejects(t.start(), (e: Error) => e instanceof SandboxRefusal && e.message.includes(t.hooks) && e.message.includes('changed') && e.message.includes(`could not remove container ${t.name}`) && e.message.includes('boom') && e.message.includes('will not be reused'));
      assert.ok(existsSync(t.marker));
      assert.ok(!t.calls().some((c) => c.startsWith('exec ')));
    });

    it('refuses to write the marker into a symlinked env folder', async () => {
      const outside2 = join(root, 'outside2');
      const folder = dirname(envFilePath(join(root, 'repo'), { issue: 7 }, undefined, { ...process.env, XDG_CACHE_HOME: join(root, 'cache') }));
      mkdirSync(outside2);
      const t = setup(`; mkdir -p "${dirname(folder)}"; rm -rf "${folder}"; ln -s "${outside2}" "${folder}"`);
      assert.equal(dirname(envFilePath(t.repo, { issue: 7 }, undefined, t.env)), folder);
      await assert.rejects(t.start(), (e: Error) => e instanceof SandboxRefusal && e.message.includes(t.hooks) && e.message.includes(`could not remove container ${t.name}`) && e.message.includes(`could not mark ${t.name} as unsafe`) && e.message.includes(folder) && !e.message.includes('will not be reused'));
      assert.ok(!readdirSync(outside2).includes('container.unsafe'));
    });

    it('does not reuse the marked container on the next start', async () => {
      const t = setup();
      await assert.rejects(t.start(), SandboxRefusal);
      const before = t.calls().length;
      await assert.rejects(t.start(), (e: Error) => e instanceof SandboxRefusal && e.message.includes(t.name) && e.message.includes(`container delete --force ${t.name}`));
      const after = t.calls().slice(before);
      assert.ok(after.includes(`delete --force ${t.name}`), after.join('\n'));
      assert.ok(!after.some((c) => c.startsWith('run -d') || c.startsWith('volume create') || c.startsWith('exec ')), after.join('\n'));
      assert.ok(existsSync(t.marker));
    });

    it('starts fresh once the delete succeeds', async () => {
      const t = setup();
      await assert.rejects(t.start(), SandboxRefusal);
      const before = t.calls().length;
      writeFileSync(t.delOk, '');
      rmSync(t.hooks, { recursive: true, force: true });
      mkdirSync(t.hooks);
      await assert.rejects(t.start(), SandboxRefusal);
      const after = t.calls().slice(before);
      const del = after.indexOf(`delete --force ${t.name}`);
      assert.ok(del >= 0 && after.findIndex((c) => c.startsWith('run -d')) > del, after.join('\n'));
      assert.ok(!existsSync(t.marker));
    });

    it('refuses cleanly when the marker cannot be removed after the delete', async () => {
      const t = setup();
      await assert.rejects(t.start(), SandboxRefusal);
      const before = t.calls().length;
      writeFileSync(t.delOk, '');
      chmodSync(dirname(t.marker), 0o500);
      try {
        await assert.rejects(t.start(), (e: Error) => e instanceof SandboxRefusal && e.message.includes(t.marker));
      } finally {
        chmodSync(dirname(t.marker), 0o700);
      }
      const after = t.calls().slice(before);
      assert.ok(after.includes(`delete --force ${t.name}`), after.join('\n'));
      assert.ok(!after.some((c) => c.startsWith('run -d') || c.startsWith('volume create') || c.startsWith('exec ')), after.join('\n'));
      assert.ok(existsSync(t.marker));
    });

    it('readyJobContainer refuses a marked running container', async () => {
      const t = setup();
      await assert.rejects(t.start(), SandboxRefusal);
      await assert.rejects(readyJobContainer({ root: t.repo, config: withSandboxes({ box: {} }), sandboxName: 'box', subject: { issue: 7 }, worktree: t.repo, log: join(root, 'run.log') }, t.env), SandboxRefusal);
    });
  });
});

describe('removeJobSandbox', () => {
  it('removes the per-process and legacy env files and the folder, but not a one-shot file', async () => {
    const env = { XDG_CACHE_HOME: join(root, 'cache'), PATH: '' };
    const folder = dirname(envFilePath(root, { issue: 7 }, undefined, env));
    mkdirSync(folder, { recursive: true });
    for (const f of ['container.123.env', 'container.env']) writeFileSync(join(folder, f), 'x');
    await removeJobSandbox(root, { issue: 7 }, env);
    assert.ok(!existsSync(folder));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'container.123.env'), 'x');
    writeFileSync(join(folder, 'container.spec.env'), 'x');
    await removeJobSandbox(root, { issue: 7 }, env);
    assert.deepEqual(readdirSync(folder), ['container.spec.env']);
  });
});

describe('container names', () => {
  it('derive from the project root, shared with the image name', () => {
    assert.equal(repoSlug('/home/me/My Repo!'), 'my-repo-');
    assert.equal(containerName('/p/My Repo', { issue: 7 }), 'werk-my-repo-7');
    assert.equal(volumeName('/p/werk', { issue: 7 }), 'werk-werk-7-node_modules');
    assert.equal(oneShotName('/p/werk', { issue: 7 }, 'intake'), 'werk-werk-7-intake');
    assert.equal(networkName('/p/My Repo', { issue: 7 }), containerName('/p/My Repo', { issue: 7 }));
    const box = withSandboxes({ box: {} }).sandboxes.box!;
    assert.equal(sandboxImage('box', box, '/p/My Repo'), `werk-${repoSlug('/p/My Repo')}`);
    assert.equal(envFilePath('/p/werk', { issue: 7 }, undefined, { XDG_CACHE_HOME: '/c' }, 4242), '/c/werk/werk/7/container.4242.env');
    assert.equal(envFilePath('/p/werk', { issue: 7 }, undefined, { XDG_CACHE_HOME: '/c' }), `/c/werk/werk/7/container.${process.pid}.env`);
    assert.equal(envFilePath('/p/werk', { issue: 7 }, 'spec', { XDG_CACHE_HOME: '/c' }), '/c/werk/werk/7/container.spec.env');
    assert.equal(envFilePath('/p/werk', { issue: 7 }, undefined, { XDG_CACHE_HOME: 'rel' }), envFilePath('/p/werk', { issue: 7 }, undefined, {}));
    if (process.platform === 'darwin') assert.equal(envFilePath('/p/werk', { issue: 7 }, undefined, {}), join(homedir(), 'Library', 'Caches', 'werk', 'werk', '7', `container.${process.pid}.env`));
    assert.equal(claudeConfigDir('/p/werk', { issue: 7 }), '/p/werk/.werk/state/7/claude');
  });
});

describe('names and paths by subject', () => {
  const env = { XDG_CACHE_HOME: '/c' };
  it('keeps the issue names', () => {
    const s = { issue: 12 };
    assert.equal(containerName('/p/werk', s), 'werk-werk-12');
    assert.equal(volumeName('/p/werk', s), 'werk-werk-12-node_modules');
    assert.equal(networkName('/p/werk', s), 'werk-werk-12');
    assert.equal(oneShotName('/p/werk', s, 'build'), 'werk-werk-12-build');
    assert.equal(claudeConfigDir('/p/werk', s), '/p/werk/.werk/state/12/claude');
    assert.equal(verifyDir('/p/werk', s), '/p/werk/.werk/state/12/verify');
    assert.equal(proxyLogPath('/p/werk', s), '/p/werk/.werk/state/12/proxy.log');
    assert.equal(envFilePath('/p/werk', s, 'build', env), '/c/werk/werk/12/container.build.env');
    assert.equal(unsafeMarkerPath('/p/werk', s, env), '/c/werk/werk/12/container.unsafe');
    assert.equal(startLockPath('/p/werk', s), '/p/werk/.werk/state/12.start.lock');
  });
  it('names a routine apart from any issue', () => {
    const s = { routine: 'deps' };
    assert.equal(containerName('/p/werk', s), 'werk-werk-routine-deps');
    assert.equal(volumeName('/p/werk', s), 'werk-werk-routine-deps-node_modules');
    assert.equal(networkName('/p/werk', s), 'werk-werk-routine-deps');
    assert.equal(oneShotName('/p/werk', s, 'routine'), 'werk-werk-routine-deps-routine');
    assert.equal(claudeConfigDir('/p/werk', s), '/p/werk/.werk/state/routines/deps/claude');
    assert.equal(verifyDir('/p/werk', s), '/p/werk/.werk/state/routines/deps/verify');
    assert.equal(proxyLogPath('/p/werk', s), '/p/werk/.werk/state/routines/deps/proxy.log');
    assert.equal(envFilePath('/p/werk', s, undefined, env, 4242), '/c/werk/werk/routines/deps/container.4242.env');
    assert.equal(envFilePath('/p/werk', s, 'routine', env), '/c/werk/werk/routines/deps/container.routine.env');
    assert.equal(unsafeMarkerPath('/p/werk', s, env), '/c/werk/werk/routines/deps/container.unsafe');
    assert.equal(startLockPath('/p/werk', s), '/p/werk/.werk/state/routines/deps.start.lock');
  });
  it('says a routine in the host-port warning, and an issue as before', () => {
    assert.match(hostPortsWarning({ issue: 12 }), /^werk: warning: #12: host ports are reachable/);
    assert.match(hostPortsWarning({ routine: 'deps' }), /^werk: warning: routine deps: host ports are reachable/);
  });

  it('builds the warning line from the shared text', () => {
    const listeners = [{ command: 'node', pid: 1, ports: [5173] }];
    for (const [subject, label] of [[{ issue: 12 }, '#12'], [{ routine: 'deps' }, 'routine deps']] as const) {
      for (const l of [[], listeners]) assert.equal(hostPortsWarning(subject, l), `werk: warning: ${label}: ${hostPortsText(l)}`);
    }
    for (const text of [hostPortsText(), hostPortsText(listeners)]) {
      assert.ok(text.startsWith('host ports are reachable from the sandbox'));
      assert.ok(!text.includes('werk: warning'));
    }
  });
});

describe('container argv', () => {
  const sandbox = { cpus: 2, memory: '4G', mounts: [{ path: '/opt/cache', readonly: true }, { path: '/opt/out', readonly: false }] };
  const job = { name: 'werk-w-7', volume: 'werk-w-7-node_modules', network: 'werk-w-7', image: 'werk-w', sandbox, worktree: '/wt/w-7', commonDir: '/r/.git', configDir: '/r/.werk/state/7/claude', verifyDir: '/r/.werk/state/7/verify' };
  const bind = (p: string, ro = false) => ['--mount', `type=bind,source=${p},target=${p}${ro ? ',readonly' : ''}`];

  it('starts the job container detached with every mount at its host path', () => {
    assert.deepEqual(jobRunArgs(job), [
      'run', '-d', '--name', 'werk-w-7', '--network', 'werk-w-7', '--no-dns', '--cpus', '2', '--memory', '4G',
      ...bind('/wt/w-7'), ...bind('/r/.git'), ...bind('/r/.git/hooks', true), ...bind('/r/.git/info', true),
      ...bind('/r/.werk/state/7/claude'), ...bind('/r/.werk/state/7/verify'), ...bind('/opt/cache', true), ...bind('/opt/out'),
      '-v', 'werk-w-7-node_modules:/wt/w-7/node_modules',
      'werk-w', 'sleep', 'infinity',
    ]);
  });

  it('leaves the git mounts and unset limits out', () => {
    const args = jobRunArgs({ ...job, commonDir: undefined, sandbox: { mounts: [] } });
    assert.deepEqual(args, ['run', '-d', '--name', 'werk-w-7', '--network', 'werk-w-7', '--no-dns', ...bind('/wt/w-7'), ...bind(job.configDir), ...bind(job.verifyDir), '-v', 'werk-w-7-node_modules:/wt/w-7/node_modules', 'werk-w', 'sleep', 'infinity']);
  });

  it('refuses a mount path with a comma', () => {
    assert.throws(() => jobRunArgs({ ...job, sandbox: { mounts: [{ path: '/a,b', readonly: true }] } }), SandboxRefusal);
  });

  it('execs a repo command with the env file, the token blanked, the WERK variables and a timeout wrapper', () => {
    assert.deepEqual(commandExecArgs('werk-w-7', '/f.env', '/wt/w-7', { WERK_ISSUE: '7', WERK_REVIEWER: 'lint' }, 30, 'npm test'), [
      'exec', '--env-file', '/f.env', '-e', 'CLAUDE_CODE_OAUTH_TOKEN=', '-e', 'WERK_ISSUE=7', '-e', 'WERK_REVIEWER=lint', '-w', '/wt/w-7', 'werk-w-7', 'timeout', '-k', '10', '30', 'sh', '-c', 'npm test',
    ]);
  });

  it('execs a shell command in the job container with the env file', () => {
    assert.deepEqual(execArgs('werk-w-7', '/f.env', '/wt/w-7', 'echo hi'), ['exec', '--env-file', '/f.env', '-w', '/wt/w-7', 'werk-w-7', 'sh', '-c', 'echo hi']);
  });

  it('runs a one-shot detached with the checkout read-only and the job state read-write, its command left to an exec', () => {
    const args = oneShotArgs({ name: 'werk-w-7-spec', network: 'werk-w-7', image: 'werk-w', sandbox, root: '/r', stateDir: '/r/.werk/state/7' });
    assert.deepEqual(args, [
      'run', '-d', '--rm', '--name', 'werk-w-7-spec', '--network', 'werk-w-7', '--no-dns', '-w', '/r', '--cpus', '2', '--memory', '4G',
      ...bind('/r', true), ...bind('/r/.werk/state/7'), ...bind('/opt/cache', true), ...bind('/opt/out'),
      'werk-w', 'sleep', 'infinity',
    ]);
    assert.ok(!args.includes('--env-file'));
  });
});

describe('live log folder', () => {
  it('is writable in no container', () => {
    const sandbox = { mounts: [{ path: '/opt/cache', readonly: true }, { path: '/opt/out', readonly: false }] };
    const live = dirname(new StateStore('/r').liveLogFile({ issue: 7 }, 'build'));
    const job = { name: 'werk-w-7', volume: 'v', network: 'n', image: 'i', sandbox, worktree: '/wt/w-7', commonDir: '/r/.git', configDir: '/r/.werk/state/7/claude', verifyDir: '/r/.werk/state/7/verify' };
    const shot = { name: 'o', network: 'n', image: 'i', sandbox, root: '/r', stateDir: '/r/.werk/state/7' };
    for (const args of [jobRunArgs(job), oneShotArgs(shot)]) {
      const rw = args.filter((a) => a.startsWith('type=bind,') && !a.endsWith(',readonly')).map((a) => /source=([^,]+)/.exec(a)![1]!);
      assert.ok(rw.length > 0);
      for (const src of rw) assert.ok(live !== src && !live.startsWith(`${src}/`), `${src} must not cover ${live}`);
    }
  });
});

describe('env file content', () => {
  const git = { name: 'Ada', email: 'ada@example.com' };
  const host: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: '/nonexistent-werk-config', CLAUDE_CODE_OAUTH_TOKEN: 'tok', GH_TOKEN: 'gh', GITHUB_TOKEN: 'gh2', SSH_AUTH_SOCK: '/sock', HOME: '/home/x', PATH: '/bin', EXTRA: 'e1' };

  const proxy = 'http://192.168.128.1:5555';
  const PROXY_KEYS = 'HTTP_PROXY=http://192.168.128.1:5555\nHTTPS_PROXY=http://192.168.128.1:5555\nhttp_proxy=http://192.168.128.1:5555\nhttps_proxy=http://192.168.128.1:5555\nNO_PROXY=localhost,127.0.0.1,::1\nno_proxy=localhost,127.0.0.1,::1\n';

  it('holds exactly the allowed keys, whatever else the host has set', () => {
    assert.equal(
      envFileContent({ env: [] }, host, git, '/c', proxy),
      `CLAUDE_CODE_OAUTH_TOKEN=tok\nGIT_AUTHOR_NAME=Ada\nGIT_AUTHOR_EMAIL=ada@example.com\nGIT_COMMITTER_NAME=Ada\nGIT_COMMITTER_EMAIL=ada@example.com\nCLAUDE_CONFIG_DIR=/c\n${PROXY_KEYS}`,
    );
  });

  describe('with a token store', () => {
    let xdg: string;
    beforeEach(() => {
      xdg = mkdtempSync(join(tmpdir(), 'werk-xdg-'));
      mkdirSync(join(xdg, 'werk'), { mode: 0o700 });
    });
    afterEach(() => rmSync(xdg, { recursive: true, force: true }));
    const stored = (mode: number) => {
      writeFileSync(join(xdg, 'werk', 'claude-token'), 'stored-tok\n', { mode });
      chmodSync(join(xdg, 'werk', 'claude-token'), mode);
      return { ...host, XDG_CONFIG_HOME: xdg, CLAUDE_CODE_OAUTH_TOKEN: '' };
    };

    it('takes the token from the store when the environment has none', () => {
      assert.ok(envFileContent({ env: [] }, stored(0o600), git, '/c', proxy).startsWith('CLAUDE_CODE_OAUTH_TOKEN=stored-tok\n'));
    });
    it('refuses an unsafe store as a SandboxRefusal naming the path', () => {
      const h = stored(0o644);
      assert.throws(() => envFileContent({ env: [] }, h, git, '/c', proxy), (e) => e instanceof SandboxRefusal && e.message.includes(join(xdg, 'werk', 'claude-token')));
    });
    it('does not read the store without a token: an unsafe one is no problem', () => {
      const out = envFileContent({ env: [] }, stored(0o644), git, '/c', proxy, false);
      assert.ok(!out.includes('CLAUDE_CODE_OAUTH_TOKEN'));
    });
  });

  it('keeps the proxy keys werk-owned: a sandbox env of the same name does not override them', () => {
    const out = envFileContent({ env: ['HTTPS_PROXY', 'no_proxy', 'EXTRA'] }, { ...host, HTTPS_PROXY: 'http://evil:1', no_proxy: '*' }, git, '/c', proxy);
    assert.ok(out.includes(PROXY_KEYS));
    assert.ok(!out.includes('evil') && !out.includes('no_proxy=*'));
    assert.equal(out.trim().split('\n').at(-1), 'EXTRA=e1');
  });

  it('adds the listed names that are set on the host', () => {
    const lines = envFileContent({ env: ['EXTRA', 'UNSET_ONE'] }, host, git, '/c', proxy).trim().split('\n');
    assert.equal(lines.at(-1), 'EXTRA=e1');
    assert.equal(lines.length, 13);
  });

  it('refuses a missing token, a missing git identity and a newline in a value', () => {
    assert.throws(() => envFileContent({ env: [] }, { ...host, CLAUDE_CODE_OAUTH_TOKEN: '' }, git, '/c', proxy), /no Claude token: set CLAUDE_CODE_OAUTH_TOKEN or run werk login/);
    const without = envFileContent({ env: [] }, { ...host, CLAUDE_CODE_OAUTH_TOKEN: '' }, git, '/c', proxy, false);
    assert.ok(!without.includes('CLAUDE_CODE_OAUTH_TOKEN'), 'a container that only runs repo commands gets no token and needs none');
    assert.ok(without.includes('GIT_AUTHOR_NAME=Ada'));
    assert.ok(!envFileContent({ env: [] }, host, git, '/c', proxy, false).includes(host.CLAUDE_CODE_OAUTH_TOKEN!), 'not even when the host has one');
    assert.throws(() => envFileContent({ env: [] }, host, { email: 'a@b' }, '/c', proxy), /user\.name/);
    assert.throws(() => envFileContent({ env: [] }, host, { name: 'Ada' }, '/c', proxy), /user\.email/);
    assert.throws(() => envFileContent({ env: [] }, host, { ...git, name: 'Ada\nEvil=1' }, '/c', proxy), /GIT_AUTHOR_NAME contains a newline/);
    assert.throws(() => envFileContent({ env: ['EXTRA'] }, { ...host, EXTRA: 'a\r\nb' }, git, '/c', proxy), /EXTRA contains a newline/);
  });
});

describe('sandbox allow', () => {
  const allow = (list: string[]) => () => withSandboxes({ box: { allow: list } });
  it('accepts host names and *. wildcards, defaulting to none', () => {
    assert.deepEqual(withSandboxes({ box: {} }).sandboxes.box!.allow, []);
    assert.deepEqual(allow(['registry.yarnpkg.com', '*.githubusercontent.com'])().sandboxes.box!.allow, ['registry.yarnpkg.com', '*.githubusercontent.com']);
  });
  it('rejects IP literals, ports, schemes, paths, uppercase, wildcards that are too wide, and duplicates, naming the entry', () => {
    for (const bad of ['1.2.3.4', '[::1]', '::1', 'host:443', 'https://x.com', 'x.com/path', 'Foo.com', '*', '*.com', 'a*.com', 'a..com', '-a.com', '2130706433', '127.1', '*.0.1', 'a.123']) {
      assert.throws(allow([bad]), (e: Error) => e.message.includes(`"${bad}"`) || e.message.includes(bad), bad);
    }
    assert.throws(allow(['a.com', 'b.com', 'a.com']), /duplicate allowed host "a\.com"/);
  });
  it('adds to DEFAULT_ALLOW without removing from it', () => {
    assert.deepEqual(DEFAULT_ALLOW, ['api.anthropic.com', 'statsig.anthropic.com', 'sentry.io', 'registry.npmjs.org']);
    assert.deepEqual(effectiveAllow({ allow: ['x.dev', 'sentry.io'] }), [...DEFAULT_ALLOW, 'x.dev']);
  });
});

describe('parseProbe', () => {
  it('continues on a blocked internet, noting whether a host port answered', () => {
    assert.deepEqual(parseProbe('{"internet":"blocked","host":"blocked"}\n'), { ok: true, hostOpen: false });
    assert.deepEqual(parseProbe('{"internet":"blocked","host":"open"}\n'), { ok: true, hostOpen: true });
  });
  it('aborts on an open internet, naming apple/container#2062', () => {
    const v = parseProbe('{"internet":"open","host":"blocked"}');
    assert.ok(!v.ok && /connected to 1\.1\.1\.1:443 directly; the network is not isolated \(apple\/container#2062\)/.test(v.reason));
  });
  it('names the target that connected, the IPv6 one included', () => {
    const v6 = parseProbe('{"internet":"open","via":"[2606:4700:4700::1111]:443","host":"blocked"}');
    assert.ok(!v6.ok && v6.reason.startsWith('network probe connected to [2606:4700:4700::1111]:443 directly;'), JSON.stringify(v6));
    const odd = parseProbe('{"internet":"open","via":"evil","host":"blocked"}');
    assert.ok(!odd.ok && odd.reason.startsWith('network probe connected to 1.1.1.1:443 directly;'));
  });
  it('aborts on anything else', () => {
    for (const bad of ['', 'node: not found', '{"internet":"maybe","host":"blocked"}', '{"internet":"blocked"}', '[]', 'null']) {
      const v = parseProbe(bad);
      assert.ok(!v.ok && v.reason.startsWith('network probe failed: '), bad);
    }
  });
});

describe('orphanedNetworks', () => {
  it('picks job networks of a done, rejected or unknown job, and nothing else', () => {
    const jobs = [{ issue: 7, stage: 'build' }, { issue: 8, stage: 'done' }, { issue: 9, stage: 'rejected' }];
    const p = `werk-${repoSlug('/p/w')}`;
    assert.deepEqual(orphanedNetworks([`${p}-7`, `${p}-8`, `${p}-9`, `${p}-10`, `${p}-8-spec`, 'werk-other-8', 'default'], '/p/w', jobs), [`${p}-8`, `${p}-9`, `${p}-10`]);
  });
});
