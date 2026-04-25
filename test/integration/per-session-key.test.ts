/**
 * Integration tests for per-session webhook key generation (Story 2.1, Task 7
 * / AC #5 + AC #6).
 *
 * Spawns `bun src/server-session-webhook.ts` with an isolated `HOME`,
 * waits for the discovery file to appear, then asserts:
 *   1. the per-session key file exists at `<HOME>/.claude/channels/session-webhook-<port>/key`
 *      with mode 0o600 and length 64 hex chars
 *   2. an unsigned POST to that webhook returns 401
 *   3. a signed POST returns 200
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  statSync,
  existsSync,
  readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHmac } from 'node:crypto'

const SESSION_WEBHOOK_SCRIPT = join(
  __dirname,
  '..',
  '..',
  'src',
  'server-session-webhook.ts',
)

interface RunningSessionWebhook {
  proc: ChildProcess
  port: number
  keyPath: string
  stderr: string
}

async function waitForDiscovery(home: string, timeoutMs = 8000): Promise<{ port: number; keyPath: string }> {
  const discoveryDir = join(home, '.claude', 'channels', 'session-ports')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(discoveryDir)) {
      const files = readdirSync(discoveryDir).filter((f) => f.endsWith('.json'))
      if (files.length > 0) {
        const raw = readFileSync(join(discoveryDir, files[0]!), 'utf-8')
        const parsed = JSON.parse(raw) as { port?: number }
        if (parsed.port) {
          const keyPath = join(home, '.claude', 'channels', `session-webhook-${parsed.port}`, 'key')
          if (existsSync(keyPath)) {
            return { port: parsed.port, keyPath }
          }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Discovery file did not appear under ${discoveryDir} within ${timeoutMs}ms`)
}

async function waitForServer(port: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/webhook`, { method: 'GET' })
      if (res.status === 405) return
      if (res.status > 0) return
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  throw new Error(`server on port ${port} never came up`)
}

async function startSessionWebhook(home: string): Promise<RunningSessionWebhook> {
  const proc = spawn('bun', [SESSION_WEBHOOK_SCRIPT], {
    env: { ...process.env, HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const captured = { stderr: '' }
  proc.stderr?.on('data', (c: Buffer) => (captured.stderr += c.toString()))
  proc.stdout?.on('data', () => {})

  const { port, keyPath } = await waitForDiscovery(home)
  await waitForServer(port)
  return {
    proc,
    port,
    keyPath,
    get stderr() {
      return captured.stderr
    },
  } as RunningSessionWebhook
}

async function stopSessionWebhook(running: RunningSessionWebhook): Promise<void> {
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

describe('Per-session webhook HMAC key (Story 2.1)', () => {
  let tempHome: string
  let running: RunningSessionWebhook | null = null

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'per-session-key-'))
  })

  afterEach(async () => {
    if (running) {
      await stopSessionWebhook(running)
      running = null
    }
    rmSync(tempHome, { recursive: true, force: true })
  })

  it('writes a 32-byte hex key file with mode 0o600 on startup', async () => {
    running = await startSessionWebhook(tempHome)
    expect(existsSync(running.keyPath)).toBe(true)

    const stat = statSync(running.keyPath)
    const mode = stat.mode & 0o777
    expect(mode).toBe(0o600)

    const contents = readFileSync(running.keyPath, 'utf-8').trim()
    expect(contents).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects unsigned POST with 401 once the key file exists', async () => {
    running = await startSessionWebhook(tempHome)
    const res = await fetch(`http://127.0.0.1:${running.port}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    })
    expect(res.status).toBe(401)
    expect(await res.text()).toBe('unsigned request rejected')
  })

  it('accepts signed POST with 200 ok', async () => {
    running = await startSessionWebhook(tempHome)
    const key = readFileSync(running.keyPath, 'utf-8').trim()
    const body = JSON.stringify({ instruction: 'hello from orchestrator' })
    const sig = createHmac('sha256', key).update(body, 'utf8').digest('hex')
    const res = await fetch(`http://127.0.0.1:${running.port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-sig': sig,
      },
      body,
    })
    expect(res.status).toBe(200)
  })
})
