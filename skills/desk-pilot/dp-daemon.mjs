#!/usr/bin/env node
// dp-daemon.mjs — 常驻进程，持有 desk-pilot 共享引擎（win-pilot 0.7.x 运行时 + 硬策略 + 隐藏桌面）。
// 由 dp.mjs 自动按需拉起；不要直接调它。
//
// 为什么需要常驻：
//   1) launch_hidden 的窗口活在“本进程 helper 的隐藏桌面”上，进程一退窗口就没了；
//   2) 隐藏 hwnd 的路由靠进程内的 hidden.windows 映射（isHidden），跨进程不成立；
//   3) 顺带让无头 Edge 的 endpoint 归属同一运行时，browser_shutdown 可直接用。
// 空闲 30 分钟（可被 dp.mjs --stop 提前）自动 closeRuntime 并退出，隐藏窗口随之关闭。
//
// 单实例与状态文件：
//   - 启动时用 STATE.lock 串行化：并发冷启动也只有一个 daemon 发布状态，其余自退（exit 0）；
//   - STATE 先写临时文件再 rename，原子替换，读方不会读到半截 JSON；
//   - 退出清理只在 STATE.pid === 自己 时才删，孤儿/重复进程不会误删正在服务的 daemon 的状态。
//
// 状态文件：%TEMP%\desk-pilot-daemon.json
// 日志：    %TEMP%\desk-pilot-daemon.log

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const STATE = path.join(os.tmpdir(), 'desk-pilot-daemon.json')
const LOCK = STATE + '.lock'
const LOG = path.join(os.tmpdir(), 'desk-pilot-daemon.log')
const IDLE_MS = 30 * 60 * 1000
const MAX_BODY = 4 * 1024 * 1024

function log(...parts) {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()} [${process.pid}] ${parts.join(' ')}\n`) } catch { /* ignore */ }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return !!error && error.code === 'EPERM' }
}

function resolveEngine() {
  const candidates = [
    process.env.DESK_PILOT_ENGINE,
    process.env.DESK_PILOT_DIR ? path.join(process.env.DESK_PILOT_DIR, 'src', 'engine.js') : null,
    path.resolve(HERE, '..', '..', 'src', 'engine.js'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate } catch { /* ignore */ }
  }
  return null
}

const enginePath = resolveEngine()
if (!enginePath) {
  log('desk-pilot engine not found; set DESK_PILOT_DIR or DESK_PILOT_ENGINE')
  process.exit(2)
}

let engine
try {
  engine = await import(pathToFileURL(enginePath).href)
} catch (error) {
  log('import engine failed:', String(error?.message || error))
  log(error?.stack || String(error))
  process.exit(2)
}

const token = randomBytes(16).toString('hex')
let idleTimer = null
let state = null

function cleanupState() {
  const current = readJson(STATE)
  if (!current || current.pid !== process.pid) return
  try { fs.unlinkSync(STATE) } catch { /* ignore */ }
}

function publishState(next) {
  const tmp = `${STATE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next))
  fs.renameSync(tmp, STATE)
}

function releaseLock() {
  const lock = readJson(LOCK)
  if (lock && lock.pid !== process.pid) return
  try { fs.unlinkSync(LOCK) } catch { /* ignore */ }
}

function probeHealth(target, timeoutMs = 800) {
  return new Promise(resolve => {
    if (!target || !target.port || !target.token) return resolve(null)
    const req = http.request({
      host: '127.0.0.1',
      port: target.port,
      path: '/health',
      method: 'GET',
      headers: { 'x-dp-token': target.token },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        try {
          const r = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          resolve(r && r.ok === true && r.pid === target.pid ? r : null)
        } catch { resolve(null) }
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
    req.on('error', () => resolve(null))
    req.end()
  })
}

// 单实例：STATE 已有别的健康 daemon → 本进程是重复的，返回 false 自退（不碰 STATE）。
// 否则用 LOCK（`wx` 独占创建）抢启动权：抢到的发布 STATE 后立刻释放锁；
// 抢不到就看持锁进程——还活着就等它发布/退出，死了就清掉陈旧锁重抢。
async function claimStartupSlot() {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const existing = readJson(STATE)
    if (existing && existing.pid !== process.pid && await probeHealth(existing)) return false
    try {
      const fd = fs.openSync(LOCK, 'wx')
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })) } finally { fs.closeSync(fd) }
      return true
    } catch (error) {
      if (!error || error.code !== 'EEXIST') return true // 锁文件异常时不卡死启动
    }
    const lock = readJson(LOCK)
    if (!lock || !Number.isInteger(lock.pid)) {
      // 可能对方刚 open 还没写完：2 秒内先当它活着，超时再当陈旧锁清掉
      let age = 0
      try { age = Date.now() - fs.statSync(LOCK).mtimeMs } catch { await sleep(80); continue }
      if (age > 2000) { try { fs.unlinkSync(LOCK) } catch { /* raced */ } }
      await sleep(100)
      continue
    }
    if (!pidAlive(lock.pid)) {
      try { fs.unlinkSync(LOCK) } catch { /* raced */ }
      continue
    }
    await sleep(120)
  }
  return false
}

function bumpIdle() {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(async () => {
    log('idle exit')
    try { await engine.closeRuntime() } catch { /* ignore */ }
    cleanupState()
    process.exit(0)
  }, IDLE_MS)
  if (idleTimer.unref) idleTimer.unref()
}

function send(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (e) { reject(new Error('bad JSON: ' + e.message)) } })
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.headers['x-dp-token'] !== token) return send(res, 403, { ok: false, error: 'forbidden' })
    const url = new URL(req.url, 'http://127.0.0.1')

    if (req.method === 'GET' && url.pathname === '/health') {
      bumpIdle()
      return send(res, 200, { ok: true, pid: process.pid, started_at: state.started_at, desk_pilot_version: state.desk_pilot_version ?? null, engine: engine.getEngineInfo ? engine.getEngineInfo() : null, node: process.version })
    }

    if (req.method === 'POST' && url.pathname === '/run') {
      const body = await readBody(req)
      bumpIdle()
      let result
      try {
        result = await engine.executeDesk(body.payload)
      } catch (error) {
        log('executeDesk threw:', error?.stack || error)
        result = { ok: false, action: body?.payload?.action ?? '', error_code: 'dp_daemon_exception', message: String(error?.message || error) }
      }
      return send(res, 200, result)
    }

    if (req.method === 'POST' && url.pathname === '/stop') {
      send(res, 200, { ok: true, stopping: true, pid: process.pid })
      setTimeout(async () => {
        try { await engine.closeRuntime() } catch { /* ignore */ }
        cleanupState()
        process.exit(0)
      }, 60)
      return
    }

    send(res, 404, { ok: false, error: 'not_found' })
  } catch (error) {
    try { send(res, 500, { ok: false, error: 'daemon_error', message: String(error?.message || error) }) } catch { /* ignore */ }
  }
})

server.requestTimeout = 0
server.headersTimeout = 0
server.timeout = 0

server.on('error', error => {
  log('server error:', error?.code || '', String(error?.message || error))
  cleanupState()
  process.exit(2)
})

server.listen(0, '127.0.0.1', async () => {
  const { port } = server.address()
  state = { pid: process.pid, port, token, started_at: Date.now(), engine: enginePath, node: process.version, desk_pilot_version: null }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(enginePath)), 'package.json'), 'utf8'))
    state.desk_pilot_version = pkg.version ?? null
  } catch { /* ignore */ }

  const owns = await claimStartupSlot()
  if (!owns) {
    log('another daemon already serves; exiting duplicate')
    try { server.close() } catch { /* ignore */ }
    process.exit(0)
  }
  try {
    publishState(state)
  } catch (error) {
    log('publish state failed:', String(error?.message || error))
    releaseLock()
    process.exit(2)
  }
  releaseLock()
  bumpIdle()
  log('listening', port, enginePath)
})

process.on('SIGTERM', async () => {
  try { await engine.closeRuntime() } catch { /* ignore */ }
  cleanupState()
  process.exit(0)
})

process.on('uncaughtException', error => { log('uncaughtException:', error?.stack || error) })
process.on('unhandledRejection', error => { log('unhandledRejection:', error?.stack || error) })