import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import platform from './platform.js';
import {cursorAgentCompatibility} from './compatibility.js';
import {atomic} from './settings.js';

// cursor-agent is the CLI sibling of the Cursor IDE. It does not read the IDE's
// settings.json, so the bridge cannot route it with http.proxy; the only
// injection point is the HTTPS_PROXY environment variable. This module owns the
// two artifacts that make that injection durable:
//
//   agent-env        a tiny shell/CMD file the supervisor rewrites whenever the
//                    proxy port changes (and removes when the bridge stops);
//   cursor-agent-bridge
//                    a wrapper that sources agent-env and then execs the real
//                    cursor-agent. The official binary is never modified, so an
//                    upgrade or `cursor-agent login` keeps working unchanged.
//
// The wrapper name is deliberately different from `cursor-agent`: exec-ing the
// same name would resolve to the wrapper again and recurse.
export const ENV_FILE = 'agent-env';
export const ENV_FILE_WIN = 'agent-env.cmd';
export const WRAPPER_NAME = 'cursor-agent-bridge';
export const ENTRY_NAME = 'cursor-agent';
export const ENTRY_BACKUP = 'cursor-agent-official';
// Only files that carry this marker are ever overwritten or deleted.
export const MARKER = '# Managed by Cursor Bridge';
// Shell hooks use their own begin/end markers so the block can be replaced or
// removed without touching anything else in the user's rc file.
export const HOOK_BEGIN = '# >>> cursor-bridge >>>';
export const HOOK_END = '# <<< cursor-bridge <<<';
// The Agents Window hook has a separate marker: it must survive the CLI
// takeover switch, which removes only the block above.
export const ENV_HOOK_BEGIN = '# >>> cursor-bridge agents-window >>>';
export const ENV_HOOK_END = '# <<< cursor-bridge agents-window <<<';

const joinFor = (plat) => (plat === 'win32' ? path.win32 : path.posix);
const isWin = (plat) => plat === 'win32';

function quotePosix(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function envFileFor(root, plat = platform.platform) {
  return joinFor(plat).join(root, isWin(plat) ? ENV_FILE_WIN : ENV_FILE);
}

// A POSIX env file is sourced by the wrapper; a Windows one is CALLed. Both
// only export what the supervisor actually knows: writing NODE_EXTRA_CA_CERTS
// before the CA exists would make Node refuse to start at all.
export function envText({proxy, caPath} = {}, plat = platform.platform) {
  const lines = [];
  if (!proxy) return '';
  if (isWin(plat)) {
    lines.push(`set "HTTPS_PROXY=${proxy}"`);
    if (caPath) lines.push(`set "NODE_EXTRA_CA_CERTS=${caPath}"`);
    lines.push('set "NODE_USE_ENV_PROXY=1"');
  } else {
    lines.push(`export HTTPS_PROXY=${quotePosix(proxy)}`);
    if (caPath) lines.push(`export NODE_EXTRA_CA_CERTS=${quotePosix(caPath)}`);
    lines.push('export NODE_USE_ENV_PROXY=1');
  }
  return `${lines.join('\n')}\n`;
}

export function writeAgentEnv(root, {proxy, caPath} = {}, plat = platform.platform) {
  const file = envFileFor(root, plat);
  const text = envText({proxy, caPath}, plat);
  if (!text) {
    removeAgentEnv(root, plat);
    return null;
  }
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  fs.writeFileSync(file, text, {mode: 0o600});
  try { fs.chmodSync(file, 0o600); } catch { /* best effort outside POSIX */ }
  return file;
}

export function removeAgentEnv(root, plat = platform.platform) {
  try { fs.rmSync(envFileFor(root, plat), {force: true}); } catch { /* already gone */ }
}

// The wrapper is generated at runtime rather than shipped: stage() excludes
// bin/ from the release payload, and the env file path belongs to the install
// root, which is only known once the supervisor is running.
export function wrapperDirFor(root, home = os.homedir(), plat = platform.platform, environment = process.env) {
  const p = joinFor(plat);
  if (isWin(plat)) return p.join(root, 'bin');
  // ~/.local/bin is the convention both Cursor and most CLI installers use;
  // only prefer it when it is already on PATH, otherwise the link would be
  // invisible to the user's shell.
  const localBin = p.join(home, '.local', 'bin');
  const dirs = String(environment.PATH || '').split(p.delimiter).map((dir) => p.normalize(dir)).filter(Boolean);
  return dirs.includes(p.normalize(localBin)) ? localBin : p.join(root, 'bin');
}

export function wrapperPathFor(root, home = os.homedir(), plat = platform.platform, environment = process.env) {
  const p = joinFor(plat);
  return p.join(wrapperDirFor(root, home, plat, environment), isWin(plat) ? `${WRAPPER_NAME}.cmd` : WRAPPER_NAME);
}

function samePath(left, right, plat) {
  const p = joinFor(plat);
  const a = p.normalize(String(left || ''));
  const b = p.normalize(String(right || ''));
  return isWin(plat) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// setup decides where to install the wrapper from the PATH it inherits, while
// launchd/systemd and Magpie start with a minimal PATH. The same bridge can
// therefore compute different wrapper paths in different processes, so
// identity must come from the files on disk, not from the caller's PATH.
export function wrapperCandidatesFor(root, home = os.homedir(), plat = platform.platform) {
  const p = joinFor(plat);
  if (isWin(plat)) return [p.join(root, 'bin', `${WRAPPER_NAME}.cmd`)];
  return [
    p.join(home, '.local', 'bin', WRAPPER_NAME),
    p.join(root, 'bin', WRAPPER_NAME)
  ];
}

export function installedWrapperFor(root, home = os.homedir(), plat = platform.platform) {
  return wrapperCandidatesFor(root, home, plat).find((candidate) => readMarker(candidate)) || null;
}

// A path counts as ours when the file carries the marker, or when the file is
// gone but sits where setup installs it (another caller may name the other
// candidate). A file the user created themselves is never ours.
export function isBridgeWrapper(file, {root, home = os.homedir(), plat = platform.platform} = {}) {
  if (!file || typeof file !== 'string') return false;
  if (readMarker(file)) return true;
  try { fs.statSync(file); return false; } catch { /* missing file */ }
  return wrapperCandidatesFor(root, home, plat).some((candidate) => samePath(candidate, file, plat));
}

export function wrapperText({root, plat = platform.platform}) {
  const envFile = envFileFor(root, plat);
  if (isWin(plat)) {
    // CRLF keeps cmd.exe from mis-parsing the marker comment.
    return `@echo off\r\nrem ${MARKER.slice(2)}\r\nif exist "${envFile}" call "${envFile}"\r\ncursor-agent %*\r\n`;
  }
  return `#!/bin/sh\n${MARKER}\nENV_FILE=${quotePosix(envFile)}\n[ -f "$ENV_FILE" ] && . "$ENV_FILE"\nexec cursor-agent "$@"\n`;
}

function readMarker(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    // POSIX wrappers carry the "# Managed by..." marker. cmd.exe cannot parse
    // a leading "#", so the Windows wrapper stores the same text after `rem`.
    // Both spellings must count as ours, otherwise Windows never recognises
    // (or removes) a wrapper it created itself.
    return text.includes(MARKER) || text.includes(`rem ${MARKER.slice(2)}`);
  } catch { return false; }
}

// A same-name shell function is the only way to make plain `cursor-agent`
// pick up the proxy without replacing the official binary: `command
// cursor-agent` bypasses the function and calls the real executable. It only
// applies to interactive shells, which is exactly where a user types the CLI;
// scripts and IDE integrations keep their own environment.
export function shellConfigFor({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  if (isWin(plat)) return null;
  const p = joinFor(plat);
  const shell = String(environment.SHELL || '');
  if (shell.endsWith('/bash')) return p.join(home, '.bashrc');
  // fish has different function syntax; do not write a POSIX block into it.
  if (shell.endsWith('/fish')) return null;
  const dir = environment.ZDOTDIR ? p.join(environment.ZDOTDIR) : home;
  const zshrc = p.join(dir, '.zshrc');
  // setup also runs from a service/launcher where SHELL is unset; prefer an
  // rc file that already exists instead of creating a zshrc for a bash user.
  if (!shell) {
    const bashrc = p.join(home, '.bashrc');
    try { if (!fs.existsSync(zshrc) && fs.existsSync(bashrc)) return bashrc; } catch { /* fall through */ }
  }
  return zshrc;
}

export function shellHookText({root, home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const envFile = envFileFor(root, plat);
  return [
    HOOK_BEGIN,
    '# Managed by Cursor Bridge: route cursor-agent through the local bridge.',
    'cursor-agent() {',
    `  ENV_FILE=${quotePosix(envFile)}`,
    '  [ -f "$ENV_FILE" ] && . "$ENV_FILE"',
    '  command cursor-agent "$@"',
    '}',
    HOOK_END
  ].join('\n');
}

function withoutHook(text) {
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\n?${escape(HOOK_BEGIN)}[\\s\\S]*?${escape(HOOK_END)}\\n?`, 'g');
  return text.replace(pattern, '\n');
}

export function shellHookStatus({home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, installed: false};
  let installed = false;
  try { installed = fs.readFileSync(target, 'utf8').includes(HOOK_BEGIN); } catch { /* rc file may not exist yet */ }
  return {supported: true, path: target, installed};
}

export function installShellHook({root, home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, installed: false};
  let current = '';
  try { current = fs.readFileSync(target, 'utf8'); } catch { /* create it below */ }
  // Replacing an existing block makes the switch idempotent and lets an
  // upgrade refresh the env path without duplicating the function.
  const base = withoutHook(current).replace(/\n+$/, '');
  const next = `${base ? `${base}\n\n` : ''}${shellHookText({root, plat, environment})}\n`;
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, next, {mode: 0o644});
  return {supported: true, path: target, installed: true, changed: next !== current};
}

export function removeShellHook({home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, removed: false};
  let current;
  try { current = fs.readFileSync(target, 'utf8'); } catch { return {supported: true, path: target, removed: false}; }
  if (!current.includes(HOOK_BEGIN)) return {supported: true, path: target, removed: false};
  const next = withoutHook(current).replace(/\n{3,}/g, '\n\n');
  fs.writeFileSync(target, next, {mode: 0o644});
  return {supported: true, path: target, removed: true};
}

// Cursor resolves its login shell environment at startup and hands the result
// to its own main process. The Agents Window daemon (`grok-agents`) reads
// neither settings.json nor the bridge's http.proxy, so this guarded block is
// the only injection point: normal terminals and other apps stay direct.
export function envHookText({root, plat = platform.platform} = {}) {
  if (isWin(plat)) return '';
  const envFile = quotePosix(envFileFor(root, plat));
  return [
    ENV_HOOK_BEGIN,
    "# Managed by Cursor Bridge: expose the bridge proxy to Cursor's own",
    '# process environment only while Cursor resolves the login shell environment.',
    `if [ "\${VSCODE_RESOLVING_ENVIRONMENT:-}" = "1" ] && [ -f ${envFile} ]; then`,
    `  . ${envFile}`,
    '  export NODE_USE_ENV_PROXY=1',
    '  export NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1,localhost,::1"',
    'fi',
    ENV_HOOK_END
  ].join('\n');
}

function withoutEnvHook(text) {
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\n?${escape(ENV_HOOK_BEGIN)}[\\s\\S]*?${escape(ENV_HOOK_END)}\\n?`, 'g');
  return text.replace(pattern, '\n');
}

export function installEnvHook({root, home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  if (isWin(plat)) return {supported: false, path: null, installed: false};
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, installed: false};
  let current = '';
  try { current = fs.readFileSync(target, 'utf8'); } catch { /* create it below */ }
  const base = withoutEnvHook(current).replace(/\n+$/, '');
  const next = `${base ? `${base}\n\n` : ''}${envHookText({root, plat})}\n`;
  // The supervisor calls this on every start so an upgrade that only replaced
  // the plugin (magpie plugin update does not run setup) still gets the block.
  // Rewriting an identical rc file would change its mtime for no reason.
  if (next === current) return {supported: true, path: target, installed: true, changed: false};
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, next, {mode: 0o644});
  return {supported: true, path: target, installed: true, changed: true};
}

export function removeEnvHook({home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  if (isWin(plat)) return {supported: false, path: null, removed: false};
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, removed: false};
  let current;
  try { current = fs.readFileSync(target, 'utf8'); } catch { return {supported: true, path: target, removed: false}; }
  if (!current.includes(ENV_HOOK_BEGIN)) return {supported: true, path: target, removed: false};
  const next = withoutEnvHook(current).replace(/\n{3,}/g, '\n\n');
  fs.writeFileSync(target, next, {mode: 0o644});
  return {supported: true, path: target, removed: true};
}

export function envHookStatus({home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  if (isWin(plat)) return {supported: false, path: null, installed: false};
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, installed: false};
  let installed = false;
  try { installed = fs.readFileSync(target, 'utf8').includes(ENV_HOOK_BEGIN); } catch { /* rc file may not exist yet */ }
  return {supported: true, path: target, installed};
}

// Some launchers (notably Orca's chat) spawn the CLI by its bare name and
// ignore every per-agent setting, so the only reliable injection point is the
// PATH entry itself. Replacing ~/.local/bin/cursor-agent keeps the official
// executable untouched: it is renamed to cursor-agent-official and the wrapper
// execs it after loading agent-env. A CLI self-update recreates the symlink,
// which setup detects and repairs by running installEntry again.
export function entryPathsFor({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  if (isWin(plat)) return null;
  const p = joinFor(plat);
  const dir = p.join(home, '.local', 'bin');
  return {dir, entry: p.join(dir, ENTRY_NAME), backup: p.join(dir, ENTRY_BACKUP)};
}

export function entryWrapperText({root, plat = platform.platform}) {
  const envFile = envFileFor(root, plat);
  return [
    '#!/bin/sh',
    MARKER,
    `ENV_FILE=${quotePosix(envFile)}`,
    '[ -f "$ENV_FILE" ] && . "$ENV_FILE"',
    'OFFICIAL="$(dirname "$0")/cursor-agent-official"',
    '[ -x "$OFFICIAL" ] || OFFICIAL=cursor-agent',
    'exec "$OFFICIAL" "$@"'
  ].join('\n') + '\n';
}

function entryIsWrapper(file) {
  try { return fs.readFileSync(file, 'utf8').includes(MARKER); } catch { return false; }
}

export function entryStatus({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const paths = entryPathsFor({home, plat, environment});
  if (!paths) return {supported: false, installed: false, entry: null, backup: null};
  return {
    supported: true,
    entry: paths.entry,
    backup: paths.backup,
    installed: entryIsWrapper(paths.entry),
    entryPresent: fs.existsSync(paths.entry),
    officialPresent: fs.existsSync(paths.backup)
  };
}

export function installEntry({root, home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const paths = entryPathsFor({home, plat, environment});
  if (!paths) return {supported: false, installed: false};
  const {entry, backup} = paths;
  if (!fs.existsSync(entry)) {
    // There is nothing to intercept: the CLI is not installed in the
    // conventional location, or a previous install already moved it.
    return {supported: true, installed: false, reason: 'missing', path: entry};
  }
  if (entryIsWrapper(entry)) {
    return {supported: true, installed: true, path: entry, backup, changed: false, officialPresent: fs.existsSync(backup)};
  }
  // The entry is the official launcher (usually a symlink into the versioned
  // install). Move it aside so the wrapper can take its name.
  if (fs.existsSync(backup)) fs.rmSync(backup, {force: true});
  fs.renameSync(entry, backup);
  fs.writeFileSync(entry, entryWrapperText({root, plat}), {mode: 0o755});
  try { fs.chmodSync(entry, 0o755); } catch { /* best effort */ }
  return {supported: true, installed: true, path: entry, backup, changed: true, officialPresent: true};
}

export function removeEntry({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const paths = entryPathsFor({home, plat, environment});
  if (!paths) return {supported: false, removed: false};
  const {entry, backup} = paths;
  if (!entryIsWrapper(entry)) return {supported: true, removed: false, path: entry};
  if (!fs.existsSync(backup)) return {supported: true, removed: false, path: entry, reason: 'missing-backup'};
  fs.rmSync(entry, {force: true});
  fs.renameSync(backup, entry);
  return {supported: true, removed: true, path: entry};
}

export function installWrapper({root, home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const target = wrapperPathFor(root, home, plat, environment);
  if (fs.existsSync(target) && !readMarker(target)) {
    throw new Error(`已存在同名文件且不是桥接生成的：${target}`);
  }
  fs.mkdirSync(path.dirname(target), {recursive: true, mode: 0o700});
  fs.writeFileSync(target, wrapperText({root, plat}), {mode: 0o755});
  if (!isWin(plat)) {
    try { fs.chmodSync(target, 0o755); } catch { /* best effort */ }
  }
  const dirs = String(environment.PATH || '').split(joinFor(plat).delimiter)
    .map((dir) => joinFor(plat).normalize(dir)).filter(Boolean);
  return {path: target, onPath: dirs.includes(joinFor(plat).normalize(path.dirname(target)))};
}

export function removeWrapper({root, home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const target = wrapperPathFor(root, home, plat, environment);
  // A file the user created themselves must survive uninstall untouched.
  if (!readMarker(target)) return {removed: false, path: target};
  try {
    fs.rmSync(target, {force: true});
    return {removed: true, path: target};
  } catch {
    return {removed: false, path: target};
  }
}

// Cursor's installer links `cursor-agent` into ~/.local/bin, but a custom or
// portable install may only have the versioned directory. PATH wins; the
// versioned fallback keeps a fresh login shell working.
export function agentExecutable({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const found = platform.findExecutable(isWin(plat) ? ['cursor-agent.exe', 'cursor-agent.cmd', 'cursor-agent'] : ['cursor-agent'], {plat, environment});
  if (found) return found;
  const p = joinFor(plat);
  const versions = p.join(home, '.local', 'share', 'cursor-agent', 'versions');
  try {
    const entries = fs.readdirSync(versions)
      .filter((name) => /^\d{4}\.\d{2}\.\d{2}/.test(name))
      .sort()
      .reverse();
    for (const name of entries) {
      const candidate = p.join(versions, name, isWin(plat) ? 'cursor-agent.exe' : 'cursor-agent');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* no versioned install */ }
  return null;
}

// --version starts a full Node process (~1 s), and the console polls status
// every few seconds, so the answer is cached briefly.
let versionCache = {key: '', at: 0, value: null};
export function agentVersion(executable, {timeout = 8000} = {}) {
  if (!executable) return null;
  if (versionCache.key === executable && Date.now() - versionCache.at < 60000) return versionCache.value;
  let value = null;
  try {
    const result = spawnSync(executable, ['--version'], {encoding: 'utf8', timeout, windowsHide: true});
    const text = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    const match = text.match(/\d{4}\.\d{2}\.\d{2}(?:-[0-9a-z]+)?/i);
    value = match ? match[0] : (text ? text.split(/\s+/)[0] : null);
  } catch { /* report "not detected" instead of failing the console */ }
  versionCache = {key: executable, at: Date.now(), value};
  return value;
}

function shellCommand({proxy, caPath, plat}) {
  if (!proxy) return '';
  if (isWin(plat)) {
    return `set "HTTPS_PROXY=${proxy}"${caPath ? ` && set "NODE_EXTRA_CA_CERTS=${caPath}"` : ''} && cursor-agent`;
  }
  return `HTTPS_PROXY=${quotePosix(proxy)}${caPath ? ` NODE_EXTRA_CA_CERTS=${quotePosix(caPath)}` : ''} cursor-agent`;
}

export function agentStatus({root, home = os.homedir(), plat = platform.platform, environment = process.env, proxy = null, caPath = null} = {}) {
  const executable = agentExecutable({home, plat, environment});
  const version = agentVersion(executable);
  const compatibility = cursorAgentCompatibility(version);
  const envFile = envFileFor(root, plat);
  // Report the wrapper that actually exists; another process may have
  // installed it under a candidate this process' PATH would not choose.
  const installedWrapper = installedWrapperFor(root, home, plat);
  const wrapperFile = installedWrapper || wrapperPathFor(root, home, plat, environment);
  const wrapperInstalled = !!installedWrapper;
  let envReady = false;
  try { envReady = fs.statSync(envFile).size > 0; } catch { /* bridge stopped */ }
  const p = joinFor(plat);
  const dirs = String(environment.PATH || '').split(p.delimiter).map((dir) => p.normalize(dir)).filter(Boolean);
  return {
    installed: !!executable,
    executable,
    version,
    compatibility,
    envFile,
    envReady,
    proxy,
    caPath,
    wrapperFile,
    wrapperInstalled,
    wrapperOnPath: wrapperInstalled && dirs.includes(p.normalize(path.dirname(wrapperFile))),
    // Shown verbatim in the console: the wrapper when present, otherwise the
    // one-off environment prefix so a user can try it before installing.
    command: wrapperInstalled ? WRAPPER_NAME : shellCommand({proxy, caPath, plat}),
    oneShot: shellCommand({proxy, caPath, plat}),
    shellHook: shellHookStatus({home, plat, environment}),
    envHook: envHookStatus({home, plat, environment}),
    entry: entryStatus({home, plat, environment})
  };
}

// The Agents Window daemon (`grok-agents`) is the one part of Grok Build that
// never reads settings.json, so "is it actually using the bridge?" cannot be
// answered from our own configuration. These helpers read the live process:
// its command line, its proxy variables and the Statsig cache it starts from.
// They are read-only and never feed anything back into Grok Build.
export const AGENTS_WINDOW_DAEMON = 'grok-agents';
export const LOCAL_LOOP_GATE = 'agent_host_local_loop';
// Cursor's client hashes gate names as `hash * 31 + charCode`, truncated to
// u32; Molten looks the gate up by this decimal key.
export const LOCAL_LOOP_HASH = '1967931573';
export const GATE_OVERRIDE_FILE = 'feature-flag-overrides.json';

// Managed Grok Build keeps the daemon state under ~/.grok/build-desktop, the
// standalone build under ~/.molten-glass. MOLTEN_GLASS_DAEMON_DIR wins when a
// user moved it; accept both the daemon root and its cloud-blobs child.
export function statsigBootstrapCandidates({home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  if (isWin(plat)) return [];
  const p = joinFor(plat);
  const dirs = [];
  const custom = String(environment.MOLTEN_GLASS_DAEMON_DIR || '').trim();
  if (custom) dirs.push(custom);
  dirs.push(p.join(home, '.grok', 'build-desktop'));
  dirs.push(p.join(home, '.molten-glass'));
  const files = [];
  for (const dir of [...new Set(dirs)]) {
    files.push(p.join(dir, 'cloud-blobs', 'statsig-bootstrap.json'));
    files.push(p.join(dir, 'statsig-bootstrap.json'));
  }
  return [...new Set(files)];
}

// The cache stores gates by literal name; older builds may only carry the
// hashed key, and some versions wrap the value as `{value: false}`. Return
// null when neither is present so the caller can tell "unknown" apart from a
// real false.
export function statsigLocalLoop(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const gates = data?.gates;
    if (!gates || typeof gates !== 'object' || Array.isArray(gates)) return null;
    const raw = Object.hasOwn(gates, LOCAL_LOOP_GATE) ? gates[LOCAL_LOOP_GATE] : gates[LOCAL_LOOP_HASH];
    if (typeof raw === 'boolean') return raw;
    if (raw && typeof raw === 'object' && typeof raw.value === 'boolean') return raw.value;
    return null;
  } catch { return null; }
}

// Both the managed (`~/.grok/build-desktop`) and standalone
// (`~/.molten-glass`) layouts can exist after a user switches builds. Prefer
// an explicit MOLTEN_GLASS_DAEMON_DIR, otherwise the file Grok Build wrote
// most recently — that is the one the running daemon is reading.
export function activeStatsigBootstrap({home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  const existing = statsigBootstrapCandidates({home, environment, plat}).filter((file) => fs.existsSync(file));
  if (!existing.length) return null;
  const custom = String(environment.MOLTEN_GLASS_DAEMON_DIR || '').trim();
  if (custom) {
    const own = existing.find((file) => file.startsWith(custom));
    if (own) return own;
  }
  const mtime = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
  return existing.sort((left, right) => mtime(right) - mtime(left))[0];
}

export function parseDaemonCommand(command) {
  return {localLoop: /(^|\s)--local-loop(\s|$)/.test(String(command || ''))};
}

// `ps eww` and /proc/<pid>/environ both expose KEY=value tokens. Only the
// bridge-related keys are extracted; the rest of the process environment is
// never stored or shown.
export function parseDaemonEnv(text) {
  const found = {};
  const keys = ['HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY'];
  for (const token of String(text || '').split(/\s+/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token);
    if (!match) continue;
    if (keys.includes(match[1])) found[match[1]] = match[2];
  }
  return found;
}

function daemonPids() {
  try {
    const result = spawnSync('pgrep', ['-x', AGENTS_WINDOW_DAEMON], {encoding: 'utf8', timeout: 2000, windowsHide: true});
    if (result.status !== 0 || !result.stdout) return [];
    return String(result.stdout).trim().split(/\s+/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch { return []; }
}

function daemonCommand(pid) {
  try {
    const result = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], {encoding: 'utf8', timeout: 2000, windowsHide: true});
    return result.status === 0 ? String(result.stdout || '').trim() : '';
  } catch { return ''; }
}

function daemonEnvironment(pid, plat) {
  if (plat === 'linux') {
    try { return fs.readFileSync(`/proc/${pid}/environ`).toString('utf8').split('\0').join(' '); } catch { return ''; }
  }
  // macOS ps never prints the environment for another process, but the kernel
  // argv area that `pgrep -l` reads also carries it. Keep ps as a fallback for
  // platforms where pgrep hides it.
  try {
    const result = spawnSync('pgrep', ['-fl', AGENTS_WINDOW_DAEMON], {encoding: 'utf8', timeout: 2000, windowsHide: true});
    if (result.status === 0 && result.stdout) {
      const line = String(result.stdout).split('\n').find((entry) => entry.trim().split(/\s+/, 1)[0] === String(pid));
      if (line) return line;
    }
  } catch { /* fall through to ps */ }
  try {
    const result = spawnSync('ps', ['eww', '-p', String(pid)], {encoding: 'utf8', timeout: 2000, windowsHide: true});
    return result.status === 0 ? String(result.stdout || '') : '';
  } catch { return ''; }
}

function daemonConnections(pid, proxy) {
  let port = '';
  try { port = new URL(proxy).port; } catch { /* no proxy to match */ }
  try {
    const result = spawnSync('lsof', ['-nP', '-p', String(pid), '-iTCP', '-sTCP:ESTABLISHED'], {encoding: 'utf8', timeout: 3000, windowsHide: true});
    if (result.status !== 0) return null;
    let viaProxy = 0;
    let direct = 0;
    for (const line of String(result.stdout || '').split('\n')) {
      if (/:443\b/.test(line)) direct += 1;
      else if (port && line.includes(`127.0.0.1:${port}`)) viaProxy += 1;
    }
    return {viaProxy, direct};
  } catch { return null; }
}

// health is intentionally coarse so the console can pick one action:
//   hook-missing     the shell block is absent (upgrade never ran setup)
//   daemon-stopped   hook installed, Agents Window simply is not open
//   proxy-missing    the daemon process has no bridge proxy in its environment
//   local-loop-on    the daemon still starts with --local-loop
//   ok               the daemon has the proxy environment; the console still
//                    shows connection counts, but a few direct 443 sockets are
//                    normal (only the Cursor API domains are MITM'd)
export function agentsWindowHealth({hookInstalled, pid = null, command = '', env = {}}) {
  if (!pid) return hookInstalled ? 'daemon-stopped' : 'hook-missing';
  if (parseDaemonCommand(command).localLoop) return 'local-loop-on';
  if (!(env.HTTPS_PROXY || env.https_proxy)) return 'proxy-missing';
  return 'ok';
}

export function agentsWindowStatus({home = os.homedir(), plat = platform.platform, environment = process.env, proxy = null} = {}) {
  const hook = envHookStatus({home, plat, environment});
  const statsigFile = activeStatsigBootstrap({home, environment, plat});
  const cached = statsigFile ? {file: statsigFile, localLoop: statsigLocalLoop(statsigFile)} : null;
  if (isWin(plat)) return {supported: false, health: 'unsupported', hook, statsig: cached};
  const pids = daemonPids();
  if (!pids.length) {
    return {
      supported: true,
      health: agentsWindowHealth({hookInstalled: hook.installed}),
      hook,
      statsig: cached,
      pids: []
    };
  }
  const pid = pids[0];
  const command = daemonCommand(pid);
  const env = parseDaemonEnv(daemonEnvironment(pid, plat));
  const connections = proxy ? daemonConnections(pid, proxy) : null;
  const health = agentsWindowHealth({hookInstalled: hook.installed, pid, command, env});
  return {
    supported: true,
    health,
    pid,
    pids,
    localLoop: parseDaemonCommand(command).localLoop,
    command,
    env: {proxy: env.HTTPS_PROXY || env.https_proxy || '', caPath: env.NODE_EXTRA_CA_CERTS || '', nodeUseEnvProxy: env.NODE_USE_ENV_PROXY === '1'},
    connections,
    hook,
    statsig: cached
  };
}

// Writes the gate override Grok Build's engine already understands. Only the
// console calls this, after the user explicitly asks to fix the daemon; the
// original file is backed up so uninstall can put it back.
export function fixAgentsWindowLocalLoop({home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  if (isWin(plat)) return {ok: false, reason: 'unsupported'};
  const statsig = activeStatsigBootstrap({home, environment, plat});
  if (!statsig) return {ok: false, reason: 'not-found'};
  const file = path.join(path.dirname(statsig), GATE_OVERRIDE_FILE);
  const backup = `${file}.cursor-bridge.bak`;
  const marker = `${file}.cursor-bridge-created`;
  const desired = {value: false, expiresAt: null};
  let current = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
  } catch { /* missing or malformed: rewrite below */ }
  if (JSON.stringify(current[LOCAL_LOOP_GATE]) === JSON.stringify(desired)) {
    return {ok: true, path: file, backup: fs.existsSync(backup) ? backup : null, changed: false, statsig};
  }
  if (fs.existsSync(file)) {
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  } else {
    fs.writeFileSync(marker, '');
  }
  atomic(file, `${JSON.stringify({...current, [LOCAL_LOOP_GATE]: desired}, null, 2)}\n`);
  return {ok: true, path: file, backup: fs.existsSync(backup) ? backup : null, changed: true, statsig};
}

// Reverses fixAgentsWindowLocalLoop: restore the backup when there is one,
// otherwise drop only the key the bridge added and remove the file when it
// becomes empty. A user's own overrides are never touched.
export function removeAgentsWindowLocalLoopFix({home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  if (isWin(plat)) return {removed: false};
  for (const statsig of statsigBootstrapCandidates({home, environment, plat})) {
    const file = path.join(path.dirname(statsig), GATE_OVERRIDE_FILE);
    if (!fs.existsSync(file)) continue;
    const backup = `${file}.cursor-bridge.bak`;
    const marker = `${file}.cursor-bridge-created`;
    if (fs.existsSync(backup)) {
      fs.renameSync(backup, file);
      try { fs.rmSync(marker, {force: true}); } catch { /* marker is optional */ }
      return {removed: true, path: file, restored: true};
    }
    if (!fs.existsSync(marker)) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, LOCAL_LOOP_GATE)) delete data[LOCAL_LOOP_GATE];
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length) atomic(file, `${JSON.stringify(data, null, 2)}\n`);
    else fs.rmSync(file, {force: true});
    try { fs.rmSync(marker, {force: true}); } catch { /* marker is optional */ }
    return {removed: true, path: file, restored: false};
  }
  return {removed: false};
}
