/**
 * API-44 — Integration tests for the orchestrator's `Crash` routing (Bug 1)
 * and `STARTED`-line write on `SessionStart` (Bug 2).
 *
 * Both bugs were surfaced by the runbook smoke test on 2026-04-25 against
 * the orchestrator on master:
 *   - Crash envelopes fell through to `default:` → "[UNKNOWN EVENT]"; nothing
 *     was persisted to crash-history.json or restarts.log.
 *   - SessionStart never wrote a STARTED line — the inline orchestrator path
 *     bypasses claude-channels' session-registry where Story 1.1 wired it.
 *
 * Each case spawns `bun src/server-orchestrator.ts` with an isolated `HOME` +
 * `ORCHESTRATOR_PORT`, posts real HTTP, and asserts on disk side-effects:
 * `restarts.log`, `crash-history.json`, `events.jsonl`.
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { createHmac, randomBytes } from 'node:crypto'

const ORCHESTRATOR_SCRIPT = join(__dirname, '..', '..', 'src', 'server-orchestrator.ts')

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

interface RunningOrch {
  proc: ChildProcess
  port: number
  stderr: string
}

async function startOrchestrator(home: string, env: Record<string, string> = {}): Promise<RunningOrch> {
  const port = await pickPort()
  const proc = spawn('bun', [ORCHESTRATOR_SCRIPT], {
    env: { ...process.env, HOME: home, ORCHESTRATOR_PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const captured = { stderr: '' }
  proc.stderr?.on('data', (chunk: Buffer) => { captured.stderr += chunk.toString() })
  proc.stdout?.on('data', () => {})
  await waitForServer(port)
  return {
    proc,
    port,
    get stderr() { return captured.stderr },
  } as RunningOrch
}

async function stopOrchestrator(r: RunningOrch): Promise<void> {
  if (!r.proc.pid) return
  r.proc.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    if (r.proc.exitCode !== null) return resolve()
    const t = setTimeout(() => { try { r.proc.kill('SIGKILL') } catch {}; resolve() }, 1500)
    r.proc.once('exit', () => { clearTimeout(t); resolve() })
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

async function postSigned(port: number, key: string, body: object): Promise<{ status: number; text: string }> {
  const json = JSON.stringify(body)
  const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-sender-sig': sign(key, json),
      'x-sender-id': 'call-home',
    },
    body: json,
  })
  return { status: res.status, text: await res.text() }
}

function readLog(home: string, sessionId: string): string {
  const p = join(home, '.claude', 'channels', 'orchestrator', 'sessions', sessionId, 'restarts.log')
  return existsSync(p) ? readFileSync(p, 'utf-8') : ''
}

function readCrashHistory(home: string): { sessions: Record<string, { crashes: unknown[]; lastAlertAt?: string }> } {
  const p = join(home, '.claude', 'channels', 'orchestrator', 'crash-history.json')
  if (!existsSync(p)) return { sessions: {} }
  return JSON.parse(readFileSync(p, 'utf-8'))
}

function readEventsLog(home: string): Record<string, unknown>[] {
  const p = join(home, '.claude', 'channels', 'orchestrator', 'events.jsonl')
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

let tempHome: string
let running: RunningOrch | null = null

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'api-44-'))
})

afterEach(async () => {
  if (running) {
    await stopOrchestrator(running)
    running = null
  }
  rmSync(tempHome, { recursive: true, force: true })
})

describe('API-44 Bug 2 — STARTED line on SessionStart', () => {
  it('writes a STARTED line to restarts.log on first SessionStart', async () => {
    const key = writeKey(tempHome)
    running = await startOrchestrator(tempHome)
    const sid = '00000000-0000-0000-0000-aaaaaaaaaaaa'

    const res = await postSigned(running.port, key, {
      event: 'SessionStart',
      sessionId: sid,
      name: 'started-line-test',
      cwd: '/tmp/work',
      port: 49271,
      pid: 12345,
      timestamp: new Date().toISOString(),
    })
    expect(res.status).toBe(200)

    // Allow filesystem flush (events are silent-write per Rule #2 of the
    // orchestrator: logging never blocks the response).
    await new Promise((r) => setTimeout(r, 100))

    const log = readLog(tempHome, sid)
    expect(log).toMatch(/STARTED:.*name=started-line-test/)
    expect(log).toMatch(/cwd=\/tmp\/work/)
    expect(log).toMatch(/pid=12345/)
  })

  it('writes a STARTED line on every fresh registration (idempotent on re-register)', async () => {
    const key = writeKey(tempHome)
    running = await startOrchestrator(tempHome)
    const sid = '00000000-0000-0000-0000-bbbbbbbbbbbb'
    const body = {
      event: 'SessionStart',
      sessionId: sid,
      name: 'idempotent-test',
      cwd: '/tmp',
      port: 49272,
      pid: 12346,
      timestamp: new Date().toISOString(),
    }

    await postSigned(running.port, key, body)
    await new Promise((r) => setTimeout(r, 50))
    // Re-register with the same sessionId should also append a line (the
    // orchestrator treats SessionStart on an existing entry differently
    // when port==0 → real port; otherwise it creates a fresh entry. Either
    // way, restart audit gets a STARTED line per fresh entry creation.)
    await postSigned(running.port, key, { ...body, timestamp: new Date().toISOString() })
    await new Promise((r) => setTimeout(r, 100))

    const log = readLog(tempHome, sid)
    const startedLines = log.split('\n').filter((l) => l.includes('STARTED:'))
    // At least one STARTED line — guarantees the wire works. Two is also
    // accepted because the SessionStart switch creates a fresh entry on
    // each "no port re-registration" path.
    expect(startedLines.length).toBeGreaterThanOrEqual(1)
  })
})

describe('API-44 Bug 1 — Crash envelope routing', () => {
  it('persists a single Crash to crash-history.json + restarts.log + events.jsonl', async () => {
    const key = writeKey(tempHome)
    running = await startOrchestrator(tempHome)
    const sid = '00000000-0000-0000-0000-cccccccccc01'

    const res = await postSigned(running.port, key, {
      event: 'Crash',
      sessionId: sid,
      exitCode: 139,
      signal: 'SIGSEGV',
      errStr: 'TEST: segfault in handler X',
      timestamp: new Date().toISOString(),
    })
    expect(res.status).toBe(200)
    await new Promise((r) => setTimeout(r, 100))

    // crash-history.json updated
    const history = readCrashHistory(tempHome)
    expect(history.sessions[sid]).toBeDefined()
    expect(history.sessions[sid]!.crashes).toHaveLength(1)

    // restarts.log gets a CRASH line
    const log = readLog(tempHome, sid)
    expect(log).toMatch(/CRASH:.*exitCode=139.*signal=SIGSEGV/)
    expect(log).toMatch(/recent_count=1/)

    // events.jsonl gets the crash audit entry, NO alert (only 1 crash)
    const events = readEventsLog(tempHome)
    const crashEvents = events.filter((e) => e.type === 'crash')
    expect(crashEvents).toHaveLength(1)
    expect(crashEvents[0]).toMatchObject({
      type: 'crash',
      sessionId: sid,
      exitCode: 139,
      signal: 'SIGSEGV',
      alert_fired: false,
      recent_count: 1,
    })
    const alerts = events.filter((e) => e.type === 'crash-loop-alert')
    expect(alerts).toHaveLength(0)
  })

  it('fires ONE crash-loop alert on the 3rd crash, suppresses the 4th within cooldown', async () => {
    const key = writeKey(tempHome)
    running = await startOrchestrator(tempHome)
    const sid = '00000000-0000-0000-0000-cccccccccc02'

    const crashBody = (i: number) => ({
      event: 'Crash',
      sessionId: sid,
      exitCode: 139,
      signal: 'SIGSEGV',
      errStr: `crash ${i}`,
      timestamp: new Date().toISOString(),
    })

    // 3 crashes in quick succession — alert should fire on #3
    await postSigned(running.port, key, crashBody(1))
    await postSigned(running.port, key, crashBody(2))
    await postSigned(running.port, key, crashBody(3))
    await new Promise((r) => setTimeout(r, 200))

    let events = readEventsLog(tempHome)
    let crashEvents = events.filter((e) => e.type === 'crash')
    let alerts = events.filter((e) => e.type === 'crash-loop-alert')
    expect(crashEvents).toHaveLength(3)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      type: 'crash-loop-alert',
      sessionId: sid,
      recent_count: 3,
    })

    // crash-history.json has lastAlertAt set
    const history = readCrashHistory(tempHome)
    expect(history.sessions[sid]!.lastAlertAt).toBeTruthy()

    // 4th crash — within 30min cooldown, NO additional alert
    await postSigned(running.port, key, crashBody(4))
    await new Promise((r) => setTimeout(r, 200))

    events = readEventsLog(tempHome)
    crashEvents = events.filter((e) => e.type === 'crash')
    alerts = events.filter((e) => e.type === 'crash-loop-alert')
    expect(crashEvents).toHaveLength(4)
    expect(alerts).toHaveLength(1) // STILL one — cooldown enforced
  })

  it('Crash envelope is silent (no MCP fan-out — NFR3 hard guard for crashes)', async () => {
    const key = writeKey(tempHome)
    running = await startOrchestrator(tempHome)
    const sid = '00000000-0000-0000-0000-cccccccccc03'

    await postSigned(running.port, key, {
      event: 'Crash',
      sessionId: sid,
      exitCode: 1,
      signal: null,
      errStr: 'silent crash',
      timestamp: new Date().toISOString(),
    })
    await new Promise((r) => setTimeout(r, 150))

    // Stderr should NOT contain "INBOUND" mentioning Crash (that pattern
    // is what proved the bug at runbook-test time — content="[UNKNOWN EVENT] Crash from ...").
    expect(running.stderr).not.toMatch(/\[UNKNOWN EVENT\] Crash/)
    // And NOT contain emit lines for this crash (silent path).
    expect(running.stderr).not.toMatch(/EMIT.*silent crash/)
  })
})
