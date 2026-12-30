#!/usr/bin/env node
// edge-tabs.mjs - default Edge existing-tab control for win-pilot via Playwright Extension.
//
// Boundary:
// - Only the user's existing default Edge profile, through the installed Playwright
//   Extension and @playwright/mcp 0.0.88 in --extension --background mode.
// - Never launches a dedicated profile, headless browser, or foreground Edge.
// - Never calls Page.bringToFront / Target.activateTarget / Browser.setWindowBounds /
//   ShowWindow / SetForegroundWindow / SetCursorPos; never closes Edge tabs via UIA/dp.
// - Never calls browser_tabs select (internally Page.bringToFront).
//   browser_tabs new is allowed only via the explicit ensure/open command under guard
//   in --background mode; ordinary list/claim never implicitly create tabs.
//   A leased tab that is not the MCP current tab fails closed with tab_not_current.
// - Loopback navigation (127.0.0.0/8, localhost, [::1], 0.0.0.0) is refused before
//   MCP starts with loopback_blocked: navigating loopback in a non-active background
//   controlled tab was observed to pull the Edge window to the foreground.
// - Every MCP operation runs under edge-guard.ps1 high-frequency sampling. The action
//   baseline is a fresh sample taken after markActionStart. User changes explainable by
//   last_input_tick (cursor/foreground/foreground Edge caption) are accepted and advance
//   the baseline; foreground Edge caption changes for page-title-changing actions
//   (navigate/click/type) are accepted as expected_page_title_change. Caption checks only
//   apply to Edge windows foreground before/after the sample: background Edge window
//   captions are ignored to avoid unrelated dynamic-title false positives. Unexplained
//   foreground/cursor/foreground Edge caption changes abort immediately. The baseline
//   frame is not counted as a poll; after the action completes, poll-count tail samples
//   are collected separately (samples during the action do not offset tail sampling).
// - One active session lease across processes/AIs (atomic lock file); a second claim is
//   rejected or queued with --wait. Lease id is required for every tab operation.
//
// Output: one-line JSON to stdout. Exit codes: 0 ok; 1 command/runtime failure;
// 2 usage/argument error; 3 precondition/refusal/guard abort.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '1.1.7';
const GUARD_PS1 = path.join(HERE, 'edge-guard.ps1');
const PS_EXE = process.env.WIN_PILOT_EDGE_POWERSHELL || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const SESSION_NAME = 'win-pilot-edge';
const EXPECTED_EXTENSION_NAME = 'Playwright Extension';
const EXPECTED_EXTENSION_VERSION = '0.7.0';
const EXPECTED_EXTENSION_ID = 'mmlmfjhmonkocbjadbfplnigmagldckm';
const EXPECTED_MCP_VERSION = '0.0.88';
const MIN_GUARD_POLLS = 20;
const DEFAULT_GUARD_POLLS = 24;
const DEFAULT_GUARD_INTERVAL_MS = 50;
const GUARD_BASELINE_TIMEOUT_MS = 10000;
const DEFAULT_LEASE_TTL_MS = 300000;
const MIN_LEASE_TTL_MS = 5000;
const MAX_LEASE_TTL_MS = 1800000;
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_RESULT_TEXT = 200000;
const FORBIDDEN_OPERATIONS = [
  'Page.bringToFront',
  'Target.activateTarget',
  'Browser.setWindowBounds',
  'ShowWindow',
  'SetForegroundWindow',
  'SetCursorPos',
];
const PAGE_TITLE_CHANGING_COMMANDS = new Set(['navigate', 'click', 'type']);
const SENSITIVE_PARAM_NAMES = [
  'token', 'access_token', 'refresh_token', 'id_token', 'code', 'key',
  'api_key', 'apikey', 'secret', 'password', 'passwd', 'pwd', 'auth',
  'authorization', 'cookie', 'session', 'sessionid', 'sig', 'signature',
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token',
];

const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const DEFAULT_EXT_DIR = path.join(LOCAL_APP_DATA, 'win-pilot', 'playwright-extension');
const DEFAULT_MCP_CLI = path.join(LOCAL_APP_DATA, 'win-pilot', 'node_modules', '@playwright', 'mcp', 'cli.js');
const DEFAULT_STATE_DIR = path.join(LOCAL_APP_DATA, 'win-pilot', 'edge-tabs');
const DEFAULT_TOKEN_FILE = path.join(LOCAL_APP_DATA, 'win-pilot', 'edge-extension.token');

const HELP = `edge-tabs.mjs v${VERSION} - Edge existing tabs via Playwright Extension (win-pilot)

Usage:
  node edge-tabs.mjs setup-check [--require-token] [--token-file <path>]
  node edge-tabs.mjs ensure [--token-file <path>] [--poll-count N] [--poll-interval MS]
    (alias: open; reuses an existing controlled tab, or explicitly calls browser_tabs new
     in background mode when the session is empty; requires no active lease)
  node edge-tabs.mjs list [--reattach --confirm-reattach] [--token-file <path>] [--poll-count N] [--poll-interval MS]
  node edge-tabs.mjs claim --index <n> [--owner <label>] [--wait <ms>] [--ttl <ms>]
  node edge-tabs.mjs status [--lease <id>]
  node edge-tabs.mjs release --lease <id>
  node edge-tabs.mjs snapshot --lease <id> [--depth <n>]
  node edge-tabs.mjs navigate --lease <id> --url <http(s)-url>
  node edge-tabs.mjs eval --lease <id> --function <js|@file>
  node edge-tabs.mjs click --lease <id> --target <ref|selector> [--element <desc>] [--double]
  node edge-tabs.mjs type --lease <id> --target <ref|selector> --text <text|@file> [--element <desc>] [--submit]
  node edge-tabs.mjs close --lease <id> --confirm
  node edge-tabs.mjs --selftest
  node edge-tabs.mjs --help | --version

Token:
  PLAYWRIGHT_MCP_EXTENSION_TOKEN env var, or --token-file <path>, or default file
  %LOCALAPPDATA%\\win-pilot\\edge-extension.token. Never printed or placed in argv.

Selection/red lines:
  Extension hashes derive from the unpacked directory path. Keep
  %LOCALAPPDATA%\\win-pilot\\playwright-extension in place (manifest 0.7.0); moving it
  changes the extension ID and requires reloading/reconfiguring the extension.
  Never fall back to a dedicated profile, headless mode, foreground activation, or
  UIA/dp closing of Edge tabs/windows. Only tabs owned by the session tab group are
  visible; other tabs are invisible and rejected.
  Never call browser_tabs select (internally Page.bringToFront). Only ensure/open
  may explicitly call browser_tabs new in background mode under guard, and only when no
  controlled tab exists; existing controlled tabs are reused. Ordinary list/claim/actions
  never implicitly create tabs. A leased tab that is not the current tab fails closed
  with tab_not_current; switch to it manually in Edge.
  After close removes the last controlled tab, list refuses with no_current_tab; use
  explicit ensure (alias open) to create a new background controlled tab, or drag a
  tab into the win-pilot-edge group, make it current, then run
  list --reattach --confirm-reattach once. Plain list/ensure detect an implicit
  ensureTab about:blank tab (unexpected_new_tab) and mark the session empty.
  navigate refuses loopback addresses (127.0.0.0/8, localhost, [::1], 0.0.0.0) with
  loopback_blocked; loopback navigation in a non-active background controlled tab was
  observed to pull the Edge window to the foreground.
  Every MCP operation is sampled at least ${MIN_GUARD_POLLS} times during the action and
  again at least ${MIN_GUARD_POLLS} times in a separate post-action tail (action samples
  do not count toward the tail); changes explainable by last_input_tick are accepted and
  update the baseline. Foreground Edge caption checks accept expected page-title changes
  for navigate/click/type; background Edge window captions are ignored. Unexplained
  foreground/cursor/foreground Edge caption changes abort.
`;

class CliError extends Error {
  constructor(code, message, extra = {}, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.extra = extra;
    this.exitCode = exitCode;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function nowIso() {
  return new Date().toISOString();
}

function parseArgv(argv) {
  const bools = new Set([
    'help', 'version', 'selftest', 'require-token', 'double', 'submit', 'confirm', 'reattach', 'confirm-reattach',
  ]);
  const values = new Set([
    'token-file', 'poll-count', 'poll-interval', 'timeout', 'lease', 'index',
    'owner', 'wait', 'ttl', 'url', 'function', 'target', 'element', 'text', 'depth',
  ]);
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { opts.help = true; continue; }
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    let key = a.slice(2);
    let val = null;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (bools.has(key)) { opts[key] = true; continue; }
    if (!values.has(key)) {
      throw new CliError('unknown_option', `Unknown option --${key}`, {}, 2);
    }
    if (val === null) {
      if (i + 1 >= argv.length) throw new CliError('missing_option_value', `--${key} requires a value`, {}, 2);
      val = argv[++i];
    }
    opts[key] = val;
  }
  return opts;
}

function parseIntOpt(value, name, min, max, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliError('invalid_argument', `--${name} must be an integer in ${min}-${max}: ${value}`, {}, 2);
  }
  return n;
}

function normalizePollCount(value) {
  const n = value === undefined ? DEFAULT_GUARD_POLLS : Number(value);
  if (!Number.isInteger(n) || n < MIN_GUARD_POLLS || n > 500) {
    throw new CliError('invalid_poll_count', `poll count must be an integer in ${MIN_GUARD_POLLS}-500`, {}, 2);
  }
  return n;
}

function normalizePollInterval(value) {
  const n = value === undefined ? DEFAULT_GUARD_INTERVAL_MS : Number(value);
  if (!Number.isInteger(n) || n < 10 || n > 500) {
    throw new CliError('invalid_poll_interval', 'poll interval must be an integer in 10-500 ms', {}, 2);
  }
  return n;
}

function normalizeTimeout(value) {
  const n = value === undefined ? DEFAULT_TIMEOUT_MS : Number(value);
  if (!Number.isInteger(n) || n < 5000 || n > 120000) {
    throw new CliError('invalid_timeout', 'timeout must be an integer in 5000-120000 ms', {}, 2);
  }
  return n;
}

function sanitizeOwner(value) {
  const s = String(value === undefined ? (process.env.WIN_PILOT_OWNER || process.env.USERNAME || 'unknown') : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64);
  return s || 'unknown';
}

function computeExtensionIdFromKey(keyB64) {
  const der = Buffer.from(String(keyB64 || ''), 'base64');
  if (!der.length) return null;
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  return hex.replace(/[0-9a-f]/g, ch => String.fromCharCode(97 + parseInt(ch, 16)));
}

function isUnderTemp(p) {
  const rel = path.relative(path.resolve(os.tmpdir()), path.resolve(p));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function redactUrl(raw) {
  const s = String(raw ?? '');
  if (!s) return '';
  try {
    const u = new URL(s);
    const tail = (u.search || s.includes('?')) ? '?<redacted>' : '';
    const hash = (u.hash || s.includes('#')) ? '#<redacted>' : '';
    const origin = u.origin === 'null' ? u.protocol : u.origin;
    return `${origin}${u.pathname}${tail}${hash}`;
  } catch {
    const cut = s.split(/[?#]/)[0];
    return s.match(/[?#]/) ? `${cut}?<redacted>` : cut;
  }
}

function redactText(text, token) {
  let s = String(text ?? '');
  if (token && token.length >= 4) s = s.split(token).join('[redacted-token]');
  s = s.replace(/([?&](?:access_token|refresh_token|id_token|token|code|key|api_key|apikey|secret|password|passwd|pwd|auth|authorization|cookie|session|sessionid|sig|signature)=)[^&\s)\]]+/gi, '$1<redacted>');
  return s;
}

function sanitizeValue(value, token, depth = 0) {
  if (depth > 12) return '[depth-limited]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, token);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(v => sanitizeValue(v, token, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeValue(v, token, depth + 1);
    return out;
  }
  return String(value);
}

function emit(obj, token) {
  process.stdout.write(JSON.stringify(sanitizeValue(obj, token)) + '\n');
}

function tabFingerprint(title, url) {
  return crypto.createHash('sha256').update(`${String(title ?? '')}\n${String(url ?? '')}`).digest('hex').slice(0, 12);
}

function parseTabs(text) {
  const tabs = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('- ')) continue;
    const m = line.match(/^- (\d+):( \(current\))? \[(.*)\]\((.*)\)\s*$/);
    if (!m) continue;
    const index = Number(m[1]);
    const current = !!m[2];
    let title = m[3];
    let url = m[4];
    // The markdown renderer may append trailing markers after the URL in future versions.
    const tail = url.match(/^(.*?)( \[crashed\])?( \[isolatedContext: .*?\])?$/);
    if (tail) url = tail[1];
    tabs.push({ index, current, title, url, fingerprint: tabFingerprint(title, url) });
  }
  return tabs;
}

function renderTabsForTest(tabs) {
  return tabs.map((t, i) => `- ${i}:${t.current ? ' (current)' : ''} [${t.title}](${t.url})`).join('\n');
}

function validateEvalSource(src) {
  const s = String(src ?? '');
  if (!s.trim()) throw new CliError('missing_function', 'eval requires --function <js|@file>', {}, 2);
  const forbidden = [
    [/\bdocument\s*\.\s*cookie\b/i, 'document.cookie'],
    [/\blocalStorage\b/i, 'localStorage'],
    [/\bsessionStorage\b/i, 'sessionStorage'],
    [/\bindexedDB\b/i, 'indexedDB'],
    [/\bnavigator\s*\.\s*credentials\b/i, 'navigator.credentials'],
    [/\bwindow\s*\.\s*open\b/i, 'window.open'],
    [/\bfetch\s*\(/i, 'fetch()'],
    [/\bXMLHttpRequest\b/i, 'XMLHttpRequest'],
    [/\bWebSocket\b/i, 'WebSocket'],
    [/\bsendBeacon\b/i, 'sendBeacon'],
  ];
  for (const [re, label] of forbidden) {
    if (re.test(s)) {
      throw new CliError('eval_forbidden', `eval is read-only DOM query only; forbidden token: ${label}`, {}, 3);
    }
  }
  return s;
}

function isLoopbackHost(rawHost) {
  let host = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIPv4(host)) {
    const parts = host.split('.').map(Number);
    return parts[0] === 127 || host === '0.0.0.0';
  }
  if (net.isIPv6(host)) {
    if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true;
    // URL parser normalizes IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 -> ::ffff:7f00:1).
    const dotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return isLoopbackHost(dotted[1]);
    const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const value = (((parseInt(hex[1], 16) << 16) >>> 0) + parseInt(hex[2], 16)) >>> 0;
      const first = (value >>> 24) & 0xff;
      return first === 127 || value === 0;
    }
  }
  return false;
}

function validateNavigateUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); }
  catch { throw new CliError('invalid_url', 'navigate requires a valid --url <http(s)-url>', {}, 2); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new CliError('invalid_url_scheme', 'navigate only allows http/https URLs', {}, 2);
  }
  if (isLoopbackHost(u.hostname)) {
    throw new CliError('loopback_blocked', 'navigate refuses loopback/localhost addresses (127.0.0.0/8, localhost, [::1], 0.0.0.0): navigating a non-active background controlled tab to a loopback address can pull Edge to the foreground', {}, 3);
  }
  if (u.username || u.password) {
    throw new CliError('invalid_url_credentials', 'navigate URL must not embed credentials', {}, 2);
  }
  return u.href;
}

function readTextArg(value, name) {
  if (value === undefined) throw new CliError('missing_argument', `requires --${name}`, {}, 2);
  const s = String(value);
  if (s.startsWith('@')) {
    const p = s.slice(1);
    try { return fs.readFileSync(p, 'utf8'); }
    catch (e) { throw new CliError('file_read_failed', `cannot read --${name} file: ${e.message}`, {}, 2); }
  }
  return s;
}

function localAppData() {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function getPaths(opts = {}, deps = {}) {
  const lad = localAppData();
  return {
    extDir: deps.extDir || process.env.WIN_PILOT_EDGE_EXT_DIR || path.join(lad, 'win-pilot', 'playwright-extension'),
    mcpCli: deps.mcpCli || process.env.WIN_PILOT_EDGE_MCP_CLI || path.join(lad, 'win-pilot', 'node_modules', '@playwright', 'mcp', 'cli.js'),
    stateDir: deps.stateDir || process.env.WIN_PILOT_EDGE_STATE_DIR || path.join(lad, 'win-pilot', 'edge-tabs'),
    tokenFile: deps.tokenFile || opts['token-file'] || null,
    guardScript: deps.guardScript || GUARD_PS1,
    psExe: deps.psExe || PS_EXE,
    cwd: deps.cwd || path.join(lad, 'win-pilot', 'edge-tabs', 'mcp-cwd'),
    pollCount: deps.pollCount !== undefined ? normalizePollCount(deps.pollCount) : normalizePollCount(opts['poll-count']),
    pollIntervalMs: deps.pollIntervalMs !== undefined ? normalizePollInterval(deps.pollIntervalMs) : normalizePollInterval(opts['poll-interval']),
    timeoutMs: deps.timeoutMs !== undefined ? normalizeTimeout(deps.timeoutMs) : normalizeTimeout(opts.timeout),
  };
}

function resolveToken(opts = {}, deps = {}) {
  const explicit = deps.tokenFile || opts['token-file'];
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new CliError('token_missing', 'token file does not exist', {}, 3);
    const token = fs.readFileSync(explicit, 'utf8').trim();
    if (!token) throw new CliError('token_missing', 'token file is empty', {}, 3);
    return { token, source: 'token-file' };
  }
  const envToken = (deps.env || process.env).PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  if (envToken && String(envToken).trim()) return { token: String(envToken).trim(), source: 'env' };
  if (!deps.skipDefaultTokenFile) {
    const p = deps.defaultTokenFile || path.join(localAppData(), 'win-pilot', 'edge-extension.token');
    if (fs.existsSync(p)) {
      const token = fs.readFileSync(p, 'utf8').trim();
      if (token) return { token, source: 'default-file' };
    }
  }
  return { token: null, source: null };
}

function requireToken(opts = {}, deps = {}) {
  const t = resolveToken(opts, deps);
  if (!t.token) {
    throw new CliError(
      'token_missing',
      'PLAYWRIGHT_MCP_EXTENSION_TOKEN is not configured. Open the Playwright Extension icon in Edge -> Manage clients -> copy the token; set the env var or save it to %LOCALAPPDATA%\\win-pilot\\edge-extension.token (never commit/print it).',
      {},
      3,
    );
  }
  return t;
}

function checkSetup({ extDir, mcpCli, stateDir, guardScript = GUARD_PS1, tokenInfo = { token: null, source: null }, requireTokenFlag = false }) {
  const errors = [];
  const warnings = [];
  const checks = {
    extension_dir: path.resolve(extDir),
    extension_manifest: null,
    extension_name: null,
    extension_version: null,
    extension_id: null,
    extension_path_in_temp: false,
    mcp_cli: path.resolve(mcpCli),
    mcp_version: null,
    node_version: process.versions.node,
    guard_script: path.resolve(guardScript),
    guard_script_exists: false,
    guard_script_ascii: null,
    state_dir: path.resolve(stateDir),
    state_dir_writable: false,
    token_present: !!tokenInfo.token,
    token_source: tokenInfo.source,
  };
  try {
    if (isUnderTemp(extDir)) {
      checks.extension_path_in_temp = true;
      errors.push({ code: 'extension_in_temp', message: 'unpacked extension directory must not live under TEMP' });
    }
    const manifestPath = path.join(extDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      errors.push({ code: 'extension_manifest_missing', message: `manifest not found: ${manifestPath}` });
    } else {
      let manifest;
      try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
      catch (e) { errors.push({ code: 'extension_manifest_invalid', message: e.message }); }
      if (manifest) {
        checks.extension_manifest = manifestPath;
        checks.extension_name = manifest.name || null;
        checks.extension_version = manifest.version || null;
        checks.extension_id = manifest.key ? computeExtensionIdFromKey(manifest.key) : null;
        if (manifest.name !== EXPECTED_EXTENSION_NAME) {
          errors.push({ code: 'extension_name_mismatch', message: `expected ${EXPECTED_EXTENSION_NAME}, got ${manifest.name}` });
        }
        if (manifest.version !== EXPECTED_EXTENSION_VERSION) {
          errors.push({ code: 'extension_version_mismatch', message: `expected ${EXPECTED_EXTENSION_VERSION}, got ${manifest.version}` });
        }
        if (checks.extension_id !== EXPECTED_EXTENSION_ID) {
          errors.push({ code: 'extension_id_mismatch', message: `expected ${EXPECTED_EXTENSION_ID}, got ${checks.extension_id}` });
        }
      }
    }
  } catch (e) {
    errors.push({ code: 'extension_check_failed', message: e.message });
  }

  try {
    if (!fs.existsSync(mcpCli)) {
      errors.push({ code: 'mcp_cli_missing', message: `@playwright/mcp cli.js not found: ${mcpCli}` });
    } else {
      const pkgPath = path.join(path.dirname(mcpCli), 'package.json');
      if (!fs.existsSync(pkgPath)) {
        errors.push({ code: 'mcp_package_missing', message: `package.json not found next to cli.js: ${pkgPath}` });
      } else {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        checks.mcp_version = pkg.version || null;
        if (pkg.name !== '@playwright/mcp' || pkg.version !== EXPECTED_MCP_VERSION) {
          errors.push({ code: 'mcp_version_mismatch', message: `expected @playwright/mcp ${EXPECTED_MCP_VERSION}, got ${pkg.name}@${pkg.version}` });
        }
      }
    }
  } catch (e) {
    errors.push({ code: 'mcp_check_failed', message: e.message });
  }

  try {
    if (!fs.existsSync(guardScript)) {
      errors.push({ code: 'guard_script_missing', message: `edge-guard.ps1 not found: ${guardScript}` });
    } else {
      checks.guard_script_exists = true;
      const buf = fs.readFileSync(guardScript);
      checks.guard_script_ascii = buf.every(b => b < 128);
      if (!checks.guard_script_ascii) errors.push({ code: 'guard_script_not_ascii', message: 'edge-guard.ps1 must stay ASCII-only for PowerShell 5.1' });
    }
  } catch (e) {
    errors.push({ code: 'guard_check_failed', message: e.message });
  }

  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.accessSync(stateDir, fs.constants.W_OK);
    checks.state_dir_writable = true;
  } catch (e) {
    errors.push({ code: 'state_dir_not_writable', message: e.message });
  }

  if (!checks.token_present) {
    if (requireTokenFlag) errors.push({ code: 'token_missing', message: 'PLAYWRIGHT_MCP_EXTENSION_TOKEN is not configured' });
    else warnings.push({ code: 'token_not_configured', message: 'set PLAYWRIGHT_MCP_EXTENSION_TOKEN before running tab commands' });
  }

  return {
    ok: errors.length === 0,
    command: 'setup-check',
    version: VERSION,
    checks,
    warnings,
    errors,
  };
}

function requireRuntime(opts = {}, deps = {}) {
  const paths = getPaths(opts, deps);
  const tokenInfo = requireToken(opts, deps);
  const check = checkSetup({ ...paths, tokenInfo, requireTokenFlag: true });
  if (!check.ok) {
    throw new CliError('setup_failed', 'runtime prerequisite check failed', { errors: check.errors }, 3);
  }
  return { ...paths, token: tokenInfo.token, tokenSource: tokenInfo.source };
}

// ---------------------------------------------------------------------------
// Lease lock (one active session lease across processes/AIs)
// ---------------------------------------------------------------------------

function leasePath(stateDir) { return path.join(stateDir, 'lease.json'); }
function leaseLockPath(stateDir) { return path.join(stateDir, 'lease.lock'); }
function sessionStatePath(stateDir) { return path.join(stateDir, 'session-state.json'); }

function readSessionState(stateDir) {
  try {
    const obj = JSON.parse(fs.readFileSync(sessionStatePath(stateDir), 'utf8'));
    if (!obj || typeof obj !== 'object') return { empty: false, fingerprints: [] };
    const fingerprints = Array.isArray(obj.fingerprints)
      ? obj.fingerprints.filter(x => typeof x === 'string')
      : [];
    return { empty: !!obj.empty, fingerprints };
  } catch {
    return { empty: false, fingerprints: [] };
  }
}

function markSessionEmpty(stateDir, empty, fingerprints) {
  withStateLock(stateDir, () => {
    let fps = [];
    if (!empty) {
      fps = Array.isArray(fingerprints)
        ? fingerprints.filter(x => typeof x === 'string')
        : readSessionState(stateDir).fingerprints;
    }
    const p = sessionStatePath(stateDir);
    const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify({ empty: !!empty, fingerprints: fps, updated_at: nowIso() }, null, 2) + '\n', { encoding: 'utf8' });
    fs.renameSync(tmp, p);
  });
}

function detectUnexpectedNewTab(state, tabs) {
  if (!state || state.empty) return false;
  const prev = Array.isArray(state.fingerprints) ? state.fingerprints : [];
  const list = Array.isArray(tabs) ? tabs : [];
  const singleBlank = list.length === 1 && list[0].current === true && list[0].url === 'about:blank';
  if (!singleBlank) return false;
  if (prev.length === 0) return true;
  const current = new Set(list.map(t => t.fingerprint));
  return !prev.some(fp => current.has(fp));
}

function syncActionDiag(client, diag) {
  if (!client || !client.toolCounts || !diag) return;
  diag.auto_select_used = client.toolCounts.select > 0;
  diag.select_calls = client.toolCounts.select;
  diag.new_calls = client.toolCounts.new;
  diag.list_calls = client.toolCounts.list;
  if (Object.prototype.hasOwnProperty.call(diag, 'new_called')) {
    diag.new_called = client.toolCounts.new > 0;
  }
}

function emptySessionError() {
  return new CliError(
    'no_current_tab',
    'session has no controlled tabs; run ensure (alias open) to create a background controlled tab, or drag a real tab into the win-pilot-edge group, make it the current tab, then run list --reattach --confirm-reattach',
    { auto_new_suppressed: true },
    3,
  );
}

function actionUnexpectedNewTabError(leaseReleased, actionDiag) {
  const leaseNote = leaseReleased
    ? 'Lease released and session marked empty'
    : 'Session marked empty but lease release failed; run release --lease <id> manually before ensure';
  return new CliError(
    'unexpected_new_tab',
    `controlled tabs disappeared (manual close?); MCP ensureTab created an implicit about:blank tab. ${leaseNote}; close that blank tab and run ensure to create a controlled tab explicitly`,
    { session_marked_empty: true, lease_released: leaseReleased, action_diag: actionDiag },
    3,
  );
}

function finalizeCloseSession(stateDir, leaseId, preCount, remainingFingerprints) {
  let leaseReleased = false;
  try { releaseLease(stateDir, leaseId); leaseReleased = true; } catch {}
  markSessionEmpty(stateDir, preCount <= 1, preCount <= 1 ? [] : (remainingFingerprints || []));
  return leaseReleased;
}

function withStateLock(stateDir, fn, timeoutMs = 3000) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = leaseLockPath(stateDir);
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (true) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid} ${nowIso()}\n`);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 5000) { try { fs.unlinkSync(lockPath); } catch {} continue; }
      } catch {}
      if (Date.now() > deadline) throw new CliError('lease_lock_timeout', 'timed out waiting for lease lock', {}, 3);
      sleepSync(20);
    }
  }
  try {
    return fn();
  } finally {
    try { if (fd !== null) fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function readLeaseUnsafe(stateDir) {
  const p = leasePath(stateDir);
  if (!fs.existsSync(p)) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!obj || typeof obj !== 'object') throw new Error('not an object');
    return obj;
  } catch (e) {
    throw new CliError('lease_corrupt', `lease file is corrupt: ${e.message}`, {}, 3);
  }
}

function readLease(stateDir) {
  return readLeaseUnsafe(stateDir);
}

function leaseActive(lease, now = Date.now()) {
  return !!lease && Number(lease.expires_at) > now;
}

function writeLeaseUnsafe(stateDir, record) {
  const p = leasePath(stateDir);
  const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8' });
  fs.renameSync(tmp, p);
}

function publicLease(lease) {
  if (!lease) return null;
  return {
    owner: lease.owner,
    tab_index: lease.tab_index,
    fingerprint: lease.fingerprint,
    created_at: lease.created_at,
    expires_at: lease.expires_at,
    ttl_ms: lease.ttl_ms,
    active: leaseActive(lease),
  };
}

function normalizeTtl(value) {
  const n = value === undefined ? DEFAULT_LEASE_TTL_MS : Number(value);
  if (!Number.isInteger(n) || n < MIN_LEASE_TTL_MS || n > MAX_LEASE_TTL_MS) {
    throw new CliError('invalid_ttl', `--ttl must be an integer in ${MIN_LEASE_TTL_MS}-${MAX_LEASE_TTL_MS} ms`, {}, 2);
  }
  return n;
}

function acquireLease(stateDir, { index, fingerprint, owner, ttlMs }) {
  return withStateLock(stateDir, () => {
    const now = Date.now();
    const cur = readLeaseUnsafe(stateDir);
    if (cur && leaseActive(cur, now)) {
      throw new CliError('tab_leased', 'another agent holds the Edge tabs lease', { holder: publicLease(cur) }, 3);
    }
    const record = {
      version: 1,
      session: SESSION_NAME,
      lease_id: `lease-${crypto.randomBytes(12).toString('hex')}`,
      owner: sanitizeOwner(owner),
      tab_index: index,
      fingerprint,
      created_at: nowIso(),
      expires_at: now + ttlMs,
      ttl_ms: ttlMs,
    };
    writeLeaseUnsafe(stateDir, record);
    return record;
  }, 3000);
}

async function waitForLeaseFree(stateDir, waitMs) {
  const deadline = Date.now() + waitMs;
  while (true) {
    const cur = readLease(stateDir);
    if (!cur || !leaseActive(cur)) return;
    if (Date.now() >= deadline) {
      throw new CliError('tab_lease_timeout', 'timed out waiting for the Edge tabs lease', { holder: publicLease(cur) }, 3);
    }
    await sleep(200);
  }
}

function touchLease(stateDir, leaseId, ttlMs) {
  return withStateLock(stateDir, () => {
    const cur = readLeaseUnsafe(stateDir);
    if (!cur) throw new CliError('lease_invalid', 'lease not found', {}, 3);
    if (cur.lease_id !== leaseId) throw new CliError('lease_not_owner', 'lease id does not match the active lease', {}, 3);
    if (!leaseActive(cur)) throw new CliError('lease_expired', 'lease expired', {}, 3);
    cur.expires_at = Date.now() + Math.min(Number(cur.ttl_ms) || ttlMs, MAX_LEASE_TTL_MS);
    cur.touched_at = nowIso();
    writeLeaseUnsafe(stateDir, cur);
    return cur;
  }, 3000);
}

function updateLeaseFingerprint(stateDir, leaseId, fingerprint) {
  return withStateLock(stateDir, () => {
    const cur = readLeaseUnsafe(stateDir);
    if (!cur || cur.lease_id !== leaseId) throw new CliError('lease_invalid', 'lease disappeared before update', {}, 3);
    cur.fingerprint = fingerprint;
    cur.expires_at = Date.now() + (Number(cur.ttl_ms) || DEFAULT_LEASE_TTL_MS);
    cur.touched_at = nowIso();
    writeLeaseUnsafe(stateDir, cur);
    return cur;
  }, 3000);
}

function releaseLease(stateDir, leaseId) {
  return withStateLock(stateDir, () => {
    const cur = readLeaseUnsafe(stateDir);
    if (!cur) throw new CliError('lease_not_found', 'no active lease to release', {}, 3);
    if (cur.lease_id !== leaseId) throw new CliError('lease_not_owner', 'lease id does not match the active lease', {}, 3);
    fs.unlinkSync(leasePath(stateDir));
    return { released: true };
  }, 3000);
}

function validateLeaseForAction(stateDir, leaseId) {
  if (!leaseId) throw new CliError('missing_lease', 'requires --lease <id> from claim', {}, 2);
  const cur = readLease(stateDir);
  if (!cur) throw new CliError('lease_invalid', 'lease not found; run claim first', {}, 3);
  if (cur.lease_id !== leaseId) throw new CliError('lease_not_owner', 'lease id does not match the active lease', {}, 3);
  if (!leaseActive(cur)) throw new CliError('lease_expired', 'lease expired; run claim again', {}, 3);
  return cur;
}

// ---------------------------------------------------------------------------
// Guard watcher (edge-guard.ps1 high-frequency desktop state sampling)
// ---------------------------------------------------------------------------

function normalizeEdgeCaption(title) {
  // Edge appends the number of other tabs to the window caption (e.g. "和另外 2 个页面"),
  // which changes when the MCP extension opens/closes its temporary connect tab even
  // though the active tab is unchanged. Strip only that count suffix.
  return String(title ?? '')
    .replace(/\s*和另外\s*\d+\s*个页面/g, '')
    .replace(/\s*and\s+\d+\s+more\s+pages?/gi, '')
    .trim();
}

function edgeCaptionMap(snap) {
  const map = new Map();
  for (const w of (Array.isArray(snap.edge_windows) ? snap.edge_windows : [])) {
    const hwnd = Number(w.hwnd) || 0;
    if (hwnd) map.set(hwnd, normalizeEdgeCaption(w.title));
  }
  return map;
}

function guardSignature(snap) {
  const edges = Array.from(edgeCaptionMap(snap).entries())
    .sort((a, b) => (a[0] - b[0]) || a[1].localeCompare(b[1]));
  return JSON.stringify(edges);
}

function minimalGuard(snap) {
  if (!snap) return null;
  const clip = (s, n = 300) => String(s ?? '').slice(0, n);
  return {
    foreground_hwnd: Number(snap.foreground_hwnd) || 0,
    foreground_pid: Number(snap.foreground_pid) || 0,
    foreground_process: clip(snap.foreground_process, 80),
    foreground_title: clip(snap.foreground_title),
    cursor_x: Number(snap.cursor_x) || 0,
    cursor_y: Number(snap.cursor_y) || 0,
    last_input_tick: Number(snap.last_input_tick) || 0,
    edge_windows: (Array.isArray(snap.edge_windows) ? snap.edge_windows : [])
      .map(w => ({ hwnd: Number(w.hwnd) || 0, title: clip(w.title) })),
    edge_caption_hash: crypto.createHash('sha256').update(guardSignature(snap)).digest('hex').slice(0, 12),
  };
}

function detectGuardChange(before, after, options = {}) {
  const allowExpectedCaptionChange = options.allowExpectedCaptionChange === true;
  const acceptedReasons = [];
  const violationReasons = [];
  const fgBefore = Number(before.foreground_hwnd) || 0;
  const fgAfter = Number(after.foreground_hwnd) || 0;
  const tickBefore = Number(before.last_input_tick) || 0;
  const tickAfter = Number(after.last_input_tick) || 0;
  const tickChanged = tickBefore !== tickAfter;
  const fgChanged = fgBefore !== fgAfter;
  const cursorChanged = (Number(before.cursor_x) || 0) !== (Number(after.cursor_x) || 0) ||
    (Number(before.cursor_y) || 0) !== (Number(after.cursor_y) || 0);
  const captionBefore = edgeCaptionMap(before);
  const captionAfter = edgeCaptionMap(after);
  const changedHwnds = [];
  for (const hwnd of new Set([...captionBefore.keys(), ...captionAfter.keys()])) {
    if (captionBefore.get(hwnd) !== captionAfter.get(hwnd)) changedHwnds.push(hwnd);
  }
  // Only the foreground Edge window caption is treated as an active-tab proxy.
  // Background Edge windows are ignored so unrelated dynamic titles (unread counters,
  // timers) and title changes in a background controlled tab do not cause false aborts.
  const foregroundHwnds = new Set([fgBefore, fgAfter].filter(hwnd => hwnd !== 0));
  const relevantCaptionHwnds = changedHwnds.filter(hwnd => foregroundHwnds.has(hwnd));
  const ignoredCaptionHwnds = changedHwnds.filter(hwnd => !foregroundHwnds.has(hwnd));
  const captionChanged = relevantCaptionHwnds.length > 0;

  if (cursorChanged) {
    if (tickChanged) acceptedReasons.push('cursor_position_changed');
    else violationReasons.push('cursor_position_changed');
  }
  if (fgChanged) {
    if (tickChanged) acceptedReasons.push('foreground_window_changed');
    else violationReasons.push('foreground_window_changed');
  }
  if (captionChanged) {
    if (tickChanged) acceptedReasons.push('active_tab_caption_changed');
    else if (allowExpectedCaptionChange) acceptedReasons.push('expected_page_title_change');
    else violationReasons.push('active_tab_caption_changed');
  }
  if (tickChanged && acceptedReasons.length === 0 && violationReasons.length === 0) {
    acceptedReasons.push('input_activity');
  }
  const changed = fgChanged || cursorChanged || captionChanged || tickChanged;
  return {
    changed,
    accepted: violationReasons.length === 0 && acceptedReasons.length > 0,
    accepted_reasons: acceptedReasons,
    violation_reasons: violationReasons,
    reasons: violationReasons,
    input_tick_changed: tickChanged,
    ignored_background_caption_hwnds: ignoredCaptionHwnds,
    before: minimalGuard(before),
    after: minimalGuard(after),
  };
}

function makeGuardError(violation) {
  return new CliError(
    'guard_changed',
    'aborted: unexplained foreground window, cursor, or active Edge tab caption change during the operation',
    { guard: violation },
    3,
  );
}

class GuardWatcher {
  constructor({ scriptPath = GUARD_PS1, psExe = PS_EXE, intervalMs = DEFAULT_GUARD_INTERVAL_MS, spawnImpl = spawn, allowExpectedCaptionChange = false }) {
    this.scriptPath = scriptPath;
    this.psExe = psExe;
    this.intervalMs = intervalMs;
    this.spawnImpl = spawnImpl;
    this.allowExpectedCaptionChange = allowExpectedCaptionChange === true;
    this.child = null;
    this.stopping = false;
    this.startupBaseline = null;
    this.actionBaseline = null;
    this.lastSample = null;
    this.totalSamples = 0;
    this.samplesIgnoredBeforeMark = 0;
    this.marked = false;
    this.awaitingActionBaseline = false;
    this.actionActive = false;
    this.samplesAfterMark = 0;
    this.actionComplete = false;
    this.samplesAfterAction = 0;
    this.actionCompleteSeq = null;
    this.baselineSeq = null;
    this.acceptedUserChanges = 0;
    this.lastAcceptedReasons = [];
    this.acceptedReasonTotals = {};
    this.ignoredBackgroundCaptionHwnds = [];
    this.violation = null;
    this.exited = false;
    this._buf = '';
    this._stderr = '';
    this._resolveBaseline = null;
    this._rejectBaseline = null;
    this._resolveActionBaseline = null;
    this._resolveViolation = null;
    this._resolveFailure = null;
    this.baselinePromise = null;
    this.violationPromise = null;
    this.failurePromise = null;
  }

  start() {
    this.baselinePromise = new Promise((resolve, reject) => {
      this._resolveBaseline = resolve;
      this._rejectBaseline = reject;
    });
    this.violationPromise = new Promise(resolve => { this._resolveViolation = resolve; });
    this.failurePromise = new Promise(resolve => { this._resolveFailure = resolve; });
    this.child = this.spawnImpl(
      this.psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath, '-Action', 'watch', '-IntervalMs', String(this.intervalMs), '-Count', '0'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this._onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      this._stderr = (this._stderr + chunk).slice(-2000);
    });
    this.child.on('error', err => {
      if (!this.startupBaseline) this._rejectBaseline(new CliError('guard_probe_failed', `edge-guard.ps1 spawn failed: ${err.message}`, {}, 3));
      else if (this._resolveFailure) this._resolveFailure(new CliError('guard_probe_failed', `edge-guard.ps1 error: ${err.message}`, {}, 3));
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      if (!this.startupBaseline && !this.stopping) {
        this._rejectBaseline(new CliError('guard_probe_failed', `edge-guard.ps1 exited before baseline (code=${code} signal=${signal})`, {}, 3));
      } else if (this.startupBaseline && !this.stopping && this._resolveFailure) {
        this._resolveFailure(new CliError('guard_probe_exited', `edge-guard.ps1 exited during guard (code=${code} signal=${signal})`, {}, 3));
      }
    });
  }

  async abortPromise() {
    const winner = await Promise.race([
      this.violationPromise.then(v => ({ violation: v })),
      this.failurePromise.then(e => ({ failure: e })),
    ]);
    if (winner.violation) throw makeGuardError(winner.violation);
    throw winner.failure;
  }

  _onData(chunk) {
    this._buf += chunk;
    while (true) {
      const idx = this._buf.indexOf('\n');
      if (idx < 0) break;
      const line = this._buf.slice(0, idx).trim();
      this._buf = this._buf.slice(idx + 1);
      if (!line) continue;
      let snap;
      try { snap = JSON.parse(line); }
      catch { continue; }
      if (!snap || snap.ok !== true) continue;
      this.totalSamples++;
      this.lastSample = snap;
      if (!this.startupBaseline) {
        this.startupBaseline = snap;
        if (!this.marked) this.samplesIgnoredBeforeMark++;
        if (this._resolveBaseline) this._resolveBaseline(snap);
        continue;
      }
      if (!this.marked) {
        this.samplesIgnoredBeforeMark++;
        continue;
      }
      if (this.awaitingActionBaseline) {
        // The first sample received after markActionStart becomes the action baseline.
        // It is deliberately NOT counted toward samplesAfterMark/polls.
        this.actionBaseline = snap;
        this.baselineSeq = this.totalSamples;
        this.awaitingActionBaseline = false;
        this.actionActive = true;
        if (this._resolveActionBaseline) this._resolveActionBaseline(snap);
        continue;
      }
      if (!this.actionActive) continue;
      this.samplesAfterMark++;
      if (this.actionComplete) this.samplesAfterAction++;
      if (this.violation) continue;
      const diff = detectGuardChange(this.actionBaseline, snap, {
        allowExpectedCaptionChange: this.allowExpectedCaptionChange,
      });
      if (diff.ignored_background_caption_hwnds.length > 0) {
        const merged = new Set([...this.ignoredBackgroundCaptionHwnds, ...diff.ignored_background_caption_hwnds]);
        this.ignoredBackgroundCaptionHwnds = Array.from(merged).sort((a, b) => a - b);
      }
      if (diff.violation_reasons.length > 0) {
        const stats = this.getGuardStats();
        this.violation = {
          ...diff,
          reasons: diff.violation_reasons,
          sample_seq: this.totalSamples,
          baseline_seq: this.baselineSeq,
          accepted_user_changes: stats.accepted_user_changes,
          last_accepted_reasons: stats.last_accepted_reasons,
          accepted_reason_totals: stats.accepted_reason_totals,
          ignored_background_caption_hwnds: stats.ignored_background_caption_hwnds,
          samples_discarded_before_mark: stats.samples_discarded_before_mark,
        };
        if (this._resolveViolation) this._resolveViolation(this.violation);
        continue;
      }
      if (diff.accepted) {
        // One accepted sample counts as one change event, even if several reasons
        // (e.g. foreground + active caption) are explained by the same input tick.
        this.acceptedUserChanges++;
        this.lastAcceptedReasons = [...diff.accepted_reasons];
        for (const reason of diff.accepted_reasons) {
          this.acceptedReasonTotals[reason] = (this.acceptedReasonTotals[reason] || 0) + 1;
        }
      }
      this.actionBaseline = snap;
    }
  }

  async waitBaseline(timeoutMs = 10000) {
    const timeout = sleep(timeoutMs).then(() => { throw new CliError('guard_baseline_timeout', 'edge-guard.ps1 baseline timed out', {}, 3); });
    return Promise.race([this.baselinePromise, timeout]);
  }

  async markActionStart(timeoutMs = GUARD_BASELINE_TIMEOUT_MS) {
    if (this.marked) {
      throw new CliError('guard_internal_error', 'markActionStart called more than once', {}, 3);
    }
    if (this.exited || this.stopping) {
      throw new CliError('guard_probe_exited', 'edge-guard.ps1 exited before action baseline', {}, 3);
    }
    this.marked = true;
    this.actionActive = false;
    this.awaitingActionBaseline = true;
    this.actionBaseline = null;
    this.baselineSeq = null;
    this.samplesAfterMark = 0;
    this.actionComplete = false;
    this.samplesAfterAction = 0;
    this.actionCompleteSeq = null;
    this.acceptedUserChanges = 0;
    this.lastAcceptedReasons = [];
    this.acceptedReasonTotals = {};
    this.ignoredBackgroundCaptionHwnds = [];
    this.violation = null;
    this._buf = '';
    const actionBaselinePromise = new Promise((resolve, reject) => {
      this._resolveActionBaseline = resolve;
      this._rejectActionBaseline = reject;
    });
    const timeout = sleep(timeoutMs).then(() => {
      if (this.awaitingActionBaseline) {
        this.awaitingActionBaseline = false;
        this.actionActive = false;
      }
      throw new CliError('guard_baseline_timeout', `timed out waiting for a post-mark edge-guard.ps1 sample (${timeoutMs}ms)`, { timeout_ms: timeoutMs }, 3);
    });
    return Promise.race([
      actionBaselinePromise,
      this.failurePromise.then(e => { throw e; }),
      timeout,
    ]);
  }

  getGuardStats() {
    return {
      accepted_user_changes: this.acceptedUserChanges,
      last_accepted_reasons: [...this.lastAcceptedReasons],
      accepted_reason_totals: { ...this.acceptedReasonTotals },
      ignored_background_caption_hwnds: [...this.ignoredBackgroundCaptionHwnds],
      baseline_seq: this.baselineSeq,
      samples_discarded_before_mark: this.samplesIgnoredBeforeMark,
    };
  }

  getViolation() { return this.violation; }

  markActionComplete() {
    if (this.actionComplete) {
      throw new CliError('guard_internal_error', 'markActionComplete called more than once', {}, 3);
    }
    if (!this.actionActive) {
      throw new CliError('guard_internal_error', 'markActionComplete called before action baseline', {}, 3);
    }
    this.actionComplete = true;
    this.samplesAfterAction = 0;
    this.actionCompleteSeq = this.totalSamples;
  }

  async waitTailPolls(count, timeoutMs) {
    if (!this.actionComplete) {
      throw new CliError('guard_internal_error', 'waitTailPolls called before markActionComplete', {}, 3);
    }
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.violation) throw makeGuardError(this.violation);
      if (this.samplesAfterAction >= count) return this.samplesAfterAction;
      if (this.exited) {
        if (this.violation) throw makeGuardError(this.violation);
        throw new CliError('guard_probe_exited', 'edge-guard.ps1 exited before enough post-action samples', {}, 3);
      }
      if (Date.now() > deadline) {
        throw new CliError('guard_poll_timeout', `timed out waiting for ${count} post-action guard samples`, {
          tail_samples: this.samplesAfterAction,
          action_samples: this.samplesAfterMark - this.samplesAfterAction,
        }, 3);
      }
      await sleep(20);
    }
  }

  stop() {
    this.stopping = true;
    if (this.child && !this.exited) {
      try { this.child.kill(); } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// MCP stdio client (Playwright MCP extension bridge)
// ---------------------------------------------------------------------------

function buildMcpArgs(mcpCli) {
  return [
    mcpCli,
    '--extension',
    '--browser', 'msedge',
    '--background',
    '--session-name', SESSION_NAME,
    '--resume-session',
    '--redact-url-params', SENSITIVE_PARAM_NAMES.join(','),
  ];
}

function mapMcpError(err) {
  if (err instanceof CliError) return err;
  const msg = String(err && err.message ? err.message : err);
  if (/Tab \d+ not found/i.test(msg)) {
    return new CliError('tab_not_owned_or_missing', 'tab is not owned by this session or does not exist (unauthorized tabs are invisible; do not use UIA/dp)', { detail: msg }, 3);
  }
  if (/Playwright Extension not found/i.test(msg)) {
    return new CliError('extension_unavailable', 'Playwright Extension not found in default Edge profile; run setup-check (no profile/headless/foreground fallback)', { detail: msg }, 3);
  }
  if (/not allowed|forbidden/i.test(msg)) {
    return new CliError('forbidden_by_extension', 'operation refused by extension policy', { detail: msg }, 3);
  }
  if (/timeout/i.test(msg)) {
    return new CliError('mcp_timeout', 'MCP request timed out', { detail: msg }, 1);
  }
  if (/exited|ECONNREFUSED|disconnected|closed/i.test(msg)) {
    return new CliError('mcp_connection_failed', 'MCP/extension connection failed', { detail: msg }, 3);
  }
  return new CliError('mcp_error', msg, {}, 1);
}

class McpClient {
  constructor({ mcpCli, cwd, token, timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn }) {
    this.mcpCli = mcpCli;
    this.cwd = cwd;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.spawnImpl = spawnImpl;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buf = '';
    this.stderrLines = [];
    this.closed = false;
    this.exited = false;
    this.toolCounts = { select: 0, new: 0, list: 0, close: 0, total: 0 };
  }

  async start() {
    fs.mkdirSync(this.cwd, { recursive: true });
    const env = { ...process.env, PLAYWRIGHT_MCP_EXTENSION_TOKEN: this.token, PLAYWRIGHT_MCP_BACKGROUND: '1' };
    for (const k of ['PLAYWRIGHT_MCP_CDP_ENDPOINT', 'PLAYWRIGHT_MCP_BROWSER', 'PLAYWRIGHT_MCP_PROFILE_DIR_NAME', 'PLAYWRIGHT_MCP_HEADLESS', 'PLAYWRIGHT_MCP_EXTENSION', 'PLAYWRIGHT_MCP_SESSION_NAME', 'PLAYWRIGHT_MCP_RESUME_SESSION']) delete env[k];
    this.child = this.spawnImpl(process.execPath, buildMcpArgs(this.mcpCli), {
      cwd: this.cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this._onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrLines.push(redactText(line, this.token));
        if (this.stderrLines.length > 20) this.stderrLines.shift();
      }
    });
    this.child.on('error', err => this._failAll(new Error(`mcp spawn error: ${err.message}`)));
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      const tail = this.stderrLines.length ? ` stderr=${this.stderrLines.join(' | ')}` : '';
      this._failAll(new Error(`mcp server exited code=${code} signal=${signal}${tail}`));
    });
    const init = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'win-pilot-edge-tabs', version: VERSION },
    });
    this.notify('notifications/initialized', {});
    return init;
  }

  _onData(chunk) {
    this.buf += chunk;
    while (true) {
      const idx = this.buf.indexOf('\n');
      if (idx < 0) break;
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch { continue; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(redactText(JSON.stringify(msg.error), this.token)));
        else p.resolve(msg.result);
      } else if (msg.id !== undefined && msg.method) {
        this._send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported by win-pilot edge-tabs client' } });
      }
    }
  }

  _send(obj) {
    if (!this.child || this.exited || !this.child.stdin.writable) throw new Error('mcp server not running');
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  notify(method, params) {
    try { this._send({ jsonrpc: '2.0', method, params }); } catch {}
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`timeout waiting for ${method}`));
        }
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this._send({ jsonrpc: '2.0', id, method, params }); }
      catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async callTool(name, args = {}) {
    this.toolCounts.total += 1;
    if (name === 'browser_tabs' && args && typeof args === 'object') {
      const action = String(args.action || '');
      if (action === 'select') this.toolCounts.select += 1;
      else if (action === 'new') this.toolCounts.new += 1;
      else if (action === 'list') this.toolCounts.list += 1;
      else if (action === 'close') this.toolCounts.close += 1;
    }
    let res;
    try {
      res = await this.request('tools/call', { name, arguments: args });
    } catch (e) {
      throw mapMcpError(e);
    }
    const texts = (res && Array.isArray(res.content) ? res.content : [])
      .filter(c => c && c.type === 'text').map(c => c.text);
    const text = texts.join('\n');
    if (res && res.isError) throw mapMcpError(new Error(redactText(text || `tool ${name} failed`, this.token)));
    return { text, structured: res ? res.structuredContent : undefined };
  }

  _failAll(err) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }

  kill() {
    if (this.child && !this.exited) {
      try { this.child.kill(); } catch {}
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.child) return;
    try { if (this.child.stdin.writable) this.child.stdin.end(); } catch {}
    await sleep(100);
    if (!this.exited) {
      try { this.child.kill(); } catch {}
      await Promise.race([new Promise(r => this.child.once('exit', r)), sleep(1000)]);
    }
    this._failAll(new Error('mcp client closed'));
  }
}

// ---------------------------------------------------------------------------
// Guarded MCP session orchestration
// ---------------------------------------------------------------------------

async function runEdgeSession({ config, token, operation, allowExpectedCaptionChange = false }) {
  const watcher = new GuardWatcher({
    scriptPath: config.guardScript,
    psExe: config.psExe,
    intervalMs: config.pollIntervalMs,
    allowExpectedCaptionChange,
  });
  let client = null;
  try {
    watcher.start();
    await watcher.waitBaseline();
    client = new McpClient({
      mcpCli: config.mcpCli,
      cwd: config.cwd,
      token,
      timeoutMs: config.timeoutMs,
    });
    const startOutcome = await Promise.race([
      client.start().then(v => ({ ok: true, v })).catch(e => ({ ok: false, e })),
      watcher.abortPromise().then(() => ({ ok: false })).catch(e => ({ ok: false, e })),
    ]);
    if (!startOutcome.ok) {
      if (startOutcome.e instanceof CliError) throw startOutcome.e;
      throw mapMcpError(startOutcome.e);
    }
    await watcher.markActionStart();
    const opOutcome = await Promise.race([
      operation(client, watcher).then(v => ({ ok: true, v })).catch(e => ({ ok: false, e })),
      watcher.abortPromise().then(() => ({ ok: false })).catch(e => ({ ok: false, e, guardAbort: true })),
    ]);
    if (!opOutcome.ok) {
      client.kill();
      if (watcher.getViolation()) throw makeGuardError(watcher.getViolation());
      if (opOutcome.guardAbort && opOutcome.e instanceof CliError) throw opOutcome.e;
      throw mapMcpError(opOutcome.e);
    }
    watcher.markActionComplete();
    const waitTimeout = Math.max(5000, config.pollCount * config.pollIntervalMs * 4);
    await watcher.waitTailPolls(config.pollCount, waitTimeout);
    if (watcher.getViolation()) throw makeGuardError(watcher.getViolation());
    const guardStats = watcher.getGuardStats();
    return {
      result: opOutcome.v,
      guard: {
        polls: watcher.samplesAfterMark,
        tail_polls: watcher.samplesAfterAction,
        min_polls: MIN_GUARD_POLLS,
        interval_ms: config.pollIntervalMs,
        baseline_seq: guardStats.baseline_seq,
        samples_discarded_before_mark: guardStats.samples_discarded_before_mark,
        accepted_user_changes: guardStats.accepted_user_changes,
        last_accepted_reasons: guardStats.last_accepted_reasons,
        accepted_reason_totals: guardStats.accepted_reason_totals,
        ignored_background_caption_hwnds: guardStats.ignored_background_caption_hwnds,
        violation: null,
      },
    };
  } finally {
    watcher.stop();
    if (client) await client.close();
  }
}

async function fetchTabsRaw({ config, token, reattach = false }) {
  const stateBefore = readSessionState(config.stateDir);
  if (!reattach && stateBefore.empty) throw emptySessionError();
  const r = await runEdgeSession({
    config,
    token,
    operation: async client => {
      const res = await client.callTool('browser_tabs', { action: 'list' });
      return { text: res.text };
    },
  });
  const tabs = parseTabs(r.result.text);
  if (reattach) {
    if (stateBefore.empty && tabs.length > 0 && tabs.every(t => t.url === 'about:blank')) {
      throw new CliError('unexpected_new_tab', 'list --reattach saw only about:blank; MCP ensureTab created an implicit tab. Drag a real tab into the win-pilot-edge group, make it current, then retry with --confirm-reattach', { reattach: true }, 3);
    }
  } else if (detectUnexpectedNewTab(stateBefore, tabs)) {
    markSessionEmpty(config.stateDir, true);
    throw new CliError('unexpected_new_tab', 'controlled tabs disappeared (manual close?); MCP ensureTab created an implicit about:blank tab. Close that blank tab and run ensure to create a controlled tab explicitly', { implicit_new_suppressed: false, session_marked_empty: true }, 3);
  }
  markSessionEmpty(config.stateDir, tabs.length === 0, tabs.map(t => t.fingerprint));
  return { tabs, guard: r.guard };
}

function publicTabs(tabs, token) {
  return tabs.map(t => ({
    index: t.index,
    title: redactText(t.title, token),
    url: redactUrl(t.url),
    current: t.current,
    fingerprint: t.fingerprint,
  }));
}

async function doList(opts, deps = {}) {
  const config = requireRuntime(opts, deps);
  if (opts.reattach === true && opts['confirm-reattach'] !== true) {
    throw new CliError('confirm_reattach_required', 'list --reattach requires --confirm-reattach after manually making the target tab current in Edge', {}, 2);
  }
  if (opts.reattach === true && !readSessionState(config.stateDir).empty) {
    throw new CliError('reattach_not_needed', 'session is not empty; run plain list/ensure instead of --reattach', {}, 3);
  }
  const { tabs, guard } = await fetchTabsRaw({ config, token: config.token, reattach: opts.reattach === true });
  return {
    ok: true,
    command: 'list',
    session: SESSION_NAME,
    tabs: publicTabs(tabs, config.token),
    count: tabs.length,
    guard,
  };
}

async function doClaim(opts, deps = {}) {
  const config = requireRuntime(opts, deps);
  const index = parseIntOpt(opts.index, 'index', 0, 10000, undefined);
  if (index === undefined) throw new CliError('missing_index', 'claim requires --index <n>', {}, 2);
  const waitMs = parseIntOpt(opts.wait, 'wait', 0, 600000, 0);
  const ttlMs = normalizeTtl(opts.ttl);
  const owner = sanitizeOwner(opts.owner);
  const pre = readLease(config.stateDir);
  if (pre && leaseActive(pre)) {
    if (waitMs <= 0) throw new CliError('tab_leased', 'another agent holds the Edge tabs lease', { holder: publicLease(pre) }, 3);
    await waitForLeaseFree(config.stateDir, waitMs);
  }
  const { tabs, guard } = await fetchTabsRaw({ config, token: config.token });
  const tab = tabs.find(t => t.index === index);
  if (!tab) throw new CliError('tab_not_owned_or_missing', `tab index ${index} is not visible/owned by the session`, {}, 3);
  const lease = acquireLease(config.stateDir, { index, fingerprint: tab.fingerprint, owner, ttlMs });
  return {
    ok: true,
    command: 'claim',
    session: SESSION_NAME,
    lease_id: lease.lease_id,
    owner: lease.owner,
    tab_index: lease.tab_index,
    fingerprint: lease.fingerprint,
    created_at: lease.created_at,
    expires_at: lease.expires_at,
    ttl_ms: lease.ttl_ms,
    guard,
  };
}

async function doEnsure(command, opts, deps = {}) {
  const config = requireRuntime(opts, deps);
  const pre = readLease(config.stateDir);
  if (pre && leaseActive(pre)) {
    throw new CliError('tab_leased', 'another agent holds the Edge tabs lease', { holder: publicLease(pre) }, 3);
  }
  const stateBefore = readSessionState(config.stateDir);
  const wasEmpty = stateBefore.empty;
  const actionDiag = {
    command,
    session_empty_before: wasEmpty,
    new_called: false,
    list_calls: 0,
    auto_select_used: false,
    select_calls: 0,
    new_calls: 0,
    reused: false,
    stages: [],
  };
  const markStage = stage => { actionDiag.stages.push(`${Date.now()}:${stage}`); };
  let outcome;
  let mcpClientRef = null;
  try {
    outcome = await runEdgeSession({
      config,
      token: config.token,
      operation: async client => {
        mcpClientRef = client;
        syncActionDiag(client, actionDiag);
        let tabs = [];
        if (!wasEmpty) {
          markStage('list_start');
          const res = await client.callTool('browser_tabs', { action: 'list' });
          syncActionDiag(client, actionDiag);
          markStage('list_done');
          tabs = parseTabs(res.text);
          if (detectUnexpectedNewTab(stateBefore, tabs)) {
            markSessionEmpty(config.stateDir, true);
            throw new CliError('unexpected_new_tab', 'controlled tabs disappeared (manual close?); MCP ensureTab created an implicit about:blank tab. Close that blank tab and run ensure again', { action_diag: { ...actionDiag } }, 3);
          }
        }
        let created = false;
        if (tabs.length === 0) {
          markStage('explicit_new_start');
          const newRes = await client.callTool('browser_tabs', { action: 'new' });
          syncActionDiag(client, actionDiag);
          actionDiag.new_called = actionDiag.new_calls > 0;
          created = true;
          markStage('explicit_new_done');
          tabs = parseTabs(newRes.text);
          if (tabs.length === 0) {
            markStage('list_after_new_start');
            const listRes = await client.callTool('browser_tabs', { action: 'list' });
            syncActionDiag(client, actionDiag);
            markStage('list_after_new_done');
            tabs = parseTabs(listRes.text);
          }
        } else {
          actionDiag.reused = true;
        }
        if (tabs.length === 0) {
          throw new CliError('ensure_failed', 'no controlled tab visible after ensure/open', { created, action_diag: { ...actionDiag } }, 3);
        }
        if (!tabs.some(t => t.current)) {
          throw new CliError('no_current_tab', 'ensure/open did not produce an MCP current tab', { created, action_diag: { ...actionDiag } }, 3);
        }
        return { tabs, created };
      },
    });
  } catch (e) {
    syncActionDiag(mcpClientRef, actionDiag);
    if (e instanceof CliError) {
      e.extra = { ...(e.extra || {}), action_diag: { ...actionDiag } };
    }
    throw e;
  }
  markSessionEmpty(config.stateDir, false, outcome.result.tabs.map(t => t.fingerprint));
  return {
    ok: true,
    command,
    session: SESSION_NAME,
    action: outcome.result.created ? 'created' : 'reused',
    new_called: outcome.result.created,
    count: outcome.result.tabs.length,
    tabs: publicTabs(outcome.result.tabs, config.token),
    action_diag: actionDiag,
    guard: outcome.guard,
  };
}

function doStatus(opts, deps = {}) {
  const paths = getPaths(opts, deps);
  const lease = readLease(paths.stateDir);
  const provided = opts.lease ? String(opts.lease) : null;
  const active = leaseActive(lease);
  const out = {
    ok: true,
    command: 'status',
    session: SESSION_NAME,
    lease: publicLease(lease),
    active,
  };
  if (provided) out.lease_id_matches = !!lease && lease.lease_id === provided;
  return out;
}

function doRelease(opts, deps = {}) {
  const paths = getPaths(opts, deps);
  if (!opts.lease) throw new CliError('missing_lease', 'release requires --lease <id>', {}, 2);
  return { ok: true, command: 'release', session: SESSION_NAME, ...releaseLease(paths.stateDir, String(opts.lease)) };
}

function buildActionSpec(command, opts, lease) {
  if (command === 'snapshot') {
    const depth = parseIntOpt(opts.depth, 'depth', 1, 50, undefined);
    return { tool: 'browser_snapshot', args: depth !== undefined ? { depth } : {}, description: 'snapshot' };
  }
  if (command === 'navigate') {
    if (!opts.url) throw new CliError('missing_url', 'navigate requires --url <http(s)-url>', {}, 2);
    const url = validateNavigateUrl(opts.url);
    return { tool: 'browser_navigate', args: { url }, description: 'navigate', url };
  }
  if (command === 'eval') {
    const src = readTextArg(opts.function, 'function');
    validateEvalSource(src);
    return { tool: 'browser_evaluate', args: { function: src }, description: 'eval' };
  }
  if (command === 'click') {
    if (!opts.target) throw new CliError('missing_target', 'click requires --target <ref|selector>', {}, 2);
    const args = { target: String(opts.target) };
    if (opts.element) args.element = String(opts.element);
    if (opts.double) args.doubleClick = true;
    return { tool: 'browser_click', args, description: 'click' };
  }
  if (command === 'type') {
    if (!opts.target) throw new CliError('missing_target', 'type requires --target <ref|selector>', {}, 2);
    const text = readTextArg(opts.text, 'text');
    const args = { target: String(opts.target), text };
    if (opts.element) args.element = String(opts.element);
    if (opts.submit) args.submit = true;
    return { tool: 'browser_type', args, description: 'type' };
  }
  if (command === 'close') {
    if (opts.confirm !== true) throw new CliError('confirm_required', 'close requires --confirm', {}, 2);
    return { tool: 'browser_tabs', args: { action: 'close', index: lease.tab_index }, description: 'close' };
  }
  throw new CliError('unknown_command', `unknown command: ${command}`, {}, 2);
}

async function doAction(command, opts, deps = {}) {
  if (command === 'close' && opts.confirm !== true) {
    throw new CliError('confirm_required', 'close requires --confirm', {}, 2);
  }
  const config = requireRuntime(opts, deps);
  const stateBefore = readSessionState(config.stateDir);
  if (stateBefore.empty) throw emptySessionError();
  const lease = validateLeaseForAction(config.stateDir, opts.lease ? String(opts.lease) : null);
  const spec = buildActionSpec(command, opts, lease);
  touchLease(config.stateDir, lease.lease_id, lease.ttl_ms || DEFAULT_LEASE_TTL_MS);
  let mcpClientRef = null;
  let completedClose = null;
  const actionDiag = {
    command,
    leased_index: lease.tab_index,
    tool: spec.tool,
    auto_select_used: false,
    select_branch: 'removed',
    select_calls: 0,
    new_calls: 0,
    list_calls: 0,
    pre_current_index: null,
    pre_tab_current: null,
    post_current_index: null,
    stages: [],
  };
  const markStage = stage => { actionDiag.stages.push(`${Date.now()}:${stage}`); };
  let outcome;
  try {
    outcome = await runEdgeSession({
      config,
      token: config.token,
      allowExpectedCaptionChange: PAGE_TITLE_CHANGING_COMMANDS.has(command),
      operation: async client => {
        mcpClientRef = client;
        syncActionDiag(client, actionDiag);
        markStage('pre_list_start');
        const preTabs = parseTabs((await client.callTool('browser_tabs', { action: 'list' })).text);
        syncActionDiag(client, actionDiag);
        markStage('pre_list_done');
        if (detectUnexpectedNewTab(stateBefore, preTabs)) {
          markSessionEmpty(config.stateDir, true);
          let leaseReleased = false;
          try { releaseLease(config.stateDir, lease.lease_id); leaseReleased = true; } catch {}
          throw actionUnexpectedNewTabError(leaseReleased, { ...actionDiag });
        }
        const preCurrent = preTabs.find(t => t.current);
        actionDiag.pre_current_index = preCurrent ? preCurrent.index : null;
        const tab = preTabs.find(t => t.index === lease.tab_index);
        if (!tab) throw new CliError('tab_not_owned_or_missing', `tab index ${lease.tab_index} is not visible/owned by the session`, {}, 3);
        actionDiag.pre_tab_current = tab.current;
        if (tab.fingerprint !== lease.fingerprint) {
          throw new CliError('lease_tab_changed', 'leased tab title/URL changed since claim; release and claim again', { expected_fingerprint: lease.fingerprint, actual_fingerprint: tab.fingerprint }, 3);
        }
        if (command !== 'close' && !tab.current) {
          markStage('refused_tab_not_current');
          throw new CliError(
            'tab_not_current',
            'leased tab is not the MCP current tab; switch to it manually in Edge and retry (auto browser_tabs select is forbidden: it calls Page.bringToFront)',
            { leased_index: lease.tab_index, current_index: actionDiag.pre_current_index, auto_select_used: actionDiag.auto_select_used, action_diag: { ...actionDiag } },
            3,
          );
        }
        markStage('tool_call_start');
        const toolRes = await client.callTool(spec.tool, spec.args);
        syncActionDiag(client, actionDiag);
        markStage('tool_call_done');
        const remainingFingerprints = command === 'close'
          ? preTabs.filter(t => t.index !== lease.tab_index).map(t => t.fingerprint)
          : null;
        if (command === 'close') {
          completedClose = { pre_count: preTabs.length, remaining_fingerprints: remainingFingerprints };
        }
        let postTab = null;
        let postTabsForResult = null;
        if (command !== 'close') {
          markStage('post_list_start');
          const postTabs = parseTabs((await client.callTool('browser_tabs', { action: 'list' })).text);
          syncActionDiag(client, actionDiag);
          postTabsForResult = postTabs;
          markStage('post_list_done');
          const cur = postTabs.find(t => t.current);
          actionDiag.post_current_index = cur ? cur.index : null;
          if (!cur || cur.index !== lease.tab_index) {
            throw new CliError(
              'active_tab_changed_in_session',
              'after the operation, the MCP current tab is not the leased tab',
              { current_index: cur ? cur.index : null, leased_index: lease.tab_index, auto_select_used: actionDiag.auto_select_used, action_diag: { ...actionDiag } },
              3,
            );
          }
          postTab = postTabs.find(t => t.index === lease.tab_index) || cur;
        }
        return {
          text: toolRes.text,
          post_tab: postTab ? { index: postTab.index, fingerprint: postTab.fingerprint, title: postTab.title, url: postTab.url } : null,
          pre_count: preTabs.length,
          post_fingerprints: postTabsForResult ? postTabsForResult.map(t => t.fingerprint) : null,
          remaining_fingerprints: remainingFingerprints,
        };
      },
    });
  } catch (e) {
    syncActionDiag(mcpClientRef, actionDiag);
    let closeFinalized = null;
    if (command === 'close' && completedClose) {
      try {
        const leaseReleased = finalizeCloseSession(config.stateDir, lease.lease_id, completedClose.pre_count, completedClose.remaining_fingerprints);
        closeFinalized = { close_state_finalized: true, lease_released: leaseReleased };
      } catch (finalizeErr) {
        closeFinalized = { close_state_finalized: false, close_state_error: String(finalizeErr && finalizeErr.message || finalizeErr) };
      }
    }
    if (e instanceof CliError) {
      e.extra = { ...(e.extra || {}), action_diag: { ...actionDiag }, ...(closeFinalized || {}) };
    }
    throw e;
  }

  let fingerprintAfter = lease.fingerprint;
  let closeLeaseReleased = false;
  if (command === 'close') {
    closeLeaseReleased = finalizeCloseSession(config.stateDir, lease.lease_id, outcome.result.pre_count, outcome.result.remaining_fingerprints);
  } else if (outcome.result.post_tab) {
    fingerprintAfter = outcome.result.post_tab.fingerprint;
    updateLeaseFingerprint(config.stateDir, lease.lease_id, fingerprintAfter);
    markSessionEmpty(config.stateDir, false, outcome.result.post_fingerprints || undefined);
  }

  let resultText = outcome.result.text || '';
  let truncated = false;
  if (resultText.length > MAX_RESULT_TEXT) {
    resultText = resultText.slice(0, MAX_RESULT_TEXT) + '\n...[truncated]';
    truncated = true;
  }
  const result = {
    ok: true,
    command,
    session: SESSION_NAME,
    lease_id: lease.lease_id,
    tab_index: lease.tab_index,
    fingerprint_before: lease.fingerprint,
    fingerprint_after: fingerprintAfter,
    tool: spec.tool,
    result_text: redactText(resultText, config.token),
    truncated,
    guard: outcome.guard,
  };
  if (spec.url) result.url = redactUrl(spec.url);
  if (command === 'close') result.released = closeLeaseReleased;
  return result;
}

// ---------------------------------------------------------------------------
// Self-test (offline; never launches or touches Edge)
// ---------------------------------------------------------------------------

async function runSelfTest() {
  const results = [];
  const check = (name, cond, detail) => {
    results.push({ name, ok: !!cond, detail: cond ? '' : (detail || 'failed') });
  };
  const waitUntil = async (pred, timeoutMs = 5000, stepMs = 10) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await sleep(stepMs);
    }
    return !!pred();
  };
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'win-pilot-edge-selftest-'));
  try {
    // 1. Forbidden operation list completeness.
    check('forbidden list has all six banned operations',
      FORBIDDEN_OPERATIONS.length === 6 &&
      FORBIDDEN_OPERATIONS.includes('Page.bringToFront') &&
      FORBIDDEN_OPERATIONS.includes('Target.activateTarget') &&
      FORBIDDEN_OPERATIONS.includes('Browser.setWindowBounds') &&
      FORBIDDEN_OPERATIONS.includes('ShowWindow') &&
      FORBIDDEN_OPERATIONS.includes('SetForegroundWindow') &&
      FORBIDDEN_OPERATIONS.includes('SetCursorPos'));

    // 2. Poll count hard floor.
    check('poll count below 20 rejected', (() => { try { normalizePollCount(19); return false; } catch (e) { return e.code === 'invalid_poll_count'; } })());
    check('poll count 20 accepted', normalizePollCount(20) === 20);
    check('poll interval bounds enforced', (() => { try { normalizePollInterval(1); return false; } catch (e) { return e.code === 'invalid_poll_interval'; } })());

    // 3. URL/token redaction.
    const secret = 'SELFTEST_SECRET_TOKEN_VALUE_123456';
    check('redactUrl removes query/hash', redactUrl('https://example.test/a/b?token=abc#frag') === 'https://example.test/a/b?<redacted>#<redacted>');
    check('redactUrl keeps about:blank readable', redactUrl('about:blank') === 'about:blank');
    check('redactText removes literal token', redactText(`x ${secret} y`, secret) === 'x [redacted-token] y');
    check('redactText redacts query secrets', redactText('https://x.test/?token=abc&ok=1', '') === 'https://x.test/?token=<redacted>&ok=1');

    // 4. Tab parser.
    const tabsSample = parseTabs('- 0: (current) [A](https://a.test/p?token=SECRET)\n- 1: [B](https://b.test/q)\nNo open tabs.');
    check('parseTabs finds two tabs', tabsSample.length === 2);
    check('parseTabs marks current only on 0', tabsSample[0].current === true && tabsSample[1].current === false);
    check('parseTabs keeps index/fingerprint', tabsSample[1].index === 1 && tabsSample[1].fingerprint === tabFingerprint('B', 'https://b.test/q'));
    check('parseTabs handles no tabs', parseTabs('No open tabs.').length === 0);

    // 5. Eval source guard.
    for (const bad of ['() => document.cookie', '() => localStorage.getItem("x")', '() => fetch("/x")', '() => window.open("x")']) {
      check(`eval rejects ${bad}`, (() => { try { validateEvalSource(bad); return false; } catch (e) { return e.code === 'eval_forbidden'; } })());
    }
    check('eval allows DOM read', validateEvalSource('() => document.title') === '() => document.title');
    check('navigate rejects javascript scheme', (() => { try { validateNavigateUrl('javascript:alert(1)'); return false; } catch (e) { return e.code === 'invalid_url_scheme'; } })());
    for (const loopbackUrl of ['http://127.0.0.1:8080/', 'http://127.1.2.3/', 'http://localhost:3000/', 'http://LOCALHOST./', 'http://[::1]:8080/', 'http://0.0.0.0/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/']) {
      check(`navigate rejects loopback URL ${loopbackUrl}`, (() => { try { validateNavigateUrl(loopbackUrl); return false; } catch (e) { return e.code === 'loopback_blocked' && e.exitCode === 3; } })());
    }
    check('navigate allows public http/https URLs', validateNavigateUrl('https://example.com/a?x=1') === 'https://example.com/a?x=1' && validateNavigateUrl('http://neverssl.com/') === 'http://neverssl.com/');
    check('navigate still allows non-loopback private LAN URL for guard-managed access', validateNavigateUrl('http://10.83.21.71:8080/') === 'http://10.83.21.71:8080/');

    // 6. Guard change detection and user-input attribution.
    const guardBase = { foreground_hwnd: 111, cursor_x: 10, cursor_y: 20, last_input_tick: 100, edge_windows: [{ hwnd: 222, title: 'Tab A' }] };
    const guardSame = { ...guardBase, edge_windows: [{ hwnd: 222, title: 'Tab A' }] };
    const guardUnchanged = detectGuardChange(guardBase, guardSame);
    check('guard unchanged passes', guardUnchanged.changed === false && guardUnchanged.accepted === false && guardUnchanged.violation_reasons.length === 0);
    check('guard ignores Edge tab-count suffix changes', (() => {
      const withCount = { ...guardBase, edge_windows: [{ hwnd: 222, title: 'Doc A 和另外 2 个页面 - 个人 - Microsoft Edge' }] };
      const otherCount = { ...guardBase, edge_windows: [{ hwnd: 222, title: 'Doc A 和另外 3 个页面 - 个人 - Microsoft Edge' }] };
      return detectGuardChange(withCount, otherCount).changed === false;
    })());
    const tickOnly = detectGuardChange(guardBase, { ...guardSame, last_input_tick: 101 });
    check('guard accepts tick-only input activity', tickOnly.accepted === true && tickOnly.accepted_reasons.includes('input_activity') && tickOnly.violation_reasons.length === 0);
    const cursorUser = detectGuardChange(guardBase, { ...guardSame, cursor_x: 11, last_input_tick: 101 });
    check('guard accepts cursor move explained by input tick', cursorUser.accepted === true && cursorUser.accepted_reasons.includes('cursor_position_changed') && cursorUser.violation_reasons.length === 0);
    const cursorUnexplained = detectGuardChange(guardBase, { ...guardSame, cursor_x: 11 });
    check('guard rejects cursor move without input tick', cursorUnexplained.accepted === false && cursorUnexplained.violation_reasons.includes('cursor_position_changed'));
    const fgSteal = detectGuardChange(guardBase, { ...guardSame, foreground_hwnd: 222 });
    check('guard rejects Edge foreground steal without input tick', fgSteal.accepted === false && fgSteal.violation_reasons.includes('foreground_window_changed'));
    const fgUser = detectGuardChange(guardBase, { ...guardSame, foreground_hwnd: 222, last_input_tick: 101 });
    check('guard accepts foreground switch explained by input tick', fgUser.accepted === true && fgUser.accepted_reasons.includes('foreground_window_changed') && fgUser.violation_reasons.length === 0);
    const edgeFgBase = { ...guardBase, foreground_hwnd: 222 };
    const edgeLostNoTick = detectGuardChange(edgeFgBase, { ...guardSame, foreground_hwnd: 111 });
    check('guard rejects Edge losing foreground without input tick', edgeLostNoTick.accepted === false && edgeLostNoTick.violation_reasons.includes('foreground_window_changed'));
    const edgeLostUser = detectGuardChange(edgeFgBase, { ...guardSame, foreground_hwnd: 111, last_input_tick: 101 });
    check('guard accepts Edge losing foreground with input tick', edgeLostUser.accepted === true && edgeLostUser.accepted_reasons.includes('foreground_window_changed'));
    const edgeWinsBase = { ...guardBase, foreground_hwnd: 222, edge_windows: [{ hwnd: 222, title: 'Tab A' }, { hwnd: 333, title: 'Tab B' }] };
    const edgeToEdgeNoTick = detectGuardChange(edgeWinsBase, { ...edgeWinsBase, foreground_hwnd: 333 });
    check('guard rejects Edge window A to B foreground switch without input tick', edgeToEdgeNoTick.accepted === false && edgeToEdgeNoTick.violation_reasons.includes('foreground_window_changed'));
    const edgeToEdgeUser = detectGuardChange(edgeWinsBase, { ...edgeWinsBase, foreground_hwnd: 333, last_input_tick: 101 });
    check('guard accepts Edge window A to B foreground switch with input tick', edgeToEdgeUser.accepted === true && edgeToEdgeUser.accepted_reasons.includes('foreground_window_changed'));
    const bgCaptionWithOtherInput = detectGuardChange(guardBase, { ...guardSame, last_input_tick: 101, edge_windows: [{ hwnd: 222, title: 'Tab B' }] });
    check('guard ignores background Edge caption change even with input tick elsewhere',
      bgCaptionWithOtherInput.accepted === true &&
      bgCaptionWithOtherInput.accepted_reasons.includes('input_activity') &&
      !bgCaptionWithOtherInput.accepted_reasons.includes('active_tab_caption_changed') &&
      bgCaptionWithOtherInput.violation_reasons.length === 0 &&
      bgCaptionWithOtherInput.ignored_background_caption_hwnds.includes(222));
    const bgCaptionIdle = detectGuardChange(guardBase, { ...guardSame, edge_windows: [{ hwnd: 222, title: 'Tab B' }] });
    check('guard ignores background Edge caption change without input tick',
      bgCaptionIdle.changed === false && bgCaptionIdle.accepted === false && bgCaptionIdle.violation_reasons.length === 0);
    const fgCaptionUser = detectGuardChange(edgeFgBase, { ...guardSame, foreground_hwnd: 222, last_input_tick: 101, edge_windows: [{ hwnd: 222, title: 'Tab B' }] });
    check('guard accepts foreground Edge caption change with input tick', fgCaptionUser.accepted === true && fgCaptionUser.accepted_reasons.includes('active_tab_caption_changed'));
    const fgCaptionNoTick = detectGuardChange(edgeFgBase, { ...guardSame, foreground_hwnd: 222, edge_windows: [{ hwnd: 222, title: 'Tab B' }] });
    check('guard rejects foreground Edge caption change without input tick', fgCaptionNoTick.accepted === false && fgCaptionNoTick.violation_reasons.includes('active_tab_caption_changed'));
    const fgCaptionExpected = detectGuardChange(edgeFgBase,
      { ...edgeFgBase, edge_windows: [{ hwnd: 222, title: 'Tab B' }] },
      { allowExpectedCaptionChange: true });
    check('guard accepts foreground Edge expected page title change without input tick',
      fgCaptionExpected.accepted === true && fgCaptionExpected.accepted_reasons.includes('expected_page_title_change') &&
      fgCaptionExpected.violation_reasons.length === 0);
    // Accepted security boundary: the guard only sees the foreground Edge window caption.
    // A natural page title change and an in-window foreground tab switch to a tab with a
    // different title look identical (same hwnd, caption changed, no input tick), so with
    // expected_page_title_change opened both are accepted without a tick. This test pins
    // that deliberate limitation rather than pretending the two cases are distinguishable.
    const sameHwndTitleOnlyWithExpected = detectGuardChange(
      edgeFgBase,
      { ...edgeFgBase, edge_windows: [{ hwnd: 222, title: 'Tab B' }] },
      { allowExpectedCaptionChange: true },
    );
    check('guard accepts same-hwnd foreground title change with expected flag (accepted security boundary: cannot distinguish tab switch without tick)',
      sameHwndTitleOnlyWithExpected.accepted === true &&
      sameHwndTitleOnlyWithExpected.input_tick_changed === false &&
      sameHwndTitleOnlyWithExpected.before.foreground_hwnd === 222 &&
      sameHwndTitleOnlyWithExpected.after.foreground_hwnd === 222 &&
      sameHwndTitleOnlyWithExpected.accepted_reasons.length === 1 &&
      sameHwndTitleOnlyWithExpected.accepted_reasons[0] === 'expected_page_title_change' &&
      sameHwndTitleOnlyWithExpected.violation_reasons.length === 0);
    const fgStealWithExpectedCaption = detectGuardChange(guardBase, {
      ...guardBase,
      foreground_hwnd: 222,
      edge_windows: [{ hwnd: 222, title: 'Tab B' }],
    }, { allowExpectedCaptionChange: true });
    check('expected page title change allowance never excuses unexplained foreground steal',
      fgStealWithExpectedCaption.accepted === false &&
      fgStealWithExpectedCaption.violation_reasons.includes('foreground_window_changed') &&
      fgStealWithExpectedCaption.accepted_reasons.includes('expected_page_title_change'));
    const comboBase = { foreground_hwnd: 222, cursor_x: 10, cursor_y: 20, last_input_tick: 100, edge_windows: [{ hwnd: 222, title: 'Tab A' }, { hwnd: 333, title: 'Tab B' }, { hwnd: 444, title: 'Tab C' }] };
    const comboOk = detectGuardChange(comboBase, {
      ...comboBase,
      foreground_hwnd: 333,
      last_input_tick: 101,
      edge_windows: [{ hwnd: 222, title: 'Tab A' }, { hwnd: 333, title: 'Tab B2' }, { hwnd: 444, title: 'Tab C' }],
    });
    check('guard accepts same-sample foreground+caption change when tick explains both',
      comboOk.accepted === true && comboOk.accepted_reasons.includes('foreground_window_changed') &&
      comboOk.accepted_reasons.includes('active_tab_caption_changed') && comboOk.violation_reasons.length === 0);
    const comboNoTick = detectGuardChange(comboBase, {
      ...comboBase,
      foreground_hwnd: 333,
      edge_windows: [{ hwnd: 222, title: 'Tab A' }, { hwnd: 333, title: 'Tab B2' }, { hwnd: 444, title: 'Tab C' }],
    });
    check('guard rejects same-sample foreground+caption change without input tick',
      comboNoTick.accepted === false && comboNoTick.violation_reasons.includes('foreground_window_changed') &&
      comboNoTick.violation_reasons.includes('active_tab_caption_changed'));
    const comboBackground = detectGuardChange(comboBase, {
      ...comboBase,
      foreground_hwnd: 333,
      last_input_tick: 101,
      edge_windows: [{ hwnd: 222, title: 'Tab A' }, { hwnd: 333, title: 'Tab B2' }, { hwnd: 444, title: 'Tab C2' }],
    });
    check('guard ignores background Edge caption change in same-sample combo with foreground tick explanation',
      comboBackground.accepted === true &&
      comboBackground.accepted_reasons.includes('foreground_window_changed') &&
      comboBackground.accepted_reasons.includes('active_tab_caption_changed') &&
      comboBackground.violation_reasons.length === 0 &&
      comboBackground.ignored_background_caption_hwnds.includes(444));
    check('guard diff includes before/after process and window title detail', (() => {
      const withMeta = { ...guardBase, foreground_process: 'ElectronApp', foreground_title: 'Electron App Window', edge_windows: [{ hwnd: 222, title: 'Doc A 和另外 2 个页面 - 个人 - Microsoft Edge' }] };
      const withMetaAfter = { ...withMeta, foreground_hwnd: 222, foreground_process: 'msedge', foreground_title: 'Playwright Extension 和另外 3 个页面 - 个人 - Microsoft Edge', last_input_tick: 101, edge_windows: [{ hwnd: 222, title: 'Doc A 和另外 4 个页面 - 个人 - Microsoft Edge' }] };
      const d = detectGuardChange(withMeta, withMetaAfter);
      return d.before.foreground_process === 'ElectronApp' && d.after.foreground_process === 'msedge'
        && d.before.foreground_title === 'Electron App Window'
        && d.after.edge_windows[0].title.includes('Doc A');
    })());

    // 7. Lease lock and contention.
    const leaseDir = path.join(tempRoot, 'lease-state');
    const l1 = acquireLease(leaseDir, { index: 0, fingerprint: 'fp0', owner: 'agent-a', ttlMs: 60000 });
    check('lease acquire succeeds', /^lease-[0-9a-f]{24}$/.test(l1.lease_id));
    let leasedErr = null;
    try { acquireLease(leaseDir, { index: 0, fingerprint: 'fp0', owner: 'agent-b', ttlMs: 60000 }); } catch (e) { leasedErr = e; }
    check('second claim rejected with tab_leased', leasedErr && leasedErr.code === 'tab_leased');
    check('second claim does not expose lease id', leasedErr && !(JSON.stringify(leasedErr.extra || {}).includes(l1.lease_id)));
    check('status shows active lease', doStatus({}, { stateDir: leaseDir }).active === true);
    let wrongRelease = null;
    try { releaseLease(leaseDir, 'lease-deadbeefdeadbeefdeadbeef'); } catch (e) { wrongRelease = e; }
    check('release with wrong id refused', wrongRelease && wrongRelease.code === 'lease_not_owner');
    check('release with matching id works', releaseLease(leaseDir, l1.lease_id).released === true);

    // Expired lease takeover with --wait semantics (waitForLeaseFree).
    const l2 = acquireLease(leaseDir, { index: 1, fingerprint: 'fp1', owner: 'agent-a', ttlMs: 60 });
    await sleep(120);
    await waitForLeaseFree(leaseDir, 1000);
    const l3 = acquireLease(leaseDir, { index: 1, fingerprint: 'fp1', owner: 'agent-b', ttlMs: 60000 });
    check('expired lease can be taken over after wait', l3.lease_id !== l2.lease_id);
    releaseLease(leaseDir, l3.lease_id);

    // Stale lock recovery and live lock timeout.
    fs.mkdirSync(leaseDir, { recursive: true });
    fs.writeFileSync(leaseLockPath(leaseDir), 'stale\n');
    const past = new Date(Date.now() - 10000);
    fs.utimesSync(leaseLockPath(leaseDir), past, past);
    const l4 = acquireLease(leaseDir, { index: 0, fingerprint: 'fp0', owner: 'agent-a', ttlMs: 60000 });
    check('stale lease lock recovered', !!l4.lease_id);
    fs.writeFileSync(leaseLockPath(leaseDir), 'busy\n');
    let lockErr = null;
    try { acquireLease(leaseDir, { index: 0, fingerprint: 'fp0', owner: 'agent-b', ttlMs: 60000 }); } catch (e) { lockErr = e; }
    check('live lease lock times out closed', lockErr && lockErr.code === 'lease_lock_timeout');
    try { fs.unlinkSync(leaseLockPath(leaseDir)); } catch {}
    releaseLease(leaseDir, l4.lease_id);

    // 8. Real setup-check values.
    const realCheck = checkSetup({
      extDir: DEFAULT_EXT_DIR,
      mcpCli: DEFAULT_MCP_CLI,
      stateDir: path.join(tempRoot, 'real-state'),
      guardScript: GUARD_PS1,
      tokenInfo: { token: null, source: null },
      requireTokenFlag: false,
    });
    check('real setup-check ok', realCheck.ok === true, JSON.stringify(realCheck.errors));
    check('extension version is 0.7.0', realCheck.checks.extension_version === EXPECTED_EXTENSION_VERSION);
    check('extension id derived from manifest key matches', realCheck.checks.extension_id === EXPECTED_EXTENSION_ID);
    check('mcp version is 0.0.88', realCheck.checks.mcp_version === EXPECTED_MCP_VERSION);
    check('edge-guard.ps1 is ASCII', realCheck.checks.guard_script_ascii === true);
    check('setup-check reports token warning only', realCheck.warnings.some(w => w.code === 'token_not_configured') && realCheck.errors.length === 0);
    const badCheck = checkSetup({ extDir: path.join(tempRoot, 'missing-ext'), mcpCli: DEFAULT_MCP_CLI, stateDir: path.join(tempRoot, 's2'), guardScript: GUARD_PS1 });
    check('missing extension fails setup-check', badCheck.ok === false && badCheck.errors.some(e => e.code === 'extension_manifest_missing'));
    let tokenErr = null;
    try { requireToken({}, { env: {}, skipDefaultTokenFile: true, tokenFile: null }); } catch (e) { tokenErr = e; }
    check('missing token throws token_missing', tokenErr && tokenErr.code === 'token_missing');
    check('mapMcpError maps unowned tab', mapMcpError(new Error('Tab 9 not found')).code === 'tab_not_owned_or_missing');

    // 9. Real guard script smoke (read-only; 20 samples).
    const realSnap = spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', GUARD_PS1, '-Action', 'snap'], { encoding: 'utf8', timeout: 15000 });
    let snapObj = null;
    try { snapObj = JSON.parse(realSnap.stdout.trim()); } catch {}
    check('real edge-guard snap returns valid JSON', realSnap.status === 0 && snapObj && snapObj.ok === true && typeof snapObj.foreground_hwnd === 'number');
    const realWatch = spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', GUARD_PS1, '-Action', 'watch', '-IntervalMs', '5', '-Count', '20'], { encoding: 'utf8', timeout: 20000 });
    const watchLines = String(realWatch.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    let watchValid = watchLines.length === 20;
    for (const l of watchLines) { try { if (!JSON.parse(l).ok) watchValid = false; } catch { watchValid = false; } }
    check('real edge-guard watch produces 20 valid samples', realWatch.status === 0 && watchValid, `lines=${watchLines.length}`);

    // 10. Fake guard scripts for GuardWatcher behavior.
    const okGuard = path.join(tempRoot, 'guard-ok.ps1');
    const changeGuard = path.join(tempRoot, 'guard-change.ps1');
    const userInputGuard = path.join(tempRoot, 'guard-user-input.ps1');
    const guardChangeMarker = path.join(tempRoot, 'guard-change.marker');
    const guardChangeMarkerPs = guardChangeMarker.replace(/'/g, "''");
    fs.writeFileSync(okGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
$i=0
while($true){
  $i++
  [Console]::Out.WriteLine('{"ok":true,"foreground_hwnd":111,"cursor_x":10,"cursor_y":20,"last_input_tick":100,"edge_windows":[{"hwnd":222,"title":"Tab A"}]}')
  [Console]::Out.Flush()
  if($Count -gt 0 -and $i -ge $Count){ exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}
`);
    fs.writeFileSync(changeGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
$i=0
while($true){
  $i++
  $fg = 111; $tick = 100
  if(Test-Path -LiteralPath '${guardChangeMarkerPs}'){ $fg = 222 }
  [Console]::Out.WriteLine(('{"ok":true,"foreground_hwnd":' + $fg + ',"cursor_x":10,"cursor_y":20,"last_input_tick":' + $tick + ',"edge_windows":[{"hwnd":222,"title":"Tab A"}]}'))
  [Console]::Out.Flush()
  if($Count -gt 0 -and $Count -le $i){ exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}
`);
    fs.writeFileSync(userInputGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
$i=0
while($true){
  $i++
  $tick = 100 + $i
  $cx = 10 + ($i % 2)
  [Console]::Out.WriteLine(('{"ok":true,"foreground_hwnd":111,"cursor_x":' + $cx + ',"cursor_y":20,"last_input_tick":' + $tick + ',"edge_windows":[{"hwnd":222,"title":"Tab A"}]}'))
  [Console]::Out.Flush()
  if($Count -gt 0 -and $i -ge $Count){ exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}
`);
    const captionChangeMarker = path.join(tempRoot, 'caption-change.marker');
    const captionChangeMarkerPs = captionChangeMarker.replace(/'/g, "''");
    const captionChangeGuard = path.join(tempRoot, 'guard-caption-change.ps1');
    fs.writeFileSync(captionChangeGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
$i=0
while($true){
  $i++
  $title = 'Tab A'
  if(Test-Path -LiteralPath '${captionChangeMarkerPs}'){ $title = 'Tab B' }
  [Console]::Out.WriteLine(('{"ok":true,"foreground_hwnd":222,"cursor_x":10,"cursor_y":20,"last_input_tick":100,"edge_windows":[{"hwnd":222,"title":"' + $title + '"}]}'))
  [Console]::Out.Flush()
  if($Count -gt 0 -and $i -ge $Count){ exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}
`);
    const backgroundCaptionGuard = path.join(tempRoot, 'guard-background-caption-change.ps1');
    fs.writeFileSync(backgroundCaptionGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
$i=0
while($true){
  $i++
  $title = 'Tab A'
  if(Test-Path -LiteralPath '${captionChangeMarkerPs}'){ $title = 'Tab B' }
  [Console]::Out.WriteLine(('{"ok":true,"foreground_hwnd":111,"cursor_x":10,"cursor_y":20,"last_input_tick":100,"edge_windows":[{"hwnd":222,"title":"' + $title + '"}]}'))
  [Console]::Out.Flush()
  if($Count -gt 0 -and $i -ge $Count){ exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}
`);
    const gchunk = new GuardWatcher({ scriptPath: okGuard, psExe: PS_EXE, intervalMs: 10 });
    const chunkSnap = tick => JSON.stringify({ ok: true, foreground_hwnd: 111, cursor_x: 10, cursor_y: 20, last_input_tick: tick, edge_windows: [{ hwnd: 222, title: 'Tab A' }] });
    gchunk._onData([chunkSnap(100), chunkSnap(101), chunkSnap(102)].join('\n') + '\n');
    check('guard watcher counts all complete lines in one pre-mark startup chunk',
      gchunk.startupBaseline && gchunk.startupBaseline.last_input_tick === 100 &&
      gchunk.totalSamples === 3 && gchunk.samplesIgnoredBeforeMark === 3 && gchunk._buf === '',
      `total=${gchunk.totalSamples} ignored=${gchunk.samplesIgnoredBeforeMark}`);
    gchunk._onData([chunkSnap(103), chunkSnap(104)].join('\n') + '\n');
    check('guard watcher continues processing remaining pre-mark chunk lines after startup baseline',
      gchunk.totalSamples === 5 && gchunk.samplesIgnoredBeforeMark === 5 && gchunk.lastSample.last_input_tick === 104 && gchunk._buf === '',
      `total=${gchunk.totalSamples} ignored=${gchunk.samplesIgnoredBeforeMark}`);

    const gw = new GuardWatcher({ scriptPath: okGuard, psExe: PS_EXE, intervalMs: 10 });
    gw.start();
    const gbase = await gw.waitBaseline(5000);
    check('guard watcher startup baseline sample valid', gbase.foreground_hwnd === 111 && gbase.cursor_x === 10);
    const gwPreMarkReady = await waitUntil(() => gw.samplesIgnoredBeforeMark >= 3, 5000);
    const gwPreMarkIgnored = gw.samplesIgnoredBeforeMark;
    check('guard watcher accumulates pre-mark dropped samples', gwPreMarkReady && gwPreMarkIgnored >= 3, `ignored=${gwPreMarkIgnored}`);
    await gw.markActionStart(3000);
    check('guard action baseline is fresh post-mark sample and not counted as a poll',
      typeof gw.baselineSeq === 'number' && gw.samplesAfterMark === 0 && gw.acceptedUserChanges === 0 && gw.lastAcceptedReasons.length === 0);
    check('markActionStart preserves pre-mark discarded sample count in normal stats',
      gw.getGuardStats().samples_discarded_before_mark === gwPreMarkIgnored,
      `stats=${gw.getGuardStats().samples_discarded_before_mark} expected=${gwPreMarkIgnored}`);
    const gwActionSamples = await waitUntil(() => gw.samplesAfterMark >= 5, 5000);
    const gwActionSamplesAtMark = gw.samplesAfterMark;
    check('guard watcher counts action-period samples before completion',
      gwActionSamples && gwActionSamplesAtMark >= 5, `action_samples=${gwActionSamplesAtMark}`);
    gw.markActionComplete();
    check('markActionComplete starts a separate zero tail counter',
      gw.actionComplete === true && gw.samplesAfterAction === 0 && gw.samplesAfterMark === gwActionSamplesAtMark);
    const tailPolls = await gw.waitTailPolls(20, 5000);
    check('guard watcher reaches >=20 separate tail polls after action completion (action samples do not offset)',
      tailPolls >= 20 && gw.samplesAfterAction >= 20 &&
      gw.samplesAfterMark - gw.samplesAfterAction === gwActionSamplesAtMark,
      `tail=${tailPolls} action=${gw.samplesAfterMark - gw.samplesAfterAction} expected_action=${gwActionSamplesAtMark}`);
    check('normal guard stats keep pre-mark discarded count after tail polls',
      gw.getGuardStats().samples_discarded_before_mark === gwPreMarkIgnored,
      `stats=${gw.getGuardStats().samples_discarded_before_mark} expected=${gwPreMarkIgnored}`);
    gw.stop();

    const gc = new GuardWatcher({ scriptPath: changeGuard, psExe: PS_EXE, intervalMs: 10 });
    gc.start();
    await gc.waitBaseline(5000);
    const gcPreMarkReady = await waitUntil(() => gc.samplesIgnoredBeforeMark >= 3, 5000);
    const gcPreMarkIgnored = gc.samplesIgnoredBeforeMark;
    check('violation guard test accumulates multiple pre-mark samples', gcPreMarkReady && gcPreMarkIgnored >= 3, `ignored=${gcPreMarkIgnored}`);
    await gc.markActionStart(3000);
    fs.writeFileSync(guardChangeMarker, '1');
    const violation = await Promise.race([gc.violationPromise, sleep(3000).then(() => null)]);
    check('guard watcher detects unexplained Edge foreground change', !!violation && violation.reasons.includes('foreground_window_changed'));
    check('guard watcher records input tick state and real change stats in violation',
      !!violation && violation.input_tick_changed === false &&
      violation.accepted_user_changes === 0 && Array.isArray(violation.last_accepted_reasons) &&
      typeof violation.baseline_seq === 'number' && typeof violation.sample_seq === 'number');
    check('violation guard stats preserve pre-mark discarded sample count',
      !!violation && violation.samples_discarded_before_mark === gcPreMarkIgnored,
      violation ? `stats=${violation.samples_discarded_before_mark} expected=${gcPreMarkIgnored}` : 'no violation');
    gc.stop();

    const exitGuard = path.join(tempRoot, 'guard-exit.ps1');
    fs.writeFileSync(exitGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
[Console]::Out.WriteLine('{"ok":true,"foreground_hwnd":111,"cursor_x":10,"cursor_y":20,"last_input_tick":100,"edge_windows":[{"hwnd":222,"title":"Tab A"}]}')
[Console]::Out.Flush()
exit 0
`);
    const ge = new GuardWatcher({ scriptPath: exitGuard, psExe: PS_EXE, intervalMs: 10 });
    ge.start();
    await ge.waitBaseline(5000);
    let geMarkErr = null;
    try { await ge.markActionStart(3000); } catch (e) { geMarkErr = e; }
    check('guard watcher reports probe exit while waiting for post-mark baseline',
      !!geMarkErr && geMarkErr.code === 'guard_probe_exited', geMarkErr ? geMarkErr.code : 'resolved');
    ge.stop();

    const stallGuard = path.join(tempRoot, 'guard-stall-baseline.ps1');
    fs.writeFileSync(stallGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
[Console]::Out.WriteLine('{"ok":true,"foreground_hwnd":111,"cursor_x":10,"cursor_y":20,"last_input_tick":100,"edge_windows":[{"hwnd":222,"title":"Tab A"}]}')
[Console]::Out.Flush()
Start-Sleep -Seconds 5
`);
    const gs = new GuardWatcher({ scriptPath: stallGuard, psExe: PS_EXE, intervalMs: 10 });
    gs.start();
    await gs.waitBaseline(5000);
    let markTimeoutErr = null;
    try { await gs.markActionStart(150); } catch (e) { markTimeoutErr = e; }
    check('markActionStart times out waiting for post-mark baseline',
      !!markTimeoutErr && markTimeoutErr.code === 'guard_baseline_timeout', markTimeoutErr ? markTimeoutErr.code : 'resolved');
    gs.stop();

    const delayedMarker = path.join(tempRoot, 'delayed-mark.marker');
    const delayedMarkerPs = delayedMarker.replace(/'/g, "''");
    const delayedGuard = path.join(tempRoot, 'guard-delayed-second.ps1');
    fs.writeFileSync(delayedGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
[Console]::Out.WriteLine('{"ok":true,"foreground_hwnd":111,"cursor_x":10,"cursor_y":20,"last_input_tick":100,"edge_windows":[{"hwnd":222,"title":"Tab A"}]}')
[Console]::Out.Flush()
while(-not (Test-Path -LiteralPath '${delayedMarkerPs}')){ Start-Sleep -Milliseconds 10 }
[Console]::Out.WriteLine('{"ok":true,"foreground_hwnd":111,"cursor_x":11,"cursor_y":20,"last_input_tick":101,"edge_windows":[{"hwnd":222,"title":"Tab A"}]}')
[Console]::Out.Flush()
Start-Sleep -Seconds 5
`);
    const gd = new GuardWatcher({ scriptPath: delayedGuard, psExe: PS_EXE, intervalMs: 10 });
    gd.start();
    await gd.waitBaseline(5000);
    let delayedMarkResolved = false;
    const delayedMarkPromise = gd.markActionStart(3000).then(() => { delayedMarkResolved = true; });
    await sleep(80);
    check('markActionStart waits for a new post-mark sample instead of reusing pre-mark baseline', delayedMarkResolved === false);
    fs.writeFileSync(delayedMarker, '1');
    await delayedMarkPromise;
    check('markActionStart uses the post-mark sample as baseline without counting it as a poll',
      gd.actionBaseline && gd.actionBaseline.cursor_x === 11 && gd.baselineSeq === 2 && gd.samplesAfterMark === 0);
    gd.stop();

    const preMarkMarker = path.join(tempRoot, 'premark-user.marker');
    const preMarkMarkerPs = preMarkMarker.replace(/'/g, "''");
    const agentStealMarker = path.join(tempRoot, 'premark-agent.marker');
    const agentStealMarkerPs = agentStealMarker.replace(/'/g, "''");
    const preMarkGuard = path.join(tempRoot, 'guard-premark-user.ps1');
    fs.writeFileSync(preMarkGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
$i=0
while($true){
  $i++
  $fg = 111; $tick = 100; $cx = 10
  if(Test-Path -LiteralPath '${preMarkMarkerPs}'){ $fg = 333; $tick = 200; $cx = 11 }
  if(Test-Path -LiteralPath '${agentStealMarkerPs}'){ $fg = 222; $tick = 200; $cx = 11 }
  [Console]::Out.WriteLine(('{"ok":true,"foreground_hwnd":' + $fg + ',"cursor_x":' + $cx + ',"cursor_y":20,"last_input_tick":' + $tick + ',"edge_windows":[{"hwnd":222,"title":"Tab A"}]}'))
  [Console]::Out.Flush()
  if($Count -gt 0 -and $Count -le $i){ exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}
`);
    const gpre = new GuardWatcher({ scriptPath: preMarkGuard, psExe: PS_EXE, intervalMs: 10 });
    gpre.start();
    await gpre.waitBaseline(5000);
    fs.writeFileSync(preMarkMarker, '1');
    let preSeen = false;
    for (let i = 0; i < 100; i++) {
      if (gpre.lastSample && gpre.lastSample.last_input_tick === 200 && gpre.lastSample.foreground_hwnd === 333) { preSeen = true; break; }
      await sleep(20);
    }
    check('pre-mark user input is observed but not treated as a violation', preSeen && gpre.getViolation() === null);
    await gpre.markActionStart(3000);
    check('markActionStart resets stats and uses post-mark state after pre-mark user input',
      gpre.acceptedUserChanges === 0 && gpre.lastAcceptedReasons.length === 0 && gpre.samplesAfterMark === 0 &&
      gpre.actionBaseline && gpre.actionBaseline.last_input_tick === 200 && gpre.actionBaseline.foreground_hwnd === 333);
    fs.writeFileSync(agentStealMarker, '1');
    const preViolation = await Promise.race([gpre.violationPromise, sleep(3000).then(() => null)]);
    check('agent foreground steal after mark with no new input is still blocked',
      !!preViolation && preViolation.reasons.includes('foreground_window_changed') && preViolation.input_tick_changed === false);
    gpre.stop();

    const comboMarker = path.join(tempRoot, 'combo-user.marker');
    const comboMarkerPs = comboMarker.replace(/'/g, "''");
    const comboUserGuard = path.join(tempRoot, 'guard-combo-user.ps1');
    fs.writeFileSync(comboUserGuard, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
$i=0
while($true){
  $i++
  $fg = 111; $tick = 100; $cx = 10; $ew = '[{"hwnd":222,"title":"Tab A"},{"hwnd":333,"title":"Tab B"}]'
  if(Test-Path -LiteralPath '${comboMarkerPs}'){ $fg = 222; $tick = 101; $cx = 11; $ew = '[{"hwnd":222,"title":"Tab A2"},{"hwnd":333,"title":"Tab B"}]' }
  [Console]::Out.WriteLine(('{"ok":true,"foreground_hwnd":' + $fg + ',"cursor_x":' + $cx + ',"cursor_y":20,"last_input_tick":' + $tick + ',"edge_windows":' + $ew + '}'))
  [Console]::Out.Flush()
  if($Count -gt 0 -and $Count -le $i){ exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}
`);
    const gcombo = new GuardWatcher({ scriptPath: comboUserGuard, psExe: PS_EXE, intervalMs: 10 });
    gcombo.start();
    await gcombo.waitBaseline(5000);
    await gcombo.markActionStart(3000);
    fs.writeFileSync(comboMarker, '1');
    let comboAcceptedSeen = false;
    for (let i = 0; i < 100; i++) {
      if (gcombo.violation || gcombo.acceptedUserChanges >= 1) { comboAcceptedSeen = true; break; }
      await sleep(20);
    }
    check('combined foreground+caption sample counts as one accepted event with reason list',
      comboAcceptedSeen && gcombo.violation === null && gcombo.acceptedUserChanges === 1 &&
      gcombo.lastAcceptedReasons.includes('cursor_position_changed') &&
      gcombo.lastAcceptedReasons.includes('foreground_window_changed') &&
      gcombo.lastAcceptedReasons.includes('active_tab_caption_changed') &&
      gcombo.acceptedReasonTotals.cursor_position_changed === 1 &&
      gcombo.acceptedReasonTotals.foreground_window_changed === 1 &&
      gcombo.acceptedReasonTotals.active_tab_caption_changed === 1);
    gcombo.stop();

    // 11. Fake MCP server: argv/env contract, list redaction, select+action flow, guard abort.
    const fakeMcp = path.join(tempRoot, 'fake-mcp.mjs');
    const selectLogPath = path.join(tempRoot, 'fake-select.log');
    const newLogPath = path.join(tempRoot, 'fake-new.log');
    const implicitLogPath = path.join(tempRoot, 'fake-implicit-new.log');
    const invokeLogPath = path.join(tempRoot, 'fake-invoke.log');
    fs.writeFileSync(path.join(tempRoot, 'package.json'), JSON.stringify({ name: '@playwright/mcp', version: EXPECTED_MCP_VERSION }) + '\n');
    fs.writeFileSync(fakeMcp, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(invokeLogPath)}, 'start\\n');
const selectLog = ${JSON.stringify(selectLogPath)};
const newLog = ${JSON.stringify(newLogPath)};
const implicitLog = ${JSON.stringify(implicitLogPath)};
const argv = process.argv.slice(2);
const need = ['--extension','--browser','msedge','--background','--session-name','win-pilot-edge','--resume-session','--redact-url-params'];
let argsOk = true;
for (const n of need) if (!argv.includes(n)) argsOk = false;
if (process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN !== 'SELFTEST_SECRET_TOKEN_VALUE_123456') argsOk = false;
const empty = process.env.FAKE_MCP_EMPTY_SESSION === '1';
const single = process.env.FAKE_MCP_SINGLE_TAB === '1';
const tabs = empty
  ? []
  : single
    ? [{ title: 'Example Doc', url: 'https://example.test/doc?token=TOP_SECRET_QUERY', current: true }]
    : [
        { title: 'Example Doc', url: 'https://example.test/doc?token=TOP_SECRET_QUERY', current: true },
        { title: 'Second', url: 'https://example.test/second', current: false },
      ];
let buf = '';
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function toolErr(id, text) { reply(id, { isError: true, content: [{ type: 'text', text }] }); }
function tabText() {
  return tabs.map((t, i) => '- ' + i + ':' + (t.current ? ' (current)' : '') + ' [' + t.title + '](' + t.url + ')').join('\\n') || 'No open tabs.';
}
function handle(msg) {
  if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: '2025-06-18', serverInfo: { name: 'fake', version: '0' } });
  if (msg.method === 'tools/call') {
    if (!argsOk) return toolErr(msg.id, 'BAD_ARGS');
    const { name, arguments: a } = msg.params || {};
    if (name === 'browser_tabs') {
      if (a.action === 'list') {
        if (tabs.length === 0) {
          fs.appendFileSync(implicitLog, 'list-ensure-tab\\n');
          tabs.push({ title: '', url: 'about:blank', current: true });
        }
        return reply(msg.id, { content: [{ type: 'text', text: tabText() }] });
      }
      if (a.action === 'select') {
        fs.appendFileSync(selectLog, 'select\\n');
        if (!Number.isInteger(a.index) || !tabs[a.index]) return toolErr(msg.id, 'Tab ' + a.index + ' not found');
        tabs.forEach((t, i) => { t.current = i === a.index; });
        return reply(msg.id, { content: [{ type: 'text', text: tabText() }] });
      }
      if (a.action === 'new') {
        fs.appendFileSync(newLog, 'new\\n');
        tabs.push({ title: '', url: 'about:blank', current: true });
        tabs.forEach((t, i) => { if (i !== tabs.length - 1) t.current = false; });
        return reply(msg.id, { content: [{ type: 'text', text: tabText() }] });
      }
      if (a.action === 'close') {
        if (!Number.isInteger(a.index) || !tabs[a.index]) return toolErr(msg.id, 'Tab ' + a.index + ' not found');
        tabs.splice(a.index, 1);
        if (tabs.length && !tabs.some(t => t.current)) tabs[0].current = true;
        const closeMarker = process.env.FAKE_MCP_CLOSE_MARKER;
        if (closeMarker) setTimeout(() => { try { fs.writeFileSync(closeMarker, '1'); } catch {} }, 50);
        return reply(msg.id, { content: [{ type: 'text', text: tabText() }] });
      }
    }
    if (name === 'browser_navigate') {
      const cur = tabs.find(t => t.current);
      if (cur) { cur.url = a.url; cur.title = 'Navigated'; }
      return reply(msg.id, { content: [{ type: 'text', text: 'Navigated to ' + a.url }] });
    }
    if (name === 'browser_snapshot') return reply(msg.id, { content: [{ type: 'text', text: 'snapshot token=' + process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN }] });
    if (name === 'browser_evaluate') return reply(msg.id, { content: [{ type: 'text', text: 'eval:' + String(a.function || '').length }] });
    if (name === 'browser_click') return reply(msg.id, { content: [{ type: 'text', text: 'clicked:' + a.target }] });
    if (name === 'browser_type') return reply(msg.id, { content: [{ type: 'text', text: 'typed:' + String(a.text || '').length }] });
    return toolErr(msg.id, 'unknown tool ' + name);
  }
  return reply(msg.id, {});
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => {
  buf += c;
  while (true) {
    const i = buf.indexOf('\\n');
    if (i < 0) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'tools/call' && process.env.FAKE_MCP_GUARD_MARKER) {
      try { fs.writeFileSync(process.env.FAKE_MCP_GUARD_MARKER, '1'); } catch {}
    }
    if (msg.method === 'tools/call' && process.env.FAKE_MCP_DELAY_MS) {
      const delay = Number(process.env.FAKE_MCP_DELAY_MS) || 0;
      if (delay > 0) { setTimeout(() => handle(msg), delay); continue; }
    }
    handle(msg);
  }
});
`);
    const fakeConfigBase = {
      extDir: DEFAULT_EXT_DIR,
      mcpCli: fakeMcp,
      stateDir: path.join(tempRoot, 'fake-state'),
      tokenFile: null,
      guardScript: okGuard,
      psExe: PS_EXE,
      cwd: path.join(tempRoot, 'mcp-cwd'),
      pollCount: 20,
      pollIntervalMs: 10,
      timeoutMs: 5000,
    };
    const tokenInfo = { token: secret, source: 'env' };
    const fakeCheck = checkSetup({ ...fakeConfigBase, tokenInfo });
    check('fake MCP setup-check passes', fakeCheck.ok === true, JSON.stringify(fakeCheck.errors));

    const listRes = await doList({}, { ...fakeConfigBase, env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret }, skipDefaultTokenFile: true });
    const listJson = JSON.stringify(listRes);
    check('fake list returns 2 tabs', listRes.ok && listRes.count === 2);
    check('list redacts URL query', listRes.tabs[0].url === 'https://example.test/doc?<redacted>');
    check('list output contains no secret query/token', !listJson.includes('TOP_SECRET_QUERY') && !listJson.includes(secret));
    check('list guard records >=20 polls and truthful summary',
      listRes.guard.polls >= 20 && listRes.guard.tail_polls >= 20 &&
      listRes.guard.accepted_user_changes === 0 &&
      listRes.guard.samples_discarded_before_mark > 0 &&
      Array.isArray(listRes.guard.ignored_background_caption_hwnds) &&
      listRes.guard.ignored_background_caption_hwnds.length === 0 &&
      Array.isArray(listRes.guard.last_accepted_reasons) && listRes.guard.violation === null &&
      !('foreground_unchanged' in listRes.guard) && !('cursor_unchanged' in listRes.guard) &&
      !('active_tab_unchanged' in listRes.guard) && !('user_input_suspected' in listRes.guard));
    const userActivityList = await doList({}, {
      ...fakeConfigBase,
      stateDir: path.join(tempRoot, 'user-activity-state'),
      guardScript: userInputGuard,
      env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret },
      skipDefaultTokenFile: true,
    });
    check('user cursor/input activity during operation passes guard', userActivityList.ok && userActivityList.count === 2);
    check('guard summary truthfully records accepted user changes and reasons',
      userActivityList.guard.accepted_user_changes > 0 &&
      userActivityList.guard.last_accepted_reasons.includes('cursor_position_changed') &&
      userActivityList.guard.accepted_reason_totals.cursor_position_changed >= 1 &&
      userActivityList.guard.violation === null);

    const rawForFp = parseTabs('- 0: (current) [Example Doc](https://example.test/doc?token=TOP_SECRET_QUERY)\n- 1: [Second](https://example.test/second)');
    const fakeLeaseDir = fakeConfigBase.stateDir;
    const fakeDeps = { ...fakeConfigBase, env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret }, skipDefaultTokenFile: true };

    const nonCurrentLease = acquireLease(fakeLeaseDir, { index: 1, fingerprint: rawForFp[1].fingerprint, owner: 'selftest', ttlMs: 60000 });
    let nonCurrentErr = null;
    try { await doAction('snapshot', { lease: nonCurrentLease.lease_id }, fakeDeps); } catch (e) { nonCurrentErr = e; }
    check('non-current leased tab refuses with tab_not_current', nonCurrentErr && nonCurrentErr.code === 'tab_not_current');
    check('tab_not_current carries pre-current/diagnostics and never selects',
      nonCurrentErr && nonCurrentErr.extra && nonCurrentErr.extra.auto_select_used === false &&
      nonCurrentErr.extra.current_index === 0 && nonCurrentErr.extra.action_diag &&
      nonCurrentErr.extra.action_diag.pre_current_index === 0 && nonCurrentErr.extra.action_diag.pre_tab_current === false &&
      nonCurrentErr.extra.action_diag.select_branch === 'removed' && nonCurrentErr.extra.action_diag.select_calls === 0 &&
      nonCurrentErr.extra.action_diag.new_calls === 0);
    check('no browser_tabs select after tab_not_current refusal', !fs.existsSync(selectLogPath));
    releaseLease(fakeLeaseDir, nonCurrentLease.lease_id);

    const fl = acquireLease(fakeLeaseDir, { index: 0, fingerprint: rawForFp[0].fingerprint, owner: 'selftest', ttlMs: 60000 });
    const snapAction = await doAction('snapshot', { lease: fl.lease_id, depth: '2' }, fakeDeps);
    check('action snapshot succeeds', snapAction.ok && snapAction.tool === 'browser_snapshot');
    check('action output redacts token', !JSON.stringify(snapAction).includes(secret) && snapAction.result_text.includes('[redacted-token]'));
    check('action snapshot polls/guard', snapAction.guard.polls >= 20);

    const clickRes = await doAction('click', { lease: fl.lease_id, target: '@e3', element: 'Submit' }, fakeDeps);
    check('action click succeeds through MCP', clickRes.ok && clickRes.tool === 'browser_click' && clickRes.result_text.includes('clicked:@e3'));
    const typeRes = await doAction('type', { lease: fl.lease_id, target: '#q', text: 'hello', submit: true }, fakeDeps);
    check('action type succeeds through MCP', typeRes.ok && typeRes.tool === 'browser_type' && typeRes.result_text.includes('typed:5'));

    const navAction = await doAction('navigate', { lease: fl.lease_id, url: 'https://example.test/new?token=NEW_SECRET' }, fakeDeps);
    check('action navigate succeeds', navAction.ok && navAction.tool === 'browser_navigate');
    check('idle zero-input navigate with static guard passes with no accepted changes',
      navAction.guard.accepted_user_changes === 0 && navAction.guard.violation === null);
    check('navigate result redacts token', !JSON.stringify(navAction).includes('NEW_SECRET'));
    const afterNavLease = readLease(fakeLeaseDir);
    check('lease fingerprint updated after navigate', afterNavLease && afterNavLease.fingerprint !== fl.fingerprint);
    check('no browser_tabs select/new used by actions', !fs.existsSync(selectLogPath) && !fs.existsSync(newLogPath));

    // Foreground Edge caption change without input tick: rejected for non-title-changing
    // commands, accepted as expected_page_title_change for navigate (idle zero-input path).
    const oldCaptionGuardMarker = process.env.FAKE_MCP_GUARD_MARKER;
    const captionListDir = path.join(tempRoot, 'caption-list-state');
    markSessionEmpty(captionListDir, false, [rawForFp[0].fingerprint]);
    let captionListErr = null;
    try {
      try { fs.unlinkSync(captionChangeMarker); } catch {}
      process.env.FAKE_MCP_GUARD_MARKER = captionChangeMarker;
      await doList({}, {
        ...fakeConfigBase,
        stateDir: captionListDir,
        guardScript: captionChangeGuard,
        guardScriptWait: true,
        env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret },
        skipDefaultTokenFile: true,
        pollIntervalMs: 10,
      });
    } catch (e) { captionListErr = e; } finally {
      if (oldCaptionGuardMarker === undefined) delete process.env.FAKE_MCP_GUARD_MARKER; else process.env.FAKE_MCP_GUARD_MARKER = oldCaptionGuardMarker;
      try { fs.unlinkSync(captionChangeMarker); } catch {}
    }
    check('idle zero-input list rejects foreground Edge caption change without input tick',
      captionListErr && captionListErr.code === 'guard_changed' && captionListErr.extra && captionListErr.extra.guard &&
      captionListErr.extra.guard.reasons.includes('active_tab_caption_changed'));

    const captionNavDir = path.join(tempRoot, 'caption-nav-state');
    markSessionEmpty(captionNavDir, false, [rawForFp[0].fingerprint]);
    const captionLease = acquireLease(captionNavDir, { index: 0, fingerprint: rawForFp[0].fingerprint, owner: 'selftest', ttlMs: 60000 });
    let captionNavRes = null;
    try {
      try { fs.unlinkSync(captionChangeMarker); } catch {}
      process.env.FAKE_MCP_GUARD_MARKER = captionChangeMarker;
      captionNavRes = await doAction('navigate', { lease: captionLease.lease_id, url: 'https://example.test/caption-ok' }, {
        ...fakeConfigBase,
        stateDir: captionNavDir,
        guardScript: captionChangeGuard,
        guardScriptWait: true,
        env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret },
        skipDefaultTokenFile: true,
        pollIntervalMs: 10,
      });
    } finally {
      if (oldCaptionGuardMarker === undefined) delete process.env.FAKE_MCP_GUARD_MARKER; else process.env.FAKE_MCP_GUARD_MARKER = oldCaptionGuardMarker;
      try { fs.unlinkSync(captionChangeMarker); } catch {}
    }
    check('idle zero-input navigate accepts expected foreground caption change',
      captionNavRes && captionNavRes.ok && captionNavRes.guard.violation === null &&
      captionNavRes.guard.accepted_user_changes >= 1 &&
      captionNavRes.guard.last_accepted_reasons.includes('expected_page_title_change') &&
      captionNavRes.guard.accepted_reason_totals.expected_page_title_change >= 1);
    releaseLease(captionNavDir, captionLease.lease_id);

    // Background Edge caption changes are ignored and exposed in the normal guard result.
    const bgCaptionListDir = path.join(tempRoot, 'background-caption-list-state');
    markSessionEmpty(bgCaptionListDir, false, [rawForFp[0].fingerprint]);
    let bgCaptionListRes = null;
    try {
      try { fs.unlinkSync(captionChangeMarker); } catch {}
      process.env.FAKE_MCP_GUARD_MARKER = captionChangeMarker;
      bgCaptionListRes = await doList({}, {
        ...fakeConfigBase,
        stateDir: bgCaptionListDir,
        guardScript: backgroundCaptionGuard,
        guardScriptWait: true,
        env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret },
        skipDefaultTokenFile: true,
        pollIntervalMs: 10,
      });
    } finally {
      if (oldCaptionGuardMarker === undefined) delete process.env.FAKE_MCP_GUARD_MARKER; else process.env.FAKE_MCP_GUARD_MARKER = oldCaptionGuardMarker;
      try { fs.unlinkSync(captionChangeMarker); } catch {}
    }
    check('background Edge caption change is ignored and exposed in normal guard result',
      bgCaptionListRes && bgCaptionListRes.ok && bgCaptionListRes.guard.violation === null &&
      bgCaptionListRes.guard.accepted_user_changes === 0 &&
      Array.isArray(bgCaptionListRes.guard.ignored_background_caption_hwnds) &&
      bgCaptionListRes.guard.ignored_background_caption_hwnds.includes(222));

    // Slow action exceeding pollCount * interval: action-period samples must not offset
    // the separate post-action tail of pollCount samples.
    const oldSlowDelay = process.env.FAKE_MCP_DELAY_MS;
    const slowTailDir = path.join(tempRoot, 'slow-tail-state');
    markSessionEmpty(slowTailDir, false, [rawForFp[0].fingerprint]);
    let slowTailRes = null;
    try {
      process.env.FAKE_MCP_DELAY_MS = '800';
      slowTailRes = await doList({}, {
        ...fakeConfigBase,
        stateDir: slowTailDir,
        pollCount: 20,
        pollIntervalMs: 10,
        env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret },
        skipDefaultTokenFile: true,
      });
    } finally {
      if (oldSlowDelay === undefined) delete process.env.FAKE_MCP_DELAY_MS; else process.env.FAKE_MCP_DELAY_MS = oldSlowDelay;
    }
    check('slow action beyond pollCount*interval still waits a full separate tail of polls',
      slowTailRes && slowTailRes.ok &&
      slowTailRes.guard.polls - slowTailRes.guard.tail_polls >= 20 &&
      slowTailRes.guard.tail_polls >= 20,
      slowTailRes ? `polls=${slowTailRes.guard.polls} tail=${slowTailRes.guard.tail_polls}` : 'failed');

    // Unowned/missing tab refusal with a forged lease.
    releaseLease(fakeLeaseDir, afterNavLease.lease_id);
    const forged = acquireLease(fakeLeaseDir, { index: 9, fingerprint: 'deadbeef0000', owner: 'selftest', ttlMs: 60000 });
    let unownedErr = null;
    try { await doAction('snapshot', { lease: forged.lease_id }, fakeDeps); }
    catch (e) { unownedErr = e; }
    check('unowned tab operation refused', unownedErr && unownedErr.code === 'tab_not_owned_or_missing');
    releaseLease(fakeLeaseDir, forged.lease_id);

    // Close via MCP only + confirm + auto release.
    let noConfirm = null;
    try { await doAction('close', { lease: 'x' }, fakeDeps); }
    catch (e) { noConfirm = e; }
    check('close requires confirm', noConfirm && noConfirm.code === 'confirm_required');
    const fpForClose = parseTabs('- 0: [Example Doc](https://example.test/doc?token=TOP_SECRET_QUERY)\n- 1: [Second](https://example.test/second)')[1].fingerprint;
    const closeLease = acquireLease(fakeLeaseDir, { index: 1, fingerprint: fpForClose, owner: 'selftest', ttlMs: 60000 });
    const closeRes = await doAction('close', { lease: closeLease.lease_id, confirm: true }, fakeDeps);
    check('close via MCP succeeds and releases lease', closeRes.ok && closeRes.released === true && !fs.existsSync(leasePath(fakeLeaseDir)));
    check('closing a non-last tab leaves session non-empty', readSessionState(fakeLeaseDir).empty === false);
    const stateAfterClose = readSessionState(fakeLeaseDir);
    check('closing a non-last tab keeps only remaining tab fingerprints',
      stateAfterClose.fingerprints.length === 1 && stateAfterClose.fingerprints[0] === rawForFp[0].fingerprint);

    // Closing the last controlled tab must block the next plain list (ensureTab would newTab).
    const lastLease = acquireLease(fakeLeaseDir, { index: 0, fingerprint: rawForFp[0].fingerprint, owner: 'selftest', ttlMs: 60000 });
    const oldSingle = process.env.FAKE_MCP_SINGLE_TAB;
    process.env.FAKE_MCP_SINGLE_TAB = '1';
    let lastClose = null;
    try { lastClose = await doAction('close', { lease: lastLease.lease_id, confirm: true }, fakeDeps); } finally {
      if (oldSingle === undefined) delete process.env.FAKE_MCP_SINGLE_TAB; else process.env.FAKE_MCP_SINGLE_TAB = oldSingle;
    }
    check('closing the last controlled tab marks session empty', lastClose && lastClose.ok && lastClose.released === true && readSessionState(fakeLeaseDir).empty === true);
    const invBefore = fs.readFileSync(invokeLogPath, 'utf8').trim().split('\n').filter(Boolean).length;
    let emptyListErr = null;
    try { await doList({}, fakeDeps); } catch (e) { emptyListErr = e; }
    const invAfter = fs.readFileSync(invokeLogPath, 'utf8').trim().split('\n').filter(Boolean).length;
    check('empty-session list fails no_current_tab without spawning MCP', emptyListErr && emptyListErr.code === 'no_current_tab' && emptyListErr.extra && emptyListErr.extra.auto_new_suppressed === true && invAfter === invBefore);

    // Close completed before a late guard_changed: lease/state must still be finalized.
    const closeGuardDir = path.join(tempRoot, 'close-guard-state');
    markSessionEmpty(closeGuardDir, false, [rawForFp[0].fingerprint]);
    const closeGuardLease = acquireLease(closeGuardDir, { index: 0, fingerprint: rawForFp[0].fingerprint, owner: 'selftest', ttlMs: 60000 });
    const closeMarkerPath = path.join(tempRoot, 'close-done.marker');
    const closeGuardScript = path.join(tempRoot, 'guard-late-close.ps1');
    const closeMarkerPs = closeMarkerPath.replace(/'/g, "''");
    fs.writeFileSync(closeGuardScript, `param([string]$Action='snap',[int]$IntervalMs=50,[int]$Count=0)
$i=0
while($true){
  $i++
  $fg = 111; $tick = 100
  if(Test-Path -LiteralPath '${closeMarkerPs}'){ $fg = 222 }
  [Console]::Out.WriteLine(('{"ok":true,"foreground_hwnd":' + $fg + ',"cursor_x":10,"cursor_y":20,"last_input_tick":' + $tick + ',"edge_windows":[{"hwnd":222,"title":"Tab A"}]}'))
  [Console]::Out.Flush()
  if($Count -gt 0 -and $i -ge $Count){ exit 0 }
  Start-Sleep -Milliseconds $IntervalMs
}
`);
    const oldSingle2 = process.env.FAKE_MCP_SINGLE_TAB;
    const oldCloseMarker = process.env.FAKE_MCP_CLOSE_MARKER;
    process.env.FAKE_MCP_SINGLE_TAB = '1';
    process.env.FAKE_MCP_CLOSE_MARKER = closeMarkerPath;
    let closeGuardErr = null;
    try {
      await doAction('close', { lease: closeGuardLease.lease_id, confirm: true }, {
        ...fakeConfigBase,
        stateDir: closeGuardDir,
        guardScript: closeGuardScript,
        guardScriptWait: true,
        env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret },
        skipDefaultTokenFile: true,
        pollIntervalMs: 10,
      });
    } catch (e) { closeGuardErr = e; } finally {
      if (oldSingle2 === undefined) delete process.env.FAKE_MCP_SINGLE_TAB; else process.env.FAKE_MCP_SINGLE_TAB = oldSingle2;
      if (oldCloseMarker === undefined) delete process.env.FAKE_MCP_CLOSE_MARKER; else process.env.FAKE_MCP_CLOSE_MARKER = oldCloseMarker;
    }
    check('close completed before guard_changed still releases lease and marks session empty',
      closeGuardErr && closeGuardErr.code === 'guard_changed' &&
      closeGuardErr.extra && closeGuardErr.extra.close_state_finalized === true &&
      closeGuardErr.extra.lease_released === true &&
      readLease(closeGuardDir) === null && readSessionState(closeGuardDir).empty === true &&
      /tool_call_done/.test((closeGuardErr.extra.action_diag.stages || []).join(' ')));

    // Explicit ensure/open: no active lease allowed, explicit new only on empty session, reuse otherwise.
    const ensureBlockedLease = acquireLease(fakeLeaseDir, { index: 0, fingerprint: 'any', owner: 'selftest', ttlMs: 60000 });
    let ensureLeaseErr = null;
    try { await doEnsure('ensure', {}, fakeDeps); } catch (e) { ensureLeaseErr = e; }
    check('ensure refuses while another lease is active', ensureLeaseErr && ensureLeaseErr.code === 'tab_leased');
    releaseLease(fakeLeaseDir, ensureBlockedLease.lease_id);
    check('no new called before explicit ensure', !fs.existsSync(newLogPath) && !fs.existsSync(implicitLogPath));

    const oldEmpty = process.env.FAKE_MCP_EMPTY_SESSION;
    process.env.FAKE_MCP_EMPTY_SESSION = '1';
    let ensureCreate = null;
    try { ensureCreate = await doEnsure('ensure', {}, fakeDeps); } finally {
      if (oldEmpty === undefined) delete process.env.FAKE_MCP_EMPTY_SESSION; else process.env.FAKE_MCP_EMPTY_SESSION = oldEmpty;
    }
    const newLinesAfterCreate = fs.existsSync(newLogPath) ? fs.readFileSync(newLogPath, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    check('ensure on empty session calls browser_tabs new once and returns created current tab',
      ensureCreate && ensureCreate.ok && ensureCreate.action === 'created' && ensureCreate.new_called === true &&
      ensureCreate.count === 1 && ensureCreate.tabs[0].current === true && ensureCreate.tabs[0].url === 'about:blank' &&
      ensureCreate.action_diag && ensureCreate.action_diag.new_called === true && ensureCreate.action_diag.new_calls === 1 &&
      ensureCreate.action_diag.select_calls === 0 && ensureCreate.action_diag.list_calls === 0 &&
      ensureCreate.guard.polls >= 20 && newLinesAfterCreate === 1);
    check('ensure on empty session avoids implicit ensureTab newTab path', !fs.existsSync(implicitLogPath));
    check('ensure on empty session clears empty marker', readSessionState(fakeLeaseDir).empty === false);

    const ensureReuse = await doEnsure('open', {}, fakeDeps);
    const newLinesAfterReuse = fs.existsSync(newLogPath) ? fs.readFileSync(newLogPath, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    check('open alias reuses existing controlled tabs without creating another',
      ensureReuse && ensureReuse.ok && ensureReuse.command === 'open' && ensureReuse.action === 'reused' &&
      ensureReuse.new_called === false && ensureReuse.count === 2 && newLinesAfterReuse === 1);
    check('ensure/open never selects and never implicitly newTab', !fs.existsSync(selectLogPath) && !fs.existsSync(implicitLogPath));

    markSessionEmpty(fakeLeaseDir, true);
    let reattachNoConfirmErr = null;
    try { await doList({ reattach: true }, fakeDeps); } catch (e) { reattachNoConfirmErr = e; }
    check('list --reattach requires --confirm-reattach', reattachNoConfirmErr && reattachNoConfirmErr.code === 'confirm_reattach_required');
    const reattachRes = await doList({ reattach: true, 'confirm-reattach': true }, fakeDeps);
    check('explicit list --reattach --confirm-reattach reconnects and clears empty marker', reattachRes.ok && reattachRes.count === 2 && readSessionState(fakeLeaseDir).empty === false);
    let reattachNotNeededErr = null;
    try { await doList({ reattach: true, 'confirm-reattach': true }, fakeDeps); } catch (e) { reattachNotNeededErr = e; }
    check('list --reattach refused when session is not empty', reattachNotNeededErr && reattachNotNeededErr.code === 'reattach_not_needed');

    // Manual close of controlled tabs: plain list detects implicit ensureTab newTab and marks empty.
    markSessionEmpty(fakeLeaseDir, false, ['stale-fingerprint-0001']);
    process.env.FAKE_MCP_EMPTY_SESSION = '1';
    let implicitDetectErr = null;
    try { await doList({}, fakeDeps); } catch (e) { implicitDetectErr = e; } finally {
      if (oldEmpty === undefined) delete process.env.FAKE_MCP_EMPTY_SESSION; else process.env.FAKE_MCP_EMPTY_SESSION = oldEmpty;
    }
    check('plain list detects implicit ensureTab about:blank as unexpected_new_tab',
      implicitDetectErr && implicitDetectErr.code === 'unexpected_new_tab' && readSessionState(fakeLeaseDir).empty === true);

    // Reattach with only about:blank (no manually selected tab) is refused and keeps empty=true.
    markSessionEmpty(fakeLeaseDir, true);
    process.env.FAKE_MCP_EMPTY_SESSION = '1';
    let reattachBlankErr = null;
    try { await doList({ reattach: true, 'confirm-reattach': true }, fakeDeps); } catch (e) { reattachBlankErr = e; } finally {
      if (oldEmpty === undefined) delete process.env.FAKE_MCP_EMPTY_SESSION; else process.env.FAKE_MCP_EMPTY_SESSION = oldEmpty;
    }
    check('reattach refuses implicit about:blank and keeps session empty',
      reattachBlankErr && reattachBlankErr.code === 'unexpected_new_tab' && readSessionState(fakeLeaseDir).empty === true);

    const newLinesAfterAll = fs.existsSync(newLogPath) ? fs.readFileSync(newLogPath, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    check('no browser_tabs select used; new only once via explicit ensure', !fs.existsSync(selectLogPath) && newLinesAfterAll === 1);
    const implicitLines = fs.existsSync(implicitLogPath) ? fs.readFileSync(implicitLogPath, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    check('implicit newTab only in the two manual-close/reattach simulations', implicitLines === 2);

    // Empty-session error message must not point at the unconfirmed legacy reattach command.
    const emptyErrObj = emptySessionError();
    check('empty-session error points to ensure and confirmed reattach',
      emptyErrObj.code === 'no_current_tab' && emptyErrObj.message.includes('ensure') &&
      emptyErrObj.message.includes('list --reattach --confirm-reattach') &&
      !/list --reattach(?! --confirm-reattach)/.test(emptyErrObj.message));

    // Legacy state without fingerprints: conservative detection.
    const blankTab = [{ current: true, url: 'about:blank', fingerprint: 'blank-fp' }];
    check('detectUnexpectedNewTab treats legacy state without fingerprints as unexpected',
      detectUnexpectedNewTab({ empty: false, fingerprints: [] }, blankTab) === true);
    check('detectUnexpectedNewTab keeps known about:blank fingerprint as known boundary',
      detectUnexpectedNewTab({ empty: false, fingerprints: ['blank-fp'] }, blankTab) === false);
    check('detectUnexpectedNewTab flags mismatched about:blank fingerprint',
      detectUnexpectedNewTab({ empty: false, fingerprints: ['other-fp'] }, blankTab) === true);

    const oldFmtDir = path.join(tempRoot, 'old-state');
    fs.mkdirSync(oldFmtDir, { recursive: true });
    fs.writeFileSync(path.join(oldFmtDir, 'session-state.json'), JSON.stringify({ empty: false }) + '\n');
    process.env.FAKE_MCP_EMPTY_SESSION = '1';
    let oldFmtErr = null;
    try { await doList({}, { ...fakeDeps, stateDir: oldFmtDir }); } catch (e) { oldFmtErr = e; } finally {
      if (oldEmpty === undefined) delete process.env.FAKE_MCP_EMPTY_SESSION; else process.env.FAKE_MCP_EMPTY_SESSION = oldEmpty;
    }
    check('legacy state without fingerprints flags implicit about:blank as unexpected_new_tab',
      oldFmtErr && oldFmtErr.code === 'unexpected_new_tab' && readSessionState(oldFmtDir).empty === true);

    // doAction detecting manual close: releases lease, marks empty, then ensure succeeds.
    const actionUnexpectedDir = path.join(tempRoot, 'action-unexpected-state');
    markSessionEmpty(actionUnexpectedDir, false, ['stale-fp-action']);
    const staleLease = acquireLease(actionUnexpectedDir, { index: 0, fingerprint: 'stale-fp-action', owner: 'selftest', ttlMs: 60000 });
    process.env.FAKE_MCP_EMPTY_SESSION = '1';
    let actionUnexpectedErr = null;
    try { await doAction('snapshot', { lease: staleLease.lease_id }, { ...fakeDeps, stateDir: actionUnexpectedDir }); } catch (e) { actionUnexpectedErr = e; }
    check('action detecting implicit about:blank releases lease and marks empty',
      actionUnexpectedErr && actionUnexpectedErr.code === 'unexpected_new_tab' &&
      actionUnexpectedErr.extra && actionUnexpectedErr.extra.lease_released === true &&
      readLease(actionUnexpectedDir) === null && readSessionState(actionUnexpectedDir).empty === true);
    let ensureAfterUnexpected = null;
    try { ensureAfterUnexpected = await doEnsure('ensure', {}, { ...fakeDeps, stateDir: actionUnexpectedDir }); } finally {
      if (oldEmpty === undefined) delete process.env.FAKE_MCP_EMPTY_SESSION; else process.env.FAKE_MCP_EMPTY_SESSION = oldEmpty;
    }
    check('ensure succeeds immediately after action unexpected_new_tab released the lease',
      ensureAfterUnexpected && ensureAfterUnexpected.ok && ensureAfterUnexpected.action === 'created' && ensureAfterUnexpected.new_called === true);

    const unexpectedOk = actionUnexpectedNewTabError(true, {});
    const unexpectedFail = actionUnexpectedNewTabError(false, {});
    check('action unexpected_new_tab message reflects lease release failure',
      unexpectedOk.message.includes('Lease released and session marked empty') &&
      !unexpectedOk.message.includes('lease release failed') &&
      unexpectedFail.extra.lease_released === false &&
      unexpectedFail.message.includes('lease release failed') &&
      unexpectedFail.message.includes('release --lease <id>') &&
      !unexpectedFail.message.includes('Lease released'));

    // ensure calling browser_tabs new when guard aborts must still report real counts.
    const ensureAbortDir = path.join(tempRoot, 'ensure-abort-state');
    markSessionEmpty(ensureAbortDir, true);
    const oldDelay2 = process.env.FAKE_MCP_DELAY_MS;
    const oldEmpty2 = process.env.FAKE_MCP_EMPTY_SESSION;
    const oldGuardMarker2 = process.env.FAKE_MCP_GUARD_MARKER;
    try { fs.unlinkSync(guardChangeMarker); } catch {}
    process.env.FAKE_MCP_EMPTY_SESSION = '1';
    process.env.FAKE_MCP_DELAY_MS = '400';
    process.env.FAKE_MCP_GUARD_MARKER = guardChangeMarker;
    let ensureGuardErr = null;
    try {
      await doEnsure('ensure', {}, {
        ...fakeConfigBase,
        stateDir: ensureAbortDir,
        guardScript: changeGuard,
        guardScriptWait: true,
        env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret },
        skipDefaultTokenFile: true,
        pollIntervalMs: 10,
      });
    } catch (e) { ensureGuardErr = e; } finally {
      if (oldDelay2 === undefined) delete process.env.FAKE_MCP_DELAY_MS; else process.env.FAKE_MCP_DELAY_MS = oldDelay2;
      if (oldEmpty2 === undefined) delete process.env.FAKE_MCP_EMPTY_SESSION; else process.env.FAKE_MCP_EMPTY_SESSION = oldEmpty2;
      if (oldGuardMarker2 === undefined) delete process.env.FAKE_MCP_GUARD_MARKER; else process.env.FAKE_MCP_GUARD_MARKER = oldGuardMarker2;
    }
    check('ensure guard abort reports real new_calls and new_called',
      ensureGuardErr && ensureGuardErr.code === 'guard_changed' && ensureGuardErr.extra && ensureGuardErr.extra.action_diag &&
      ensureGuardErr.extra.action_diag.new_calls === 1 && ensureGuardErr.extra.action_diag.new_called === true);

    // Guard abort during fake MCP action.
    const fakeState2 = path.join(tempRoot, 'guard-abort-state');
    const fpForAbort = parseTabs('- 0: (current) [Example Doc](https://example.test/doc?token=TOP_SECRET_QUERY)\n- 1: [Second](https://example.test/second)')[0].fingerprint;
    const abortLease = acquireLease(fakeState2, { index: 0, fingerprint: fpForAbort, owner: 'selftest', ttlMs: 60000 });
    const oldDelay = process.env.FAKE_MCP_DELAY_MS;
    const oldToken = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
    const oldGuardMarker = process.env.FAKE_MCP_GUARD_MARKER;
    try { fs.unlinkSync(guardChangeMarker); } catch {}
    process.env.FAKE_MCP_DELAY_MS = '400';
    process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = secret;
    process.env.FAKE_MCP_GUARD_MARKER = guardChangeMarker;
    let guardErr = null;
    try {
      await doAction('snapshot', { lease: abortLease.lease_id }, {
        ...fakeConfigBase,
        stateDir: fakeState2,
        guardScript: changeGuard,
        guardScriptWait: true,
        env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: secret },
        skipDefaultTokenFile: true,
        pollIntervalMs: 10,
      });
    } catch (e) { guardErr = e; } finally {
      if (oldDelay === undefined) delete process.env.FAKE_MCP_DELAY_MS; else process.env.FAKE_MCP_DELAY_MS = oldDelay;
      if (oldToken === undefined) delete process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN; else process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = oldToken;
      if (oldGuardMarker === undefined) delete process.env.FAKE_MCP_GUARD_MARKER; else process.env.FAKE_MCP_GUARD_MARKER = oldGuardMarker;
    }
    check('guard abort fails with guard_changed', guardErr && guardErr.code === 'guard_changed');
    check('guard abort reports unexplained foreground change with truthful stats',
      guardErr && guardErr.extra && guardErr.extra.guard &&
      guardErr.extra.guard.reasons.includes('foreground_window_changed') &&
      guardErr.extra.guard.input_tick_changed === false &&
      guardErr.extra.guard.accepted_user_changes === 0 &&
      guardErr.extra.guard.samples_discarded_before_mark > 0 &&
      Array.isArray(guardErr.extra.guard.last_accepted_reasons) &&
      typeof guardErr.extra.guard.baseline_seq === 'number');
    check('guard_changed includes action diagnostics (current index, no select)',
      guardErr && guardErr.extra && guardErr.extra.action_diag &&
      guardErr.extra.action_diag.auto_select_used === false &&
      guardErr.extra.action_diag.select_branch === 'removed' &&
      guardErr.extra.action_diag.select_calls === 0 &&
      Array.isArray(guardErr.extra.action_diag.stages) && guardErr.extra.action_diag.stages.length > 0);

    // 12. CLI parser smoke.
    check('parseArgv rejects unknown option', (() => { try { parseArgv(['--nope']); return false; } catch (e) { return e.code === 'unknown_option'; } })());
    check('parseArgv accepts --confirm-reattach', (() => { const o = parseArgv(['list', '--reattach', '--confirm-reattach']); return o.reattach === true && o['confirm-reattach'] === true; })());
  } catch (e) {
    check('selftest harness exception', false, e && e.stack ? e.stack : String(e));
  } finally {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
  const failed = results.filter(r => !r.ok).length;
  return {
    ok: failed === 0,
    command: 'selftest',
    version: VERSION,
    passed: results.filter(r => r.ok).length,
    failed,
    checks: results,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(argv) {
  let opts;
  let tokenForRedaction = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN || null;
  try {
    opts = parseArgv(argv);
    const earlyToken = tokenForRedactionFromOpts(opts);
    if (earlyToken) tokenForRedaction = earlyToken;
    if (opts.help) { process.stdout.write(HELP); return 0; }
    if (opts.version) { emit({ ok: true, version: VERSION }, tokenForRedaction); return 0; }
    if (opts.selftest) {
      const r = await runSelfTest();
      emit(r, null);
      return r.ok ? 0 : 1;
    }
    const command = opts._[0];
    if (!command) throw new CliError('missing_command', 'missing command; run --help', {}, 2);
    if (opts._.length > 1) throw new CliError('unexpected_argument', `unexpected argument: ${opts._[1]}`, {}, 2);

    if (command === 'setup-check') {
      const paths = getPaths(opts);
      let tokenInfo = { token: null, source: null };
      try { tokenInfo = resolveToken(opts); } catch (e) { if (!opts['require-token']) tokenInfo = { token: null, source: null }; else throw e; }
      const res = checkSetup({ ...paths, tokenInfo, requireTokenFlag: !!opts['require-token'] });
      emit(res, tokenInfo.token || tokenForRedaction);
      return res.ok ? 0 : 3;
    }
    if (command === 'ensure' || command === 'open') {
      const res = await doEnsure(command, opts);
      emit(res, tokenForRedactionFromOpts(opts));
      return 0;
    }
    if (command === 'list') {
      const res = await doList(opts);
      emit(res, tokenForRedactionFromOpts(opts));
      return 0;
    }
    if (command === 'claim') {
      const res = await doClaim(opts);
      emit(res, tokenForRedactionFromOpts(opts));
      return 0;
    }
    if (command === 'status') {
      emit(doStatus(opts), null);
      return 0;
    }
    if (command === 'release') {
      emit(doRelease(opts), null);
      return 0;
    }
    if (['snapshot', 'navigate', 'eval', 'click', 'type', 'close'].includes(command)) {
      const res = await doAction(command, opts);
      emit(res, tokenForRedactionFromOpts(opts));
      return 0;
    }
    throw new CliError('unknown_command', `unknown command: ${command}`, {}, 2);
  } catch (e) {
    if (e instanceof CliError) {
      emit({ ok: false, error_code: e.code, error: e.message, ...e.extra }, tokenForRedaction);
      return e.exitCode;
    }
    emit({ ok: false, error_code: 'internal_error', error: String(e && e.message ? e.message : e) }, tokenForRedaction);
    return 1;
  }
}

function tokenForRedactionFromOpts(opts) {
  try {
    const t = resolveToken(opts);
    return t.token || process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN || null;
  } catch {
    return process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN || null;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(e => {
    emit({ ok: false, error_code: 'internal_error', error: String(e && e.message ? e.message : e) }, null);
    process.exitCode = 1;
  });
}

export {
  VERSION,
  SESSION_NAME,
  MIN_GUARD_POLLS,
  FORBIDDEN_OPERATIONS,
  SENSITIVE_PARAM_NAMES,
  computeExtensionIdFromKey,
  redactUrl,
  redactText,
  parseTabs,
  renderTabsForTest,
  validateEvalSource,
  validateNavigateUrl,
  normalizePollCount,
  normalizePollInterval,
  detectGuardChange,
  GuardWatcher,
  McpClient,
  buildMcpArgs,
  mapMcpError,
  checkSetup,
  acquireLease,
  releaseLease,
  readLease,
  waitForLeaseFree,
  doStatus,
  doList,
  doClaim,
  doAction,
  runSelfTest,
  parseArgv,
  main,
};