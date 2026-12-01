import fs from 'node:fs';
import path from 'node:path';
import {platform} from './platform.js';

// Cursor's Agent Host writes its transport choice to a per-window debug log:
//   transports rebuilt (init): none -> http1_sse, http1 reason server_force_all
// The reason matters for the bridge: "server_force_all" means Cursor's own
// backend forced HTTP/1.1, so the console must not blame the proxy settings.
// Everything here degrades to null: a missing log, a renamed file or a future
// format change should never break the overview.
const LOG_PREFIX = 'Cursor Agent Host Network';
const MAX_TAIL_BYTES = 256 * 1024;
const MAX_LOG_DIRS = 5;
const MAX_DEPTH = 5;

export function cursorLogsDirFor(home, plat = platform, environment = process.env) {
  const p = plat === 'win32' ? path.win32 : path.posix;
  if (plat === 'darwin') return p.join(home, 'Library', 'Application Support', 'Cursor', 'logs');
  if (plat === 'win32') return p.join(environment.APPDATA || p.join(home, 'AppData', 'Roaming'), 'Cursor', 'logs');
  return p.join(home, '.config', 'Cursor', 'logs');
}

function newestDirectories(root, count) {
  try {
    return fs.readdirSync(root, {withFileTypes: true})
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .slice(0, count)
      .map((name) => path.join(root, name));
  } catch {
    return [];
  }
}

function collectNetworkLogs(directory, depth, found) {
  if (depth > MAX_DEPTH) return;
  let entries;
  try { entries = fs.readdirSync(directory, {withFileTypes: true}); } catch { return; }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collectNetworkLogs(full, depth + 1, found);
    } else if (entry.isFile() && entry.name.startsWith(LOG_PREFIX) && entry.name.endsWith('.log')) {
      try { found.push({file: full, mtimeMs: fs.statSync(full).mtimeMs}); } catch { /* raced with Cursor */ }
    }
  }
}

export function cursorNetworkLogFor(home, plat = platform, environment = process.env) {
  const found = [];
  for (const directory of newestDirectories(cursorLogsDirFor(home, plat, environment), MAX_LOG_DIRS)) {
    collectNetworkLogs(directory, 0, found);
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0]?.file || null;
}

function readTail(file) {
  let info;
  try { info = fs.statSync(file); } catch { return null; }
  if (!info.isFile()) return null;
  const start = Math.max(0, info.size - MAX_TAIL_BYTES);
  const length = info.size - start;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try { if (length) fs.readSync(fd, buffer, 0, length, start); } finally { fs.closeSync(fd); }
  let text = buffer.toString('utf8');
  // A tail that starts mid-line would show a partial record; drop it.
  if (start > 0) {
    const newline = text.indexOf('\n');
    text = newline >= 0 ? text.slice(newline + 1) : '';
  }
  return {text, updated: info.mtime.toISOString()};
}

const TRANSPORT = /transports rebuilt \([^)]*\):\s*\S+\s*->\s*(\S+),\s*http1 reason ([A-Za-z0-9_]+)/g;

const REASONS = {
  server_force_all: {
    label: 'HTTP/1.1 · Grok Build 服务端强制',
    detail: 'Grok Build 服务端下发了 http2Config=FORCE_ALL_DISABLED，客户端设置无法覆盖。这是 Grok Build 的策略，不是桥接限制。'
  },
  server_force_bidi: {
    label: 'HTTP/1.1 · 服务端禁用双向流',
    detail: 'Grok Build 服务端禁用了 HTTP/2 双向流，客户端因此回退到 HTTP/1.1。这是 Grok Build 的策略，不是桥接限制。'
  },
  client_disabled: {
    label: 'HTTP/1.1 · 客户端设置',
    detail: 'Grok Build 用户设置禁用了 HTTP/2（cursor.general.disableHttp2）。桥接依赖 HTTP/1.1，AI 请求才会经过本地代理。'
  },
  client_session_fallback: {
    label: 'HTTP/1.1 · 会话内回退',
    detail: 'HTTP/2 协商失败后，Grok Build 在本次会话内回退到 HTTP/1.1；重启 Grok Build 后可能重新尝试 HTTP/2。'
  }
};

export function parseCursorNetworkLog(text) {
  let last = null;
  for (const match of String(text || '').matchAll(TRANSPORT)) last = match;
  if (!last) return null;
  const protocol = last[1];
  const reason = last[2];
  if (reason !== 'none' && REASONS[reason]) {
    return {protocol, reason, ...REASONS[reason]};
  }
  if (protocol === 'http2') {
    return {
      protocol,
      reason,
      label: 'HTTP/2',
      detail: 'Grok Build 当前通过 HTTP/2 连接；桥接代理仍可接管（Grok Build 3.28+ 与引擎代理均支持 h2）。'
    };
  }
  return {
    protocol,
    reason,
    label: protocol === 'http1_poll' ? 'HTTP/1.1 · 轮询' : 'HTTP/1.1',
    detail: 'Grok Build 当前使用 HTTP/1.1；桥接依赖该兼容模式让 AI 请求经过本地代理。'
  };
}

export function cursorNetworkFor(home, plat = platform, environment = process.env) {
  const file = cursorNetworkLogFor(home, plat, environment);
  if (!file) return null;
  const tail = readTail(file);
  if (!tail) return null;
  const parsed = parseCursorNetworkLog(tail.text);
  if (!parsed) return null;
  return {...parsed, updated: tail.updated};
}
