/**
 * API-61 — Integration tests for POST /admin/reload
 *
 * The daemon caches the session registry in memory at boot via loadRegistry()
 * and never re-reads. External edits (watchdog, manual JSON injection) are
 * invisible until daemon restart. This endpoint forces the daemon to re-read
 * registry.json from disk and replace the in-memory map.
 *
 * Asserts:
 *   1. POST /admin/reload without ORCH_ADMIN_KEY env → 403
 *   2. POST /admin/reload with wrong x-admin-key → 403
 *   3. POST /admin/reload with right x-admin-key → 200 + {reloaded: N}
 *      AND the in-memory map actually picks up changes made on disk
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { createHmac, randomBytes } from 'node:crypto'

const DAEMON_SCRIPT = join(__dirname, '..', '..', 'src', 'server-orchestrator-daemon.ts')

async function pickPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.unref()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      probe.close(() => resolve(port))
    })
  })
}

async function waitForServer(port: number, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/webhook`, { method: 'GET' })
      if (res.status > 0) return
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  throw new Error(`server on port ${port} never came up`)
}

interface RunningProc {
  proc: ChildProcess
  port: number
  stderr: string
}

function spawnDaemon(opts: {
  home: string
  port: number
  env?: Record<string, string>
}): RunningProc {
  const env = {
    ...process.env,
    HOME: opts.home,
    ORCHESTRATOR_PORT: String(opts.port),
    ...(opts.env ?? {}),
  }
  const proc = spawn('bun', [DAEMON_SCRIPT], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const captured = { stderr: '' }
  proc.stderr?.on('data', (chunk: Buffer) => {
    captured.stderr += chunk.toString()
  })
  proc.stdout?.on('data', () => {})

  return {
    proc,
    port: opts.port,
    get stderr() {
      return captured.stderr
    },
  }
}

async function stop(r: RunningProc): Promise<void> {
  if (!r.proc.pid) return
  if (r.proc.exitCode !== null) return
  r.proc.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    if (r.proc.exitCode !== null) return resolve()
    const t = setTimeout(() => {
      try {
        r.proc.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      resolve()
    }, 1500)
    r.proc.once('exit', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

function writeKey(home: string): string {
  const dir = join(home, '.claude', 'channels', 'orchestrator')
  mkdirSync(dir, { recursive: true })
  const key = randomBytes(32).toString('hex')
  const keyPath = join(dir, 'key')
  writeFileSync(keyPath, key, { mode: 0o600 })
  chmodSync(keyPath, 0o600)
  return key
}

function sign(key: string, body: string): string {
  return createHmac('sha256', key).update(body, 'utf8').digest('hex')
}

function writeRegistry(home: string, sessions: Record<string, unknown>): void {
  const dir = join(home, '.claude', 'channels', 'orchestrator')
  mkdirSync(dir, { recursive: true })
  const state = {
    sessions,
    recentlyTerminated: [],
    updatedAt: new Date().toISOString(),
  }
  writeFileSync(join(dir, 'registry.json'), JSON.stringify(state, null, 2))
}

let tempHome: string
let running: RunningProc[] = []

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'api-61-'))
})

afterEach(async () => {
  for (const r of running) {
    await stop(r)
  }
  running = []
  rmSync(tempHome, { recursive: true, force: true })
})

describe('API-61 — POST /admin/reload', () => {
  it('returns 403 when ORCH_ADMIN_KEY env is not set', async () => {
    writeKey(tempHome)
    const port = await pickPort()
    // Note: no ORCH_ADMIN_KEY in env → endpoint disabled
    const r = spawnDaemon({ home: tempHome, port })
    running.push(r)
    await waitForServer(port)

    const res = await fetch(`http://127.0.0.1:${port}/admin/reload`, {
      method: 'POST',
      headers: { 'x-admin-key': 'anything' },
    })
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body).toEqual({ error: 'forbidden' })
  })

  it('returns 403 when x-admin-key does not match ORCH_ADMIN_KEY', async () => {
    writeKey(tempHome)
    const port = await pickPort()
    const r = spawnDaemon({
      home: tempHome,
      port,
      env: { ORCH_ADMIN_KEY: 'correct-key' },
    })
    running.push(r)
    await waitForServer(port)

    const res = await fetch(`http://127.0.0.1:${port}/admin/reload`, {
      method: 'POST',
      headers: { 'x-admin-key': 'wrong-key' },
    })
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body).toEqual({ error: 'forbidden' })
  })

  it('returns 403 when x-admin-key header is missing', async () => {
    writeKey(tempHome)
    const port = await pickPort()
    const r = spawnDaemon({
      home: tempHome,
      port,
      env: { ORCH_ADMIN_KEY: 'correct-key' },
    })
    running.push(r)
    await waitForServer(port)

    const res = await fetch(`http://127.0.0.1:${port}/admin/reload`, {
      method: 'POST',
    })
    expect(res.status).toBe(403)
  })

  it('reloads registry from disk when x-admin-key matches', async () => {
    writeKey(tempHome)
    const port = await pickPort()

    // Seed the registry with one session BEFORE booting the daemon.
    const sid1 = '00000000-0000-0000-0000-aaaaaaaaaaaa'
    writeRegistry(tempHome, {
      [sid1]: {
        sessionId: sid1,
        name: 'pre-boot',
        cwd: '/tmp/x',
        port: 50001,
        pid: 1001,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        lastHeartbeatAt: null,
      },
    })

    const r = spawnDaemon({
      home: tempHome,
      port,
      env: { ORCH_ADMIN_KEY: 'correct-key' },
    })
    running.push(r)
    await waitForServer(port)

    // Daemon booted with 1 session in memory. Now mutate registry.json
    // externally, simulating a watchdog or manual edit.
    const sid2 = '00000000-0000-0000-0000-bbbbbbbbbbbb'
    const sid3 = '00000000-0000-0000-0000-cccccccccccc'
    writeRegistry(tempHome, {
      [sid1]: {
        sessionId: sid1,
        name: 'pre-boot',
        cwd: '/tmp/x',
        port: 50001,
        pid: 1001,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        lastHeartbeatAt: null,
      },
      [sid2]: {
        sessionId: sid2,
        name: 'injected-2',
        cwd: '/tmp/y',
        port: 50002,
        pid: 1002,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        lastHeartbeatAt: null,
      },
      [sid3]: {
        sessionId: sid3,
        name: 'injected-3',
        cwd: '/tmp/z',
        port: 50003,
        pid: 1003,
        startedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        lastHeartbeatAt: null,
      },
    })

    // Trigger reload with valid key.
    const res = await fetch(`http://127.0.0.1:${port}/admin/reload`, {
      method: 'POST',
      headers: { 'x-admin-key': 'correct-key' },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ reloaded: 3 })

    // Verify the in-memory map picked up the new sessions by checking
    // a second reload still reports 3 (idempotent — re-reads same file).
    const res2 = await fetch(`http://127.0.0.1:${port}/admin/reload`, {
      method: 'POST',
      headers: { 'x-admin-key': 'correct-key' },
    })
    expect(res2.status).toBe(200)
    const body2 = await res2.json()
    expect(body2).toEqual({ reloaded: 3 })
  })

  it('admin endpoint does not interfere with normal /webhook signed POSTs', async () => {
    const key = writeKey(tempHome)
    const port = await pickPort()
    const r = spawnDaemon({
      home: tempHome,
      port,
      env: { ORCH_ADMIN_KEY: 'correct-key' },
    })
    running.push(r)
    await waitForServer(port)

    // Round-trip a signed call-home POST — must still work end-to-end.
    const sid = '00000000-0000-0000-0000-dddddddddddd'
    const payload = JSON.stringify({
      event: 'SessionStart',
      sessionId: sid,
      name: 'coexists',
      cwd: '/tmp/coex',
      port: 50099,
      pid: 9999,
      timestamp: new Date().toISOString(),
    })
    const post = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-sig': sign(key, payload),
        'x-sender-id': 'call-home',
      },
      body: payload,
    })
    expect(post.status).toBe(200)
  })
})
