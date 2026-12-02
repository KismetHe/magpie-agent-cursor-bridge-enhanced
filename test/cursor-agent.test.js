import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {
  MARKER,
  WRAPPER_NAME,
  ENV_HOOK_BEGIN,
  ENV_HOOK_END,
  envText,
  envFileFor,
  writeAgentEnv,
  removeAgentEnv,
  wrapperText,
  wrapperPathFor,
  installWrapper,
  removeWrapper,
  shellConfigFor,
  shellHookStatus,
  installShellHook,
  removeShellHook,
  envHookText,
  envHookStatus,
  installEnvHook,
  removeEnvHook,
  statsigBootstrapCandidates,
  statsigLocalLoop,
  activeStatsigBootstrap,
  parseDaemonCommand,
  parseDaemonEnv,
  agentsWindowHealth,
  fixAgentsWindowLocalLoop,
  removeAgentsWindowLocalLoopFix,
  LOCAL_LOOP_GATE,
  LOCAL_LOOP_HASH,
  GATE_OVERRIDE_FILE,
  entryStatus,
  installEntry,
  removeEntry,
  agentExecutable,
  agentStatus
} from '../lib/cursor-agent.js';
import {cursorAgentCompatibility, CURSOR_AGENT_TESTED} from '../lib/compatibility.js';

function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-agent-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  return {base, home: path.join(base, 'home'), root: path.join(base, 'root')};
}

test('envText exports the proxy and CA for POSIX shells', () => {
  const text = envText({proxy: 'http://127.0.0.1:58160', caPath: "/tmp/it's/ca.crt"}, 'darwin');
  assert.match(text, /export HTTPS_PROXY='http:\/\/127\.0\.0\.1:58160'/);
  assert.match(text, /export NODE_EXTRA_CA_CERTS='\/tmp\/it'\\''s\/ca\.crt'/);
  assert.match(text, /export NODE_USE_ENV_PROXY=1/);
});

test('envText uses set for cmd.exe', () => {
  const text = envText({proxy: 'http://127.0.0.1:58160', caPath: 'C:\\ca\\ca.crt'}, 'win32');
  assert.match(text, /set "HTTPS_PROXY=http:\/\/127\.0\.0\.1:58160"/);
  assert.match(text, /set "NODE_EXTRA_CA_CERTS=C:\\ca\\ca\.crt"/);
  assert.match(text, /set "NODE_USE_ENV_PROXY=1"/);
});

test('envText stays empty without a proxy so the wrapper falls back to direct', () => {
  assert.equal(envText({}, 'darwin'), '');
  assert.equal(envText({caPath: '/tmp/ca.crt'}, 'win32'), '');
});

test('writeAgentEnv and removeAgentEnv round-trip', (t) => {
  const {root} = workspace(t);
  const file = writeAgentEnv(root, {proxy: 'http://127.0.0.1:58160', caPath: '/tmp/ca.crt'});
  assert.equal(file, envFileFor(root));
  assert.match(fs.readFileSync(file, 'utf8'), /HTTPS_PROXY/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  removeAgentEnv(root);
  assert.equal(fs.existsSync(file), false);
});

test('wrapperText sources the env file and execs the official CLI', () => {
  const text = wrapperText({root: '/tmp/root', plat: 'darwin'});
  assert.match(text, new RegExp(MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(text, /ENV_FILE='\/tmp\/root\/agent-env'/);
  assert.match(text, /\. "\$ENV_FILE"/);
  assert.match(text, /exec cursor-agent "\$@"/);
});

test('wrapperText for Windows calls the CMD env file', () => {
  const text = wrapperText({root: 'C:\\root', plat: 'win32'});
  assert.match(text, /^@echo off\r\n/);
  assert.match(text, /call "C:\\root\\agent-env\.cmd"/);
  assert.match(text, /cursor-agent %\*/);
});

test('the Windows wrapper marker is recognised as bridge-managed', (t) => {
  // Windows writes `rem Managed by Cursor Bridge`; the shared marker check
  // must still treat it as ours, otherwise install shows "not installed" and
  // remove leaves the file behind. The POSIX layout is used to place the text
  // so this stays runnable on macOS/Linux CI too.
  if (process.platform === 'win32') return;
  const {home, root} = workspace(t);
  const target = wrapperPathFor(root, home, 'darwin', {PATH: ''});
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, wrapperText({root, plat: 'win32'}));
  const status = agentStatus({root, home, plat: 'darwin', environment: {PATH: ''}});
  assert.equal(status.wrapperInstalled, true);
  assert.equal(status.wrapperFile, target);
});

test('installWrapper prefers ~/.local/bin when it is on PATH', (t) => {
  // Windows has no user-writable bin convention and writes a .cmd wrapper
  // into the install root; that path is covered by the wrapperText test.
  if (process.platform === 'win32') return;
  const {home, root} = workspace(t);
  const localBin = path.join(home, '.local', 'bin');
  fs.mkdirSync(localBin, {recursive: true});
  const result = installWrapper({root, home, environment: {PATH: [localBin, '/usr/bin'].join(path.delimiter)}});
  assert.equal(result.path, path.join(localBin, WRAPPER_NAME));
  assert.equal(result.onPath, true);
  assert.match(fs.readFileSync(result.path, 'utf8'), new RegExp(MARKER.slice(2)));
});

test('installWrapper falls back to the install root when no PATH directory is usable', (t) => {
  if (process.platform === 'win32') return;
  const {home, root} = workspace(t);
  const result = installWrapper({root, home, environment: {PATH: ''}});
  assert.equal(result.path, path.join(root, 'bin', WRAPPER_NAME));
  assert.equal(result.onPath, false);
});

test('installWrapper refuses to overwrite a file it did not create', (t) => {
  const {home, root} = workspace(t);
  const target = wrapperPathFor(root, home, process.platform, {PATH: ''});
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, '#!/bin/sh\necho mine\n');
  assert.throws(() => installWrapper({root, home, environment: {PATH: ''}}), /不是桥接生成的/);
});

test('removeWrapper leaves foreign files and removes generated ones', (t) => {
  const {home, root} = workspace(t);
  const target = wrapperPathFor(root, home, process.platform, {PATH: ''});
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, '#!/bin/sh\necho mine\n');
  assert.deepEqual(removeWrapper({root, home, environment: {PATH: ''}}), {removed: false, path: target});
  assert.equal(fs.existsSync(target), true);

  fs.writeFileSync(target, `${MARKER}\n`);
  assert.deepEqual(removeWrapper({root, home, environment: {PATH: ''}}), {removed: true, path: target});
  assert.equal(fs.existsSync(target), false);
});

test('agentExecutable finds cursor-agent on PATH', (t) => {
  if (process.platform === 'win32') return;
  const {base, home} = workspace(t);
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin, {recursive: true});
  const executable = path.join(bin, 'cursor-agent');
  fs.writeFileSync(executable, '#!/bin/sh\necho 2026.11.19-f005e9d\n');
  fs.chmodSync(executable, 0o755);
  assert.equal(agentExecutable({home, environment: {PATH: bin}}), executable);
});

test('installEntry replaces the official cursor-agent entry and removeEntry restores it', (t) => {
  if (process.platform === 'win32') return;
  const {base, home} = workspace(t);
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, {recursive: true});
  const officialTarget = path.join(base, 'official.js');
  fs.writeFileSync(officialTarget, '#!/bin/sh\necho official\n');
  fs.chmodSync(officialTarget, 0o755);
  const entry = path.join(bin, 'cursor-agent');
  fs.symlinkSync(officialTarget, entry);
  const root = path.join(base, 'root');

  const installed = installEntry({root, home, environment: {}});
  assert.equal(installed.installed, true);
  assert.equal(installed.changed, true);
  assert.match(fs.readFileSync(entry, 'utf8'), /Managed by Cursor Bridge/);
  assert.equal(fs.readlinkSync(path.join(bin, 'cursor-agent-official')), officialTarget);
  assert.equal(entryStatus({home, environment: {}}).installed, true);

  // Idempotent re-run.
  assert.equal(installEntry({root, home, environment: {}}).changed, false);

  // The wrapper execs the preserved official launcher.
  const run = spawnSync('/bin/sh', [entry], {encoding: 'utf8'});
  assert.match(run.stdout, /official/);

  // A CLI self-update recreates the symlink; setup repairs it by moving the
  // new target aside and reinstalling the wrapper.
  fs.rmSync(entry);
  fs.symlinkSync(officialTarget, entry);
  assert.equal(installEntry({root, home, environment: {}}).changed, true);

  const removed = removeEntry({home, environment: {}});
  assert.equal(removed.removed, true);
  assert.equal(fs.readlinkSync(entry), officialTarget);
});

test('agentStatus reports a missing CLI without throwing', (t) => {
  const {home, root} = workspace(t);
  const status = agentStatus({root, home, environment: {PATH: ''}});
  assert.equal(status.installed, false);
  assert.equal(status.version, null);
  assert.equal(status.compatibility.status, 'unknown');
  assert.equal(status.wrapperInstalled, false);
  assert.equal(status.envReady, false);
});

test('shell config follows SHELL and ZDOTDIR', () => {
  assert.equal(shellConfigFor({home: '/home/u', plat: 'darwin', environment: {SHELL: '/bin/bash'}}), path.posix.join('/home/u', '.bashrc'));
  assert.equal(shellConfigFor({home: '/home/u', plat: 'darwin', environment: {SHELL: '/bin/zsh'}}), path.posix.join('/home/u', '.zshrc'));
  assert.equal(shellConfigFor({home: '/home/u', plat: 'darwin', environment: {SHELL: '/bin/zsh', ZDOTDIR: '/zdot'}}), path.posix.join('/zdot', '.zshrc'));
  assert.equal(shellConfigFor({home: '/home/u', plat: 'darwin', environment: {SHELL: '/usr/bin/fish'}}), null);
  assert.equal(shellConfigFor({home: 'C:\\Users\\u', plat: 'win32', environment: {}}), null);
});

test('shell config prefers an existing bashrc when SHELL is unset', (t) => {
  const {home} = workspace(t);
  fs.mkdirSync(home, {recursive: true});
  fs.writeFileSync(path.join(home, '.bashrc'), '');
  // shellConfigFor builds POSIX paths for any non-win32 platform, so the
  // expectation must use posix.join even when the test runs on Windows.
  assert.equal(shellConfigFor({home, plat: 'darwin', environment: {}}), path.posix.join(home, '.bashrc'));
  fs.writeFileSync(path.join(home, '.zshrc'), '');
  assert.equal(shellConfigFor({home, plat: 'darwin', environment: {}}), path.posix.join(home, '.zshrc'));
});

test("shell hook is idempotent and keeps the user's rc content", (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\nexport PATH="$PATH:/x"\n');
  const first = installShellHook({root: '/tmp/root', file});
  assert.equal(first.supported, true);
  assert.equal(first.installed, true);
  assert.equal(first.changed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /# >>> cursor-bridge >>>/);
  assert.match(text, /cursor-agent\(\) \{/);
  assert.match(text, /command cursor-agent "\$@"/);
  assert.match(text, /export PATH="\$PATH:\/x"/);

  const second = installShellHook({root: '/tmp/root', file});
  assert.equal(second.changed, false);
  assert.equal((text.match(/# >>> cursor-bridge >>>/g) || []).length, 1);
});

test('removeShellHook deletes only the managed block', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\nexport PATH="$PATH:/x"\n');
  installShellHook({root: '/tmp/root', file});
  assert.equal(shellHookStatus({file}).installed, true);
  const result = removeShellHook({file});
  assert.equal(result.removed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /cursor-bridge/);
  assert.match(text, /export PATH="\$PATH:\/x"/);
  assert.equal(shellHookStatus({file}).installed, false);
  // Removing twice is a no-op rather than an error.
  assert.equal(removeShellHook({file}).removed, false);
});

test('env hook only injects while Cursor resolves its shell environment', () => {
  const text = envHookText({root: '/tmp/root', plat: 'darwin'});
  assert.match(text, /# >>> cursor-bridge agents-window >>>/);
  assert.match(text, /VSCODE_RESOLVING_ENVIRONMENT:-/);
  assert.match(text, /\. '\/tmp\/root\/agent-env'/);
  assert.match(text, /export NODE_USE_ENV_PROXY=1/);
  assert.match(text, /export NO_PROXY=/);
  assert.match(text, /# <<< cursor-bridge agents-window <<</);
  assert.equal(envHookText({root: '/tmp/root', plat: 'win32'}), '');
});

test('Agents Window hook survives the CLI takeover switch and removes independently', (t) => {
  // The rc-file blocks are POSIX-only; Windows has no shell hook to preserve.
  if (process.platform === 'win32') return;
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\n');
  assert.equal(installShellHook({root: '/tmp/root', file}).installed, true);
  const first = installEnvHook({root: '/tmp/root', file});
  assert.equal(first.supported, true);
  assert.equal(first.changed, true);
  assert.equal(envHookStatus({file}).installed, true);
  // Idempotent: a second install replaces the block instead of duplicating it.
  assert.equal(installEnvHook({root: '/tmp/root', file}).changed, false);
  let text = fs.readFileSync(file, 'utf8');
  assert.equal((text.match(/# >>> cursor-bridge agents-window >>>/g) || []).length, 1);

  // Switching the CLI takeover off must not remove the Agents Window injection.
  removeShellHook({file});
  text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /# >>> cursor-bridge >>>/);
  assert.match(text, /# >>> cursor-bridge agents-window >>>/);

  // Removing the env hook must leave the CLI takeover block alone.
  assert.equal(installShellHook({root: '/tmp/root', file}).installed, true);
  assert.equal(removeEnvHook({file}).removed, true);
  text = fs.readFileSync(file, 'utf8');
  assert.match(text, /# >>> cursor-bridge >>>/);
  assert.doesNotMatch(text, /agents-window/);
  assert.match(text, /# user config/);
  // Removing twice is a no-op rather than an error.
  assert.equal(removeEnvHook({file}).removed, false);
});

test('env hook install leaves an identical rc file untouched', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\n');
  // Exercise the POSIX logic on every runner; the hook itself is not offered
  // on Windows, so the default plat would return supported:false there.
  assert.equal(installEnvHook({root: '/tmp/root', file, plat: 'darwin'}).changed, true);
  const frozen = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(file, frozen, frozen);
  assert.equal(installEnvHook({root: '/tmp/root', file, plat: 'darwin'}).changed, false);
  assert.equal(Math.floor(fs.statSync(file).mtimeMs), frozen.getTime());
});

test('Statsig cache candidates cover both Grok Build layouts and the override dir', () => {
  const home = '/home/u';
  const plain = statsigBootstrapCandidates({home, environment: {}, plat: 'darwin'});
  assert.ok(plain.includes('/home/u/.grok/build-desktop/cloud-blobs/statsig-bootstrap.json'));
  assert.ok(plain.includes('/home/u/.molten-glass/cloud-blobs/statsig-bootstrap.json'));
  const custom = statsigBootstrapCandidates({home, environment: {MOLTEN_GLASS_DAEMON_DIR: '/custom/daemon'}, plat: 'darwin'});
  assert.equal(custom[0], '/custom/daemon/cloud-blobs/statsig-bootstrap.json');
  assert.deepEqual(statsigBootstrapCandidates({home, plat: 'win32'}), []);
});

test('the Statsig cache exposes local-loop under either the literal or hashed key', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'statsig.json');
  const write = (value) => {
    fs.writeFileSync(file, JSON.stringify(value));
    return statsigLocalLoop(file);
  };
  assert.equal(write({gates: {[LOCAL_LOOP_GATE]: true}}), true);
  assert.equal(write({gates: {[LOCAL_LOOP_HASH]: false}}), false);
  assert.equal(write({gates: {[LOCAL_LOOP_GATE]: {value: false}}}), false);
  assert.equal(write({gates: {}}), null);
  fs.writeFileSync(file, '{');
  assert.equal(statsigLocalLoop(file), null);
});

test('the active Statsig cache follows the daemon dir or the newest file', (t) => {
  const {base} = workspace(t);
  const managed = path.join(base, '.grok', 'build-desktop', 'cloud-blobs', 'statsig-bootstrap.json');
  const local = path.join(base, '.molten-glass', 'cloud-blobs', 'statsig-bootstrap.json');
  for (const file of [managed, local]) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify({gates: {}}));
  }
  const old = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(managed, old, old);
  fs.utimesSync(local, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
  // The helper joins with the POSIX separator (the mock platform is darwin),
  // so compare normalised paths to keep the Windows runner in agreement.
  assert.equal(path.normalize(activeStatsigBootstrap({home: base, environment: {}, plat: 'darwin'})), path.normalize(local));
  // An explicit daemon dir wins even when the other file is newer.
  assert.equal(path.normalize(activeStatsigBootstrap({home: base, environment: {MOLTEN_GLASS_DAEMON_DIR: path.join(base, '.grok', 'build-desktop')}, plat: 'darwin'})), path.normalize(managed));
  assert.equal(activeStatsigBootstrap({home: path.join(base, 'empty'), environment: {}, plat: 'darwin'}), null);
});

test('daemon probes recognise local-loop and only keep bridge variables', () => {
  assert.equal(parseDaemonCommand('grok-agents --local-loop').localLoop, true);
  assert.equal(parseDaemonCommand('grok-agents').localLoop, false);
  assert.equal(parseDaemonCommand('grok-agents --local-loop=1').localLoop, false);
  assert.deepEqual(
    parseDaemonEnv('FOO=bar HTTPS_PROXY=http://127.0.0.1:58160 NODE_EXTRA_CA_CERTS=/tmp/ca.crt NODE_USE_ENV_PROXY=1'),
    {HTTPS_PROXY: 'http://127.0.0.1:58160', NODE_EXTRA_CA_CERTS: '/tmp/ca.crt', NODE_USE_ENV_PROXY: '1'}
  );
});

test('Agents Window health names the layer that is actually wrong', () => {
  assert.equal(agentsWindowHealth({hookInstalled: false}), 'hook-missing');
  assert.equal(agentsWindowHealth({hookInstalled: true}), 'daemon-stopped');
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, command: 'grok-agents --local-loop', env: {HTTPS_PROXY: 'http://127.0.0.1:58160'}}), 'local-loop-on');
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, env: {}}), 'proxy-missing');
  // Direct 443 sockets belong to non-MITM domains and must not turn a healthy
  // daemon into a failure state.
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, env: {HTTPS_PROXY: 'http://127.0.0.1:58160'}}), 'ok');
});

test('local-loop repair merges the override, backs it up and restores it', (t) => {
  const {base} = workspace(t);
  const daemon = path.join(base, 'daemon');
  const statsig = path.join(daemon, 'cloud-blobs', 'statsig-bootstrap.json');
  fs.mkdirSync(path.dirname(statsig), {recursive: true});
  fs.writeFileSync(statsig, JSON.stringify({gates: {[LOCAL_LOOP_GATE]: true}}));
  const override = path.join(path.dirname(statsig), GATE_OVERRIDE_FILE);
  // A user override already present must survive the merge.
  fs.writeFileSync(override, JSON.stringify({other: {value: true}}));
  const environment = {MOLTEN_GLASS_DAEMON_DIR: daemon};
  const fixed = fixAgentsWindowLocalLoop({home: base, environment, plat: 'darwin'});
  assert.equal(fixed.ok, true);
  assert.equal(fixed.changed, true);
  const data = JSON.parse(fs.readFileSync(override, 'utf8'));
  assert.deepEqual(data.other, {value: true});
  assert.deepEqual(data[LOCAL_LOOP_GATE], {value: false, expiresAt: null});
  assert.equal(fs.existsSync(`${override}.cursor-bridge.bak`), true);
  assert.equal(fixAgentsWindowLocalLoop({home: base, environment, plat: 'darwin'}).changed, false);
  const restored = removeAgentsWindowLocalLoopFix({home: base, environment, plat: 'darwin'});
  assert.equal(restored.removed, true);
  assert.equal(restored.restored, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(override, 'utf8')), {other: {value: true}});
});

test('local-loop repair removes a file it created on its own', (t) => {
  const {base} = workspace(t);
  const daemon = path.join(base, 'daemon');
  const statsig = path.join(daemon, 'cloud-blobs', 'statsig-bootstrap.json');
  fs.mkdirSync(path.dirname(statsig), {recursive: true});
  fs.writeFileSync(statsig, JSON.stringify({gates: {}}));
  const environment = {MOLTEN_GLASS_DAEMON_DIR: daemon};
  assert.equal(fixAgentsWindowLocalLoop({home: base, environment, plat: 'darwin'}).ok, true);
  const override = path.join(path.dirname(statsig), GATE_OVERRIDE_FILE);
  assert.deepEqual(JSON.parse(fs.readFileSync(override, 'utf8'))[LOCAL_LOOP_GATE], {value: false, expiresAt: null});
  assert.equal(fs.existsSync(`${override}.cursor-bridge.bak`), false);
  assert.equal(removeAgentsWindowLocalLoopFix({home: base, environment, plat: 'darwin'}).removed, true);
  assert.equal(fs.existsSync(override), false);
  assert.equal(fs.existsSync(`${override}.cursor-bridge-created`), false);
});

test('cursor-agent compatibility uses its own tested build', () => {
  const tested = cursorAgentCompatibility('2026.11.19-f005e9d');
  assert.equal(tested.status, 'tested');
  assert.equal(tested.range, CURSOR_AGENT_TESTED.label);
  const older = cursorAgentCompatibility('2026.11.18-abc');
  assert.equal(older.status, 'older');
  const newer = cursorAgentCompatibility('2026.11.20-abc');
  assert.equal(newer.status, 'newer');
  assert.equal(cursorAgentCompatibility(null).status, 'unknown');
});
