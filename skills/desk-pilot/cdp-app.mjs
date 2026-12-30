#!/usr/bin/env node
// cdp-app.mjs — Electron/CEF/Chromium 桌面应用的 CDP 页面内操作分支（win-pilot）
//
// 仅用于 Electron/CEF/Chromium 壳应用的后台操作，不是通用浏览器自动化工具。
// - 只连接 127.0.0.1 上的 Chromium remote-debugging 端口；
// - 每次调用建立 WebSocket，完成后关闭并退出，不留常驻进程；
// - 启动/重启复用同目录 dp.mjs 的 launch_app，避免绕过 win-pilot 直接前台启动；
// - 不改后端接口、不写记录，只驱动真实客户端页面。
//
// 输出：stdout 单行 JSON。退出码：0 ok；1 操作失败；2 用法错误；3 前置条件/拒绝执行。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DP = path.join(HERE, 'dp.mjs');
const VERSION = '1.0.1';
const LOCAL_HOST = '127.0.0.1';
const DEFAULT_CDP_TIMEOUT = 10000;
const DEFAULT_LAUNCH_TIMEOUT = 25000;

const HELP = `cdp-app.mjs v${VERSION} — Electron/CEF/Chromium 应用 CDP 后台操作（win-pilot）

用法：node cdp-app.mjs <command> [options]

命令：
  pages --port <p>
      列出 /json/list 目标（id/type/title/url，URL 查询串已脱敏）
  eval --port <p> --target <id|标题子串|URL子串> --expr <js|@文件>
      在当前目标执行只读 JS 查询（不要用来改状态/提交）
  click --port <p> --target <id|标题子串|URL子串> (--selector <css> | --text <文本> | --x N --y N)
        [--frame <iframe src子串>] [--via input|dom]
      默认通过 Input.dispatchMouseEvent 模拟点击；iframe 内坐标会加父级 iframe 偏移，
      并从顶层 page 目标派发。--via dom 直接调用 element.click()（仅在明确需要时使用）
  type --port <p> --target <...> --selector <css> --text <文本> [--submit] [--clear] [--frame <...>]
      聚焦输入框后输入文本（Input.insertText，支持中文）；--submit 发送 Enter；--clear 先 Ctrl+A+Backspace
      注意：--submit 会触发输入框的提交/发送行为，勿在聊天框等有副作用的输入框上随手测试
  wait --port <p> --target <...> (--selector <css> | --text <文本>) [--timeout <ms>]
      轮询等待元素或正文出现
  screenshot --port <p> --target <...> --out <绝对路径.png|.jpg>
      Page.captureScreenshot 保存截图（最小化窗口下 PNG 可能超时，可改用 .jpg）
  launch --exe <绝对路径> --port <p> [--arg <参数>...] [--timeout <ms>]
      端口已开且属于该 exe → attach；进程在跑但无调试端口 → 退出 3，不杀进程；
      未运行才经 dp.mjs launch_app 启动并等待 /json/list 出现 page
  restart --exe <绝对路径> --process-name <主进程名> [--port <p>] [--mode debug|normal] --confirm
      必须带 --confirm；按 exe 完整路径精确匹配并停止主进程（排除 --type= 与 worker 子进程），
      再经 dp.mjs launch_app 重启。debug 模式必须带 --port 并加调试端口；normal 模式无调试参数地启动
      restart 内部用 Stop-Process -Force 强杀主进程（非优雅关窗），可能丢失应用内部草稿/会话状态；
      确认无未保存内容/正在生成的任务后再用 --confirm。debug 重启会等旧进程退出且旧端口释放后再启动

实现边界：
  --frame 只匹配独立 CDP target（type:"iframe"，通常是跨源 OOPIF）；同源内嵌 iframe 可能没有独立 target，
  会报 frame_not_found；此时不要直接拿 iframe 内坐标点主页面，停止并报告
  未纳入本轮实测：--via dom、click --x/--y、eval @文件；首次使用请先小步核对结果

通用选项：
  --timeout <ms>   超时毫秒；普通 CDP 命令默认 10000，launch/restart 默认 25000
  --help | --version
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

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseArgv(argv) {
  const bools = new Set(['json', 'submit', 'confirm', 'clear', 'help', 'version']);
  const repeated = new Set(['arg']);
  const allowed = new Set([
    'port', 'target', 'expr', 'selector', 'text', 'x', 'y', 'frame', 'via',
    'out', 'timeout', 'exe', 'process-name', 'mode', 'arg',
    'json', 'submit', 'confirm', 'clear', 'help', 'version',
  ]);
  const opts = { _: [], arg: [] };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '-h') { opts.help = true; continue; }
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    let key = a.slice(2);
    let val = null;
    const eq = key.indexOf('=');
    if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
    if (!allowed.has(key)) {
      throw new CliError('unknown_option', `未知参数 --${key}`, {}, 2);
    }
    if (bools.has(key)) { opts[key] = true; continue; }
    if (val === null) {
      if (i + 1 >= argv.length) throw new CliError('missing_option_value', `--${key} 缺少值`, {}, 2);
      val = argv[++i];
    }
    if (repeated.has(key)) opts[key].push(val);
    else opts[key] = val;
  }
  return opts;
}

function parsePort(value) {
  if (value === undefined) throw new CliError('missing_port', '需要 --port <1024-65535>', {}, 2);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new CliError('invalid_port', `--port 必须是 1024-65535 的整数：${value}`, {}, 2);
  }
  return port;
}

function parseTimeout(opts, fallback) {
  if (opts.timeout === undefined) return fallback;
  const ms = Number(opts.timeout);
  if (!Number.isInteger(ms) || ms < 1000 || ms > 120000) {
    throw new CliError('invalid_timeout', `--timeout 必须在 1000-120000ms 之间：${opts.timeout}`, {}, 2);
  }
  return ms;
}

function samePath(a, b) {
  const na = path.normalize(path.resolve(a));
  const nb = path.normalize(path.resolve(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function sanitizeUrl(raw) {
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'file:') {
      return `${u.origin}${u.pathname}${u.search ? '?<redacted>' : ''}`;
    }
    return raw.split('?')[0];
  } catch {
    return String(raw).split('?')[0];
  }
}

function describeTarget(t) {
  return {
    id: t.id,
    type: t.type,
    title: t.title || '',
    url: sanitizeUrl(t.url),
    hasWebSocket: Boolean(t.webSocketDebuggerUrl),
  };
}

function summarizeDp(v) {
  if (!v || typeof v !== 'object') return v;
  const keep = {};
  for (const k of ['ok', 'action', 'outcome', 'pid', 'window', 'error_code', 'message']) {
    if (v[k] !== undefined) keep[k] = v[k];
  }
  return keep;
}

function runPowerShell(script, timeoutMs = 15000) {
  // 末尾显式 exit 0：Get-CimInstance/Get-NetTCPConnection 查不到对象时 $? 为假，
  // powershell.exe 可能以 1 退出，导致“无进程/无监听”被误判为查询失败。
  const full = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${script}; exit 0`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', full], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (r.error) {
    throw new CliError('powershell_failed', `PowerShell 查询失败：${r.error.message}`);
  }
  if (r.status !== 0) {
    const detail = `${(r.stderr || '').trim()} ${(r.stdout || '').trim()}`.trim().slice(0, 300);
    throw new CliError('powershell_failed', `PowerShell 查询退出码 ${r.status}：${detail}`);
  }
  return (r.stdout || '').trim();
}

function parseJsonList(text) {
  if (!text) return [];
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [v];
  } catch {
    return [];
  }
}

function queryProcessesByName(exeName) {
  const safe = String(exeName).replace(/'/g, "''");
  const out = runPowerShell(
    `$p = Get-CimInstance Win32_Process -Filter "Name='${safe}'" -ErrorAction SilentlyContinue | Select-Object ProcessId,Name,ExecutablePath,CommandLine; if ($p) { $p | ConvertTo-Json -Compress -Depth 3 }`
  );
  return parseJsonList(out);
}

function findMatchingMainProcesses(exe, processName = null) {
  const name = path.basename(exe);
  const rows = queryProcessesByName(name);
  const wantName = processName ? path.basename(String(processName)).replace(/\.exe$/i, '').toLowerCase() : null;
  return rows.filter(row => {
    const ep = row.ExecutablePath || '';
    if (!ep || !samePath(ep, exe)) return false;
    const cmd = String(row.CommandLine || '').trim();
    if (/(?:^|\s)--type=/.test(cmd)) return false;
    // Electron 主进程：命令行只有 exe 本身或可选启动参数（--xxx）；排除带 worker 脚本等位置参数的子进程。
    let rest = '';
    if (cmd.startsWith('"')) {
      const end = cmd.indexOf('"', 1);
      rest = end >= 0 ? cmd.slice(end + 1).trim() : '';
    } else {
      const sp = cmd.indexOf(' ');
      rest = sp >= 0 ? cmd.slice(sp + 1).trim() : '';
    }
    if (rest && !rest.startsWith('--')) return false;
    if (wantName && path.basename(String(row.Name || '')).replace(/\.exe$/i, '').toLowerCase() !== wantName) return false;
    return true;
  });
}

function getPortOwner(port) {
  const out = runPowerShell(
    `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess; if ($c) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$c" -ErrorAction SilentlyContinue | Select-Object ProcessId,Name,ExecutablePath,CommandLine; if ($p) { $p | ConvertTo-Json -Compress -Depth 3 } }`
  );
  return parseJsonList(out)[0] || null;
}

function isPortOpen(port, timeoutMs = 600) {
  return new Promise(resolve => {
    const socket = net.connect({ host: LOCAL_HOST, port });
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function fetchTargets(port, timeoutMs = 3000) {
  let res;
  try {
    res = await fetch(`http://${LOCAL_HOST}:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new CliError('cdp_unreachable', `无法访问 http://${LOCAL_HOST}:${port}/json/list：${err.message}`);
  }
  if (!res.ok) {
    throw new CliError('cdp_http_error', `CDP /json/list 返回 HTTP ${res.status}`, { status: res.status });
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new CliError('cdp_bad_response', 'CDP /json/list 不是合法 JSON');
  }
  if (!Array.isArray(data)) throw new CliError('cdp_bad_response', 'CDP /json/list 返回的不是数组');
  return data;
}

function matchTarget(targets, spec) {
  if (!spec) throw new CliError('missing_target', '需要 --target <id|标题子串|URL子串>', {}, 2);
  const exact = targets.find(t => t.id === spec);
  if (exact) return exact;
  const needle = String(spec).toLowerCase();
  const matches = targets.filter(t =>
    String(t.title || '').toLowerCase().includes(needle) ||
    String(t.url || '').toLowerCase().includes(needle)
  );
  if (matches.length === 0) {
    throw new CliError('target_not_found', `找不到匹配 "${spec}" 的 CDP 目标`, {
      available: targets.map(describeTarget),
    });
  }
  if (matches.length > 1) {
    throw new CliError('target_ambiguous', `--target "${spec}" 匹配到 ${matches.length} 个目标，请改用更精确的标题/URL 或 id`, {
      candidates: matches.map(describeTarget),
    });
  }
  return matches[0];
}

async function openCdp(target, timeoutMs = DEFAULT_CDP_TIMEOUT) {
  if (!target || !target.webSocketDebuggerUrl) {
    throw new CliError('cdp_missing_ws', '目标没有 webSocketDebuggerUrl', { target: target ? describeTarget(target) : null });
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  let closed = false;

  const rejectAll = err => {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(err);
    }
    pending.clear();
  };

  ws.addEventListener('message', ev => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (!msg.id || !pending.has(msg.id)) return;
    const item = pending.get(msg.id);
    clearTimeout(item.timer);
    pending.delete(msg.id);
    if (msg.error) {
      item.reject(new CliError('cdp_error', `${item.method}: ${msg.error.message || JSON.stringify(msg.error)}`, { cdpCode: msg.error.code }));
    } else {
      item.resolve(msg.result);
    }
  });
  ws.addEventListener('close', () => {
    closed = true;
    rejectAll(new CliError('cdp_closed', 'CDP WebSocket 已关闭'));
  });
  ws.addEventListener('error', () => {
    if (!closed) rejectAll(new CliError('cdp_connect_failed', 'CDP WebSocket 发生错误'));
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CliError('cdp_connect_timeout', '连接 CDP WebSocket 超时')), timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new CliError('cdp_connect_failed', '连接 CDP WebSocket 失败（端口被拒/目标已关闭/需要 remote-allow-origins）')); }, { once: true });
  });

  const send = (method, params = {}, ms = timeoutMs) => new Promise((resolve, reject) => {
    if (closed) return reject(new CliError('cdp_closed', 'CDP WebSocket 已关闭'));
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new CliError('cdp_timeout', `${method} 超时 (${ms}ms)`));
    }, ms);
    pending.set(id, { resolve, reject, timer, method });
    ws.send(JSON.stringify({ id, method, params }));
  });

  const close = () => {
    try { ws.close(); } catch { /* ignore */ }
  };

  return { ws, send, close, target };
}

async function evalIn(cdp, expression, timeoutMs = DEFAULT_CDP_TIMEOUT) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, timeoutMs);
  if (res.exceptionDetails) {
    const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS 执行异常';
    throw new CliError('js_exception', text);
  }
  const value = res.result?.value;
  return value === undefined ? null : value;
}

function buildElementInfoExpr(selector, text) {
  const sel = selector === undefined ? null : String(selector);
  const txt = text === undefined ? null : String(text);
  return `(() => {
    const selector = ${JSON.stringify(sel)};
    const text = ${JSON.stringify(txt)};
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    let el = null;
    if (selector) {
      el = document.querySelector(selector);
    } else if (text !== null) {
      const nodes = [...document.querySelectorAll('button,a,[role="button"],[role="menuitem"],[role="tab"],label,li,span,div')];
      const matches = nodes.filter(e => norm(e.innerText) === norm(text) && visible(e));
      const clickable = matches.filter(e => e.matches('button,a,[role="button"],[role="menuitem"],[role="tab"],label') || typeof e.onclick === 'function');
      el = clickable[0] || matches.sort((a, b) => norm(a.innerText).length - norm(b.innerText).length)[0] || null;
    }
    if (!el) return { error: 'element_not_found' };
    if (!visible(el)) return { error: 'element_not_visible', tag: el.tagName };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      tag: el.tagName,
      text: norm(el.innerText || el.getAttribute('aria-label') || el.value || '').slice(0, 80),
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      value: (typeof el.value === 'string' ? el.value : null),
      editable: Boolean(el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))
    };
  })()`;
}

function buildDomClickExpr(selector, text) {
  const sel = selector === undefined ? null : String(selector);
  const txt = text === undefined ? null : String(text);
  return `(() => {
    const selector = ${JSON.stringify(sel)};
    const text = ${JSON.stringify(txt)};
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    let el = null;
    if (selector) el = document.querySelector(selector);
    else if (text !== null) {
      const nodes = [...document.querySelectorAll('button,a,[role="button"],[role="menuitem"],[role="tab"],label,li,span,div')];
      const matches = nodes.filter(e => norm(e.innerText) === norm(text) && visible(e));
      const clickable = matches.filter(e => e.matches('button,a,[role="button"],[role="menuitem"],[role="tab"],label') || typeof e.onclick === 'function');
      el = clickable[0] || matches.sort((a, b) => norm(a.innerText).length - norm(b.innerText).length)[0] || null;
    }
    if (!el) return { error: 'element_not_found' };
    if (!visible(el)) return { error: 'element_not_visible' };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    el.click();
    return { clicked: true, tag: el.tagName, text: norm(el.innerText || el.getAttribute('aria-label') || '').slice(0, 80) };
  })()`;
}

async function listIframeRects(pageCdp, timeoutMs) {
  const expr = `(() => [...document.querySelectorAll('iframe')].map(el => {
    const r = el.getBoundingClientRect();
    return {
      src: el.src || '',
      attrSrc: el.getAttribute('src') || '',
      x: r.left + el.clientLeft,
      y: r.top + el.clientTop,
      w: el.clientWidth,
      h: el.clientHeight
    };
  }))()`;
  const val = await evalIn(pageCdp, expr, timeoutMs);
  return Array.isArray(val) ? val : [];
}

function iframeSrcMatches(src, attrSrc, iframeUrl) {
  const candidates = [src, attrSrc].filter(Boolean);
  if (!iframeUrl) return false;
  for (const c of candidates) {
    if (c === iframeUrl) return true;
    if (iframeUrl.startsWith(c) || c.startsWith(iframeUrl)) return true;
    try {
      const a = new URL(c, iframeUrl);
      const b = new URL(iframeUrl);
      if (a.origin === b.origin && a.pathname === b.pathname) return true;
    } catch { /* ignore */ }
  }
  return false;
}

async function findIframeElement(frameSpec, iframeTarget, pageTarget, timeoutMs) {
  const pageCdp = await openCdp(pageTarget, timeoutMs);
  try {
    const rects = await listIframeRects(pageCdp, timeoutMs);
    const needle = frameSpec ? String(frameSpec).toLowerCase() : null;
    const matches = rects.filter(r => {
      if (r.w <= 0 || r.h <= 0) return false;
      const hay = `${r.src} ${r.attrSrc}`.toLowerCase();
      if (needle) return hay.includes(needle);
      return iframeSrcMatches(r.src, r.attrSrc, iframeTarget.url || '');
    });
    if (matches.length === 0) {
      throw new CliError('iframe_parent_not_found', `未在父页面找到匹配的 iframe 元素`, {
        page: describeTarget(pageTarget),
        iframe: describeTarget(iframeTarget),
        frameSpec: frameSpec || null,
        iframes: rects.map(r => ({ src: sanitizeUrl(r.src || r.attrSrc), w: r.w, h: r.h })),
      });
    }
    if (matches.length > 1) {
      throw new CliError('iframe_parent_ambiguous', `父页面匹配到 ${matches.length} 个 iframe，请用 --frame 更精确指定`, {
        iframes: matches.map(r => ({ src: sanitizeUrl(r.src || r.attrSrc), w: r.w, h: r.h })),
      });
    }
    return matches[0];
  } finally {
    pageCdp.close();
  }
}

async function findParentPageForIframe(iframeTarget, targets, timeoutMs) {
  const pages = targets.filter(t => t.type === 'page');
  const hits = [];
  for (const page of pages) {
    let cdp;
    try {
      cdp = await openCdp(page, timeoutMs);
      const rects = await listIframeRects(cdp, timeoutMs);
      if (rects.some(r => r.w > 0 && r.h > 0 && iframeSrcMatches(r.src, r.attrSrc, iframeTarget.url || ''))) {
        hits.push(page);
      }
    } catch { /* 尝试下一个 page */ }
    finally { if (cdp) cdp.close(); }
  }
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) {
    throw new CliError('iframe_parent_not_found', '找不到包含该 iframe 的父 page 目标，无法换算顶层坐标', {
      iframe: describeTarget(iframeTarget),
      pages: pages.map(describeTarget),
    });
  }
  throw new CliError('iframe_parent_ambiguous', '该 iframe 同时匹配多个 page 目标，无法确定父页面', {
    iframe: describeTarget(iframeTarget),
    pages: hits.map(describeTarget),
  });
}

async function resolveActionContext(refreshedTargets, opts, timeoutMs, port) {
  const targets = refreshedTargets || await fetchTargets(port, 3000);
  let requested = matchTarget(targets, opts.target);
  let actionTarget = requested;
  let topTarget = requested;
  let frameRect = null;

  if (requested.type === 'page' && opts.frame) {
    const needle = String(opts.frame).toLowerCase();
    const iframeMatches = targets.filter(t =>
      t.type === 'iframe' &&
      (String(t.url || '').toLowerCase().includes(needle) || String(t.title || '').toLowerCase().includes(needle))
    );
    if (iframeMatches.length === 0) {
      throw new CliError('frame_not_found', `找不到匹配 --frame "${opts.frame}" 的 iframe 目标`, {
        available: targets.filter(t => t.type === 'iframe').map(describeTarget),
      });
    }
    if (iframeMatches.length > 1) {
      throw new CliError('target_ambiguous', `--frame "${opts.frame}" 匹配到 ${iframeMatches.length} 个 iframe 目标`, {
        candidates: iframeMatches.map(describeTarget),
      });
    }
    actionTarget = iframeMatches[0];
    topTarget = requested;
    frameRect = await findIframeElement(opts.frame, actionTarget, topTarget, timeoutMs);
  } else if (requested.type === 'iframe') {
    topTarget = await findParentPageForIframe(requested, targets, timeoutMs);
    frameRect = await findIframeElement(opts.frame || null, requested, topTarget, timeoutMs);
  }

  return {
    actionTarget,
    topTarget,
    offset: frameRect ? { x: frameRect.x, y: frameRect.y } : { x: 0, y: 0 },
    iframeRect: frameRect,
  };
}

async function dispatchMouseClick(cdp, x, y, timeoutMs) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, timeoutMs);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, timeoutMs);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, timeoutMs);
}

async function dispatchKey(cdp, key, code, vk, timeoutMs, modifiers = 0) {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, timeoutMs);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, timeoutMs);
}

function requireTextPresent(opts, name) {
  if (opts[name] === undefined) throw new CliError(`missing_${name}`, `需要 --${name}`, {}, 2);
}

async function commandPages(opts) {
  const port = parsePort(opts.port);
  const timeoutMs = parseTimeout(opts, DEFAULT_CDP_TIMEOUT);
  const targets = await fetchTargets(port, Math.min(timeoutMs, 5000));
  return {
    ok: true,
    command: 'pages',
    port,
    targets: targets.map(describeTarget),
  };
}

async function commandEval(opts) {
  const port = parsePort(opts.port);
  const timeoutMs = parseTimeout(opts, DEFAULT_CDP_TIMEOUT);
  requireTextPresent(opts, 'expr');
  let expression = String(opts.expr);
  if (expression.startsWith('@')) {
    const file = expression.slice(1);
    if (!fs.existsSync(file)) throw new CliError('expr_file_not_found', `--expr 文件不存在：${file}`, {}, 2);
    expression = fs.readFileSync(file, 'utf8');
  }
  const targets = await fetchTargets(port, 3000);
  const target = matchTarget(targets, opts.target);
  const cdp = await openCdp(target, timeoutMs);
  try {
    const value = await evalIn(cdp, expression, timeoutMs);
    return { ok: true, command: 'eval', target: describeTarget(target), value };
  } finally {
    cdp.close();
  }
}

async function commandClick(opts) {
  const port = parsePort(opts.port);
  const timeoutMs = parseTimeout(opts, DEFAULT_CDP_TIMEOUT);
  const via = opts.via || 'input';
  if (!['input', 'dom'].includes(via)) throw new CliError('invalid_via', '--via 只能是 input 或 dom', {}, 2);

  let selector = opts.selector;
  let text = opts.text;
  let px = null;
  let py = null;
  if (opts.x !== undefined || opts.y !== undefined) {
    px = Number(opts.x);
    py = Number(opts.y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) throw new CliError('invalid_point', '--x/--y 必须是数字', {}, 2);
    if (selector !== undefined || text !== undefined) throw new CliError('conflicting_target', '--x/--y 不能和 --selector/--text 同时使用', {}, 2);
  } else if (selector === undefined && text === undefined) {
    throw new CliError('missing_click_target', 'click 需要 --selector、--text 或 --x/--y', {}, 2);
  }
  if (via === 'dom' && (selector === undefined && text === undefined)) {
    throw new CliError('invalid_via', '--via dom 需要 --selector 或 --text', {}, 2);
  }

  const targets = await fetchTargets(port, 3000);
  const ctx = await resolveActionContext(targets, opts, timeoutMs, port);

  if (via === 'dom') {
    const cdp = await openCdp(ctx.actionTarget, timeoutMs);
    try {
      const res = await evalIn(cdp, buildDomClickExpr(selector, text), timeoutMs);
      if (!res || res.error) throw new CliError(res?.error || 'element_not_found', '未找到可点击元素', { info: res || null });
      return {
        ok: true, command: 'click', via: 'dom',
        target: describeTarget(ctx.actionTarget), topTarget: describeTarget(ctx.topTarget),
        result: res,
      };
    } finally { cdp.close(); }
  }

  let innerX = px;
  let innerY = py;
  let info = null;
  if (innerX === null) {
    const actionCdp = await openCdp(ctx.actionTarget, timeoutMs);
    try {
      info = await evalIn(actionCdp, buildElementInfoExpr(selector, text), timeoutMs);
    } finally { actionCdp.close(); }
    if (!info || info.error) {
      throw new CliError(info?.error || 'element_not_found', '未找到可点击元素', { info: info || null });
    }
    innerX = info.x;
    innerY = info.y;
  }

  const absX = innerX + ctx.offset.x;
  const absY = innerY + ctx.offset.y;
  const topCdp = await openCdp(ctx.topTarget, timeoutMs);
  try {
    await dispatchMouseClick(topCdp, absX, absY, timeoutMs);
  } finally { topCdp.close(); }

  return {
    ok: true, command: 'click', via: 'input',
    target: describeTarget(ctx.actionTarget), topTarget: describeTarget(ctx.topTarget),
    point: { x: absX, y: absY },
    iframeOffset: ctx.offset,
    element: info ? { tag: info.tag, text: info.text, rect: info.rect } : null,
  };
}

async function commandType(opts) {
  const port = parsePort(opts.port);
  const timeoutMs = parseTimeout(opts, DEFAULT_CDP_TIMEOUT);
  if (opts.selector === undefined) throw new CliError('missing_selector', 'type 需要 --selector', {}, 2);
  if (opts.text === undefined) throw new CliError('missing_text', 'type 需要 --text', {}, 2);
  const text = String(opts.text);

  const targets = await fetchTargets(port, 3000);
  const ctx = await resolveActionContext(targets, opts, timeoutMs, port);

  let info = null;
  const actionCdp = await openCdp(ctx.actionTarget, timeoutMs);
  try {
    info = await evalIn(actionCdp, buildElementInfoExpr(opts.selector, undefined), timeoutMs);
    if (!info || info.error) throw new CliError(info?.error || 'element_not_found', '未找到输入框', { info: info || null });
  } finally { actionCdp.close(); }

  const absX = info.x + ctx.offset.x;
  const absY = info.y + ctx.offset.y;
  const topCdp = await openCdp(ctx.topTarget, timeoutMs);
  try {
    await dispatchMouseClick(topCdp, absX, absY, timeoutMs);
    await sleep(120);
    if (opts.clear) {
      await dispatchKey(topCdp, 'a', 'KeyA', 65, timeoutMs, 2);
      await dispatchKey(topCdp, 'Backspace', 'Backspace', 8, timeoutMs);
      await sleep(80);
    }
    if (text.length > 0) {
      await topCdp.send('Input.insertText', { text }, timeoutMs);
    }
    await sleep(80);
    if (opts.submit) {
      await dispatchKey(topCdp, 'Enter', 'Enter', 13, timeoutMs);
    }
  } finally { topCdp.close(); }

  const actionCdp2 = await openCdp(ctx.actionTarget, timeoutMs);
  let after = null;
  try {
    after = await evalIn(actionCdp2, `(() => { const el = document.querySelector(${JSON.stringify(opts.selector)}); if (!el) return null; return { value: (typeof el.value === 'string' ? el.value : null), text: (el.innerText || '').slice(0, 200) }; })()`, timeoutMs);
  } finally { actionCdp2.close(); }

  return {
    ok: true, command: 'type',
    target: describeTarget(ctx.actionTarget), topTarget: describeTarget(ctx.topTarget),
    point: { x: absX, y: absY },
    chars: [...text].length,
    submitted: Boolean(opts.submit),
    cleared: Boolean(opts.clear),
    after,
  };
}

async function commandWait(opts) {
  const port = parsePort(opts.port);
  const timeoutMs = parseTimeout(opts, DEFAULT_CDP_TIMEOUT);
  if (opts.selector === undefined && opts.text === undefined) {
    throw new CliError('missing_wait_target', 'wait 需要 --selector 或 --text', {}, 2);
  }
  const targets = await fetchTargets(port, 3000);
  const target = matchTarget(targets, opts.target);
  const expr = opts.selector !== undefined
    ? `Boolean(document.querySelector(${JSON.stringify(String(opts.selector))}))`
    : `document.body.innerText.includes(${JSON.stringify(String(opts.text))})`;
  const started = Date.now();
  const cdp = await openCdp(target, timeoutMs);
  try {
    while (Date.now() - started < timeoutMs) {
      const ok = await evalIn(cdp, expr, Math.min(timeoutMs, 3000));
      if (ok) {
        return { ok: true, command: 'wait', target: describeTarget(target), waitedMs: Date.now() - started };
      }
      await sleep(250);
    }
    throw new CliError('wait_timeout', `等待超时 (${timeoutMs}ms)`, { target: describeTarget(target), waitedMs: Date.now() - started });
  } finally { cdp.close(); }
}

async function commandScreenshot(opts) {
  const port = parsePort(opts.port);
  const timeoutMs = parseTimeout(opts, DEFAULT_CDP_TIMEOUT);
  if (opts.out === undefined) throw new CliError('missing_out', 'screenshot 需要 --out <绝对路径.png>', {}, 2);
  const outPath = path.resolve(String(opts.out));
  const targets = await fetchTargets(port, 3000);
  const target = matchTarget(targets, opts.target);
  const cdp = await openCdp(target, timeoutMs);
  try {
    const ext = path.extname(outPath).toLowerCase();
    const format = (ext === '.jpg' || ext === '.jpeg') ? 'jpeg' : 'png';
    const params = format === 'jpeg'
      ? { format: 'jpeg', quality: 85, fromSurface: true }
      : { format: 'png', fromSurface: true };
    let shot;
    try {
      shot = await cdp.send('Page.captureScreenshot', params, timeoutMs);
    } catch (err) {
      if (err instanceof CliError && err.code === 'cdp_timeout') {
        throw new CliError('screenshot_timeout', `Page.captureScreenshot ${format.toUpperCase()} 超时；窗口最小化时常是原因${format === 'png' ? '，可改用 --out <路径.jpg>' : ''}`, { target: describeTarget(target), timeoutMs });
      }
      throw err;
    }
    if (!shot || !shot.data) throw new CliError('screenshot_failed', 'Page.captureScreenshot 没有返回数据');
    const buf = Buffer.from(shot.data, 'base64');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return { ok: true, command: 'screenshot', target: describeTarget(target), format, path: outPath, bytes: buf.length };
  } finally { cdp.close(); }
}

function quoteWinArg(arg) {
  const s = String(arg);
  if (!/[\s"]/.test(s)) return s;
  return '"' + s.replace(/"/g, '\\"') + '"';
}

function runDpLaunch(exe, extraArgs, timeoutMs) {
  if (!fs.existsSync(DP)) throw new CliError('dp_missing', `找不到同目录 dp.mjs：${DP}`);
  if (!fs.existsSync(exe)) throw new CliError('exe_not_found', `找不到应用 exe：${exe}`, {}, 3);
  // win-pilot 的 launch_app 实参解析走 name 字符串（helper 不读 args 字段），
  // 因此这里按 Windows 引号规则拼 exe 与参数；该路径已实测可带 --remote-debugging-port。
  const command = [quoteWinArg(exe), ...extraArgs.map(quoteWinArg)].join(' ');
  const payload = { action: 'launch_app', name: command };
  const r = spawnSync(process.execPath, [DP, '-'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: timeoutMs + 15000,
    windowsHide: true,
  });
  if (r.error) throw new CliError('dp_launch_failed', `调用 dp.mjs launch_app 失败：${r.error.message}`);
  let parsed = null;
  try {
    const lines = (r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    parsed = JSON.parse(lines[lines.length - 1]);
  } catch { /* ignore */ }
  if (r.status !== 0 || !parsed || parsed.ok === false) {
    throw new CliError('dp_launch_failed', `dp.mjs launch_app 未成功：${(r.stderr || r.stdout || '').trim().slice(0, 400)}`, { dp: parsed });
  }
  return parsed;
}

async function waitForPageTargets(port, exe, timeoutMs) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeoutMs) {
    const owner = getPortOwner(port);
    if (owner && owner.ExecutablePath && !samePath(owner.ExecutablePath, exe)) {
      throw new CliError('port_belongs_to_other_process', `端口 ${port} 被其他进程占用`, {
        port, owner: { pid: owner.ProcessId, exe: owner.ExecutablePath },
      }, 3);
    }
    try {
      const targets = await fetchTargets(port, 2000);
      const pages = targets.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pages.length > 0) {
        const owner2 = getPortOwner(port);
        if (owner2 && owner2.ExecutablePath && !samePath(owner2.ExecutablePath, exe)) {
          throw new CliError('port_belongs_to_other_process', `端口 ${port} 被其他进程占用`, {
            port, owner: { pid: owner2.ProcessId, exe: owner2.ExecutablePath },
          }, 3);
        }
        return targets;
      }
      lastErr = new CliError('cdp_no_page', '/json/list 已响应但尚未出现 page 目标');
    } catch (err) {
      if (err instanceof CliError && err.code === 'port_belongs_to_other_process') throw err;
      lastErr = err;
    }
    await sleep(300);
  }
  throw new CliError('cdp_not_ready', `等待应用 CDP 页面超时 (${timeoutMs}ms)：${lastErr?.message || '端口未就绪'}`, {
    port, timeoutMs,
  });
}

function debugArgs(port, extraArgs) {
  return [`--remote-debugging-port=${port}`, ...(extraArgs || [])];
}

async function commandLaunch(opts) {
  const port = parsePort(opts.port);
  const timeoutMs = parseTimeout(opts, DEFAULT_LAUNCH_TIMEOUT);
  if (!opts.exe) throw new CliError('missing_exe', 'launch 需要 --exe <绝对路径>', {}, 2);
  const exe = path.resolve(String(opts.exe));
  if (!fs.existsSync(exe)) throw new CliError('exe_not_found', `找不到应用 exe：${exe}`, {}, 3);

  if (await isPortOpen(port)) {
    const owner = getPortOwner(port);
    if (!owner || !owner.ExecutablePath || !samePath(owner.ExecutablePath, exe)) {
      throw new CliError('port_belongs_to_other_process', `端口 ${port} 已被其他进程占用，拒绝 attach`, {
        port,
        owner: owner ? { pid: owner.ProcessId, exe: owner.ExecutablePath || null, name: owner.Name || null } : null,
      }, 3);
    }
    const targets = await waitForPageTargets(port, exe, timeoutMs);
    return {
      ok: true, command: 'launch', attached: true, port, exe,
      owner: { pid: owner.ProcessId, exe: owner.ExecutablePath },
      targets: targets.map(describeTarget),
    };
  }

  const running = findMatchingMainProcesses(exe);
  if (running.length > 0) {
    throw new CliError('app_running_without_debug_port', '应用正在运行但没有开启调试端口；需确认无未保存内容/生成任务后使用 restart --confirm', {
      exe, pids: running.map(r => r.ProcessId),
    }, 3);
  }

  const dp = runDpLaunch(exe, debugArgs(port, opts.arg || []), timeoutMs);
  const targets = await waitForPageTargets(port, exe, timeoutMs);
  return {
    ok: true, command: 'launch', attached: false, launched: true, port, exe,
    dp: summarizeDp(dp),
    targets: targets.map(describeTarget),
  };
}

async function commandRestart(opts) {
  if (!opts.confirm) {
    throw new CliError('confirmation_required', 'restart 会关闭应用；确认无未保存内容/正在生成的任务后加 --confirm', {}, 3);
  }
  if (!opts.exe) throw new CliError('missing_exe', 'restart 需要 --exe <绝对路径>', {}, 2);
  if (!opts['process-name']) throw new CliError('missing_process_name', 'restart 需要 --process-name <主进程名>', {}, 2);
  const exe = path.resolve(String(opts.exe));
  if (!fs.existsSync(exe)) throw new CliError('exe_not_found', `找不到应用 exe：${exe}`, {}, 3);
  const mode = opts.mode || 'debug';
  if (!['debug', 'normal'].includes(mode)) throw new CliError('invalid_mode', '--mode 只能是 debug 或 normal', {}, 2);
  const port = mode === 'debug' ? parsePort(opts.port) : (opts.port !== undefined ? parsePort(opts.port) : null);
  const timeoutMs = parseTimeout(opts, DEFAULT_LAUNCH_TIMEOUT);
  if (mode === 'normal' && (opts.arg || []).length > 0) {
    throw new CliError('normal_no_args', '--mode normal 按 exe 无参数启动；自定义 --arg 仅用于 debug 模式', {}, 2);
  }

  if (mode === 'debug') {
    if (await isPortOpen(port)) {
      const owner = getPortOwner(port);
      if (!owner || !owner.ExecutablePath || !samePath(owner.ExecutablePath, exe)) {
        throw new CliError('port_belongs_to_other_process', `端口 ${port} 已被其他进程占用，拒绝重启`, {
          port,
          owner: owner ? { pid: owner.ProcessId, exe: owner.ExecutablePath || null } : null,
        }, 3);
      }
    }
  }

  const procs = findMatchingMainProcesses(exe, opts['process-name']);
  if (procs.length === 0) {
    throw new CliError('app_not_running', '未找到与 exe 路径匹配的主进程；若应用未运行请用 launch，避免误杀同名其他实例', {
      exe, processName: opts['process-name'],
    }, 3);
  }
  const pids = procs.map(p => Number(p.ProcessId)).filter(n => Number.isInteger(n) && n > 0);
  if (pids.length === 0) throw new CliError('app_not_running', '未解析到有效主进程 PID', {}, 3);

  runPowerShell(`Stop-Process -Id ${pids.join(',')} -Force -ErrorAction SilentlyContinue`);
  const stoppedAt = Date.now();
  while (Date.now() - stoppedAt < 10000) {
    if (findMatchingMainProcesses(exe, opts['process-name']).length === 0) break;
    await sleep(250);
  }
  const left = findMatchingMainProcesses(exe, opts['process-name']);
  if (left.length > 0) {
    throw new CliError('app_stop_timeout', '主进程未在 10 秒内完全退出', { pids: left.map(p => p.ProcessId) });
  }

  if (mode === 'normal') {
    const dp = runDpLaunch(exe, [], timeoutMs);
    const started = Date.now();
    let running = [];
    while (Date.now() - started < timeoutMs) {
      running = findMatchingMainProcesses(exe, opts['process-name']);
      if (running.length > 0) break;
      await sleep(300);
    }
    if (running.length === 0) throw new CliError('relaunch_not_ready', `正常模式重启后未发现主进程 (${timeoutMs}ms)`, { dp: summarizeDp(dp) });
    return {
      ok: true, command: 'restart', mode: 'normal', exe, forceKilled: true,
      stoppedPids: pids, pids: running.map(p => p.ProcessId),
      note: '已用 Stop-Process -Force 强杀主进程（可能丢失应用内部草稿/会话状态），并按 exe 无调试参数启动；若原应用依赖启动器参数，参数可能丢失，可由用户自行重开。',
      dp: summarizeDp(dp),
    };
  }

  // debug 模式：旧主进程退出后，等旧调试端口释放再启动，避免端口撞车。
  const portWaitStart = Date.now();
  const portWaitMs = Math.min(timeoutMs, 5000);
  while (Date.now() - portWaitStart < portWaitMs) {
    if (!(await isPortOpen(port, 300))) break;
    await sleep(150);
  }
  if (await isPortOpen(port, 300)) {
    const owner = getPortOwner(port);
    throw new CliError('port_release_timeout', `旧调试端口 ${port} 在停止主进程后未释放`, {
      port,
      owner: owner ? { pid: owner.ProcessId, exe: owner.ExecutablePath || null } : null,
    }, 3);
  }

  const dp = runDpLaunch(exe, debugArgs(port, opts.arg || []), timeoutMs);
  const targets = await waitForPageTargets(port, exe, timeoutMs);
  const owner = getPortOwner(port);
  return {
    ok: true, command: 'restart', mode: 'debug', port, exe, forceKilled: true,
    stoppedPids: pids,
    owner: owner ? { pid: owner.ProcessId, exe: owner.ExecutablePath || null } : null,
    dp: summarizeDp(dp),
    targets: targets.map(describeTarget),
  };
}

async function main() {
  const opts = parseArgv(process.argv.slice(2));
  if (opts.version) {
    emit({ ok: true, name: 'cdp-app.mjs', version: VERSION });
    return;
  }
  if (opts.help || opts._.length === 0) {
    process.stdout.write(HELP);
    return;
  }
  const command = opts._[0];
  let result;
  switch (command) {
    case 'pages': result = await commandPages(opts); break;
    case 'eval': result = await commandEval(opts); break;
    case 'click': result = await commandClick(opts); break;
    case 'type': result = await commandType(opts); break;
    case 'wait': result = await commandWait(opts); break;
    case 'screenshot': result = await commandScreenshot(opts); break;
    case 'launch': result = await commandLaunch(opts); break;
    case 'restart': result = await commandRestart(opts); break;
    default: throw new CliError('unknown_command', `未知命令：${command}`, { commands: ['pages', 'eval', 'click', 'type', 'wait', 'screenshot', 'launch', 'restart'] }, 2);
  }
  emit(result);
}

try {
  await main();
} catch (err) {
  const e = err instanceof CliError ? err : new CliError('unexpected_error', String(err?.stack || err));
  emit({ ok: false, error_code: e.code, message: e.message, ...e.extra });
  process.exit(e.exitCode || 1);
}