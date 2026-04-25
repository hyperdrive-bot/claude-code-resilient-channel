/**
 * Integration tests for the orchestrator's HMAC wire layer (Story 2.1, Task 7 / AC #9).
 *
 * Each case spawns `bun src/server-orchestrator.ts` as a subprocess with an
 * isolated `HOME` and `ORCHESTRATOR_PORT`, then issues real HTTP POSTs and
 * asserts response status + body. stderr is captured via the spawn's
 * `'pipe'` handle for the warn-once assertion.
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { createHmac, randomBytes } from 'node:crypto'

const ORCHESTRATOR_SCRIPT = join(
  __dirname,
  '..',
  '..',
  'src',
  'server-orchestrator.ts',
)

// ── helpers ──────────────────────────────────────────────────────────────────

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
  let lastErr: unknown = null
  while (Date.now() < deadline) {
    try {
      // GET on the orchestrator returns 405 — proves the server is listening.
      const res = await fetch(`http://127.0.0.1:${port}/webhook`, { method: 'GET' })
      if (res.status === 405) return
      // 200/400 means it accepted somehow — also proves listening.
      if (res.status > 0) return
    } catch (err) {
      lastErr = err
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  throw new Error(`server on port ${port} never came up: ${String(lastErr)}`)
}

interface RunningOrch {
  proc: ChildProcess
  port: number
  stderr: string
}

async function startOrchestrator(opts: {
  home: string
  env?: Record<string, string>
}): Promise<RunningOrch> {
  const port = await pickPort()
  const env = {
    ...process.env,
    HOME: opts.home,
    ORCHESTRATOR_PORT: String(port),
    ...(opts.env ?? {}),
  }

  const proc = spawn('bun', [ORCHESTRATOR_SCRIPT], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const captured = { stderr: '' }
  proc.stderr?.on('data', (chunk: Buffer) => {
    captured.stderr += chunk.toString()
  })
  // swallow stdout (MCP framing)
  proc.stdout?.on('data', () => {})

  await waitForServer(port)
  return {
    proc,
    port,
    get stderr() {
      return captured.stderr
    },
  } as RunningOrch
}

async function stopOrchestrator(running: RunningOrch): Promise<void> {
  if (!running.proc.pid) return
  running.proc.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    if (running.proc.exitCode !== null) return resolve()
    const t = setTimeout(() => {
      try { running.proc.kill('SIGKILL') } catch {}
      resolve()
    }, 1500)
    running.proc.once('exit', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

function writeOrchKey(home: string): string {
  const dir = join(home, '.claude', 'channels', 'orchestrator')
  mkdirSync(dir, { recursive: true })
  const key = randomBytes(32).toString('hex')
  const keyPath = join(dir, 'key')
  writeFileSync(keyPath, key, { mode: 0o600 })
  chmodSync(keyPath, 0o600)
  return key
}

function callHomeBody(): string {
  return JSON.stringify({
    event: 'SessionStart',
    sessionId: '00000000-0000-0000-0000-000000000001',
    name: 'hmac-flow-test',
    cwd: '/tmp',
    port: 1234,
    timestamp: new Date().toISOString(),
  })
}

function hmacHex(key: string, body: string): string {
  return createHmac('sha256', key).update(body, 'utf8').digest('hex')
}

// ── tests ────────────────────────────────────────────────────────────────────

let tempHome: string
let running: RunningOrch | null = null

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'hmac-flow-'))
})

afterEach(async () => {
  if (running) {
    await stopOrchestrator(running)
    running = null
  }
  rmSync(tempHome, { recursive: true, force: true })
})

describe('HMAC orchestrator wire flow (Story 2.1)', () => {
  it('signed POST with key file present → 200 ok', async () => {
    const key = writeOrchKey(tempHome)
    running = await startOrchestrator({ home: tempHome })
    const body = callHomeBody()
    const sig = hmacHex(key, body)
    const res = await fetch(`http://127.0.0.1:${running.port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-sig': sig,
        'x-sender-id': 'call-home',
      },
      body,
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
  })

  it('unsigned POST with key file present → 401 unsigned request rejected', async () => {
    writeOrchKey(tempHome)
    running = await startOrchestrator({ home: tempHome })
    const res = await fetch(`http://127.0.0.1:${running.port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-id': 'call-home',
      },
      body: callHomeBody(),
    })
    expect(res.status).toBe(401)
    expect(await res.text()).toBe('unsigned request rejected')
  })

  it('signed POST with no key file → 200 ok', async () => {
    // No key file written.
    running = await startOrchestrator({ home: tempHome })
    const res = await fetch(`http://127.0.0.1:${running.port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-sig': 'a'.repeat(64),
        'x-sender-id': 'call-home',
      },
      body: callHomeBody(),
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
  })

  it('unsigned POST with no key file → 200 ok + exactly one stderr warning', async () => {
    running = await startOrchestrator({ home: tempHome })
    // POST 3 times unsigned
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`http://127.0.0.1:${running.port}/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-sender-id': 'call-home',
        },
        body: callHomeBody(),
      })
      expect(res.status).toBe(200)
    }
    // Allow stderr buffer to flush
    await new Promise((r) => setTimeout(r, 200))
    const matches = running.stderr.match(/\[orchestrator-webhook\] WARNING: no key file/g) ?? []
    expect(matches.length).toBe(1)
  })

  it('wrong-signature POST with key file present → 401 invalid signature', async () => {
    writeOrchKey(tempHome)
    running = await startOrchestrator({ home: tempHome })
    const res = await fetch(`http://127.0.0.1:${running.port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-sig': 'deadbeef'.repeat(8), // 64 hex chars, wrong value
        'x-sender-id': 'call-home',
      },
      body: callHomeBody(),
    })
    expect(res.status).toBe(401)
    expect(await res.text()).toBe('invalid signature')
  })
})

describe('Strict mode (RESILIENT_CHANNEL_REQUIRE_AUTH=1)', () => {
  it('exits with code 2 when no key file exists', async () => {
    const port = await pickPort()
    const proc = spawn('bun', [ORCHESTRATOR_SCRIPT], {
      env: {
        ...process.env,
        HOME: tempHome,
        ORCHESTRATOR_PORT: String(port),
        RESILIENT_CHANNEL_REQUIRE_AUTH: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    proc.stderr?.on('data', (c: Buffer) => (stderr += c.toString()))
    proc.stdout?.on('data', () => {})
    const exitCode: number = await new Promise((resolve) => {
      proc.once('exit', (code) => resolve(typeof code === 'number' ? code : -1))
    })
    expect(exitCode).toBe(2)
    expect(stderr).toMatch(/FATAL: RESILIENT_CHANNEL_REQUIRE_AUTH=1/)
    expect(stderr).toMatch(/no key file at .*\.claude\/channels\/orchestrator\/key/)
  })

  it('boots normally when the key file exists, even with strict mode on', async () => {
    writeOrchKey(tempHome)
    running = await startOrchestrator({
      home: tempHome,
      env: { RESILIENT_CHANNEL_REQUIRE_AUTH: '1' },
    })
    // Sanity: GET returns 405, server is alive.
    const res = await fetch(`http://127.0.0.1:${running.port}/webhook`, { method: 'GET' })
    expect(res.status).toBe(405)
  })
})
