import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {cursorLogsDirFor, cursorNetworkLogFor, cursorNetworkFor, parseCursorNetworkLog} from '../lib/cursor-network.js';

const LINE = '2026-11-29 09:27:10.916 [info] [AiConnectTransportHandler] transports rebuilt (init): none -> http1_sse, http1 reason server_force_all';

test('server-forced HTTP/1.1 is labelled as Grok Build policy, not bridge policy', () => {
  const parsed = parseCursorNetworkLog(LINE);
  assert.equal(parsed.protocol, 'http1_sse');
  assert.equal(parsed.reason, 'server_force_all');
  assert.match(parsed.label, /Grok Build 服务端强制/);
  assert.match(parsed.detail, /不是桥接限制/);
});

test('client and session reasons keep their own labels', () => {
  const client = parseCursorNetworkLog('x transports rebuilt (server_config): http1_sse -> http1_sse, http1 reason client_disabled');
  assert.match(client.label, /客户端设置/);
  const fallback = parseCursorNetworkLog('x transports rebuilt (retry): http2 -> http1_sse, http1 reason client_session_fallback');
  assert.equal(fallback.reason, 'client_session_fallback');
  assert.match(fallback.label, /会话内回退/);
});

test('HTTP/2 reports no downgrade', () => {
  const parsed = parseCursorNetworkLog('x transports rebuilt (init): none -> http2, http1 reason none');
  assert.equal(parsed.protocol, 'http2');
  assert.equal(parsed.label, 'HTTP/2');
});

test('the last rebuild wins and unknown formats return null', () => {
  const two = `${LINE}\nx transports rebuilt (init): none -> http2, http1 reason none`;
  assert.equal(parseCursorNetworkLog(two).label, 'HTTP/2');
  assert.equal(parseCursorNetworkLog('nothing here'), null);
  assert.equal(parseCursorNetworkLog(''), null);
});

test('log directories follow each platform layout', () => {
  assert.equal(cursorLogsDirFor('/Users/me', 'darwin'), '/Users/me/Library/Application Support/Cursor/logs');
  assert.equal(cursorLogsDirFor('/home/me', 'linux'), '/home/me/.config/Cursor/logs');
  assert.equal(cursorLogsDirFor('C:\\Users\\me', 'win32', {}), 'C:\\Users\\me\\AppData\\Roaming\\Cursor\\logs');
});

test('discovery reads the newest Agent Host network log', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-'));
  const logs = cursorLogsDirFor(home, process.platform, {});
  const older = path.join(logs, '20260101T000000', 'window1', 'exthost', 'any');
  const newer = path.join(logs, '20260102T000000', 'window1', 'exthost', 'any');
  fs.mkdirSync(older, {recursive: true});
  fs.mkdirSync(newer, {recursive: true});
  const olderFile = path.join(older, 'Cursor Agent Host Network (debug).log');
  const newerFile = path.join(newer, 'Cursor Agent Host Network (debug).log');
  fs.writeFileSync(olderFile, 'x transports rebuilt (init): none -> http2, http1 reason none\n');
  fs.writeFileSync(newerFile, `${LINE}\n`);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(olderFile, past, past);
  try {
    assert.equal(cursorNetworkLogFor(home, process.platform, {}), newerFile);
    const state = cursorNetworkFor(home, process.platform, {});
    assert.equal(state.reason, 'server_force_all');
    assert.ok(state.updated);
    assert.equal(cursorNetworkFor(fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-empty-')), process.platform, {}), null);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});
