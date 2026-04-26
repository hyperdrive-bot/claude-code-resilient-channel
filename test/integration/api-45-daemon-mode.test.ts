/**
 * API-45 — Integration tests for the daemon-only orchestrator entrypoint.
 *
 * Asserts the new `server-orchestrator-daemon.ts`:
 *   1. Serves call-home events on port 8799 without any MCP stdio dependency
 *   2. Yields gracefully (exit 0) when a healthy peer is already on the port
 *      — INVERSE of the MCP-mode "kill zombies" behaviour
 *   3. Persists registry / restarts.log / crash-history identically to MCP-mode
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  existsSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { createHmac, randomBytes } from 'node:crypto'

const DAEMON_SCRIPT = join(__dirname, '..', '..', 'src', 'server-orchestrator-daemon.ts')
const MCP_SCRIPT = join(__dirname, '..', '..', 'src', 'server-orchestrator.ts')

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
  exitCodeWhenSettled: () => Promise<number | null>
}

function spawnDaemon(opts: {
  home: string
  port: number
  env?: Record<string, string>
  script?: string
}): RunningProc {
  const env = {
    ...process.env,
    HOME: opts.home,
    ORCHESTRATOR_PORT: String(opts.port),
    ...(opts.env ?? {}),
  }
  const proc = spawn('bun', [opts.script ?? DAEMON_SCRIPT], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const captured = { stderr: '' }
  proc.stderr?.on('data', (chunk: Buffer) => {
    captured.stderr += chunk.toString()
  })
  proc.stdout?.on('data', () => {})

  let exitCode: number | null = null
  proc.once('exit', (code) => {
    exitCode = code
  })

  return {
    proc,
    port: opts.port,
    get stderr() {
      return captured.stderr
    },
    exitCodeWhenSettled: () =>
      new Promise<number | null>((resolve) => {
        if (exitCode !== null) return resolve(exitCode)
        proc.once('exit', (code) => resolve(code))
      }),
  } as RunningProc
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

async function postSigned(
  port: number,
  key: string,
  body: object,
): Promise<{ status: number; text: string }> {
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

let tempHome: string
let running: RunningProc[] = []

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'api-45-'))
})

afterEach(async () => {
  for (const r of running) {
    await stop(r)
  }
  running = []
  rmSync(tempHome, { recursive: true, force: true })
})

describe('API-45 — daemon-only entrypoint', () => {
  it('serves call-home events on port 8799 without MCP stdio', async () => {
    const key = writeKey(tempHome)
    const port = await pickPort()
    const r = spawnDaemon({ home: tempHome, port })
    running.push(r)
    await waitForServer(port)

    const sid = '00000000-0000-0000-0000-aaaaaaaaaaaa'
    const res = await postSigned(port, key, {
      event: 'SessionStart',
      sessionId: sid,
      name: 'daemon-test',
      cwd: '/tmp/x',
      port: 49271,
      pid: 100,
      timestamp: new Date().toISOString(),
    })
    expect(res.status).toBe(200)

    // Allow filesystem flush.
    await new Promise((r) => setTimeout(r, 100))

    // STARTED line landed in restarts.log
    const log = readFileSync(
      join(tempHome, '.claude', 'channels', 'orchestrator', 'sessions', sid, 'restarts.log'),
      'utf-8',
    )
    expect(log).toMatch(/STARTED:.*name=daemon-test/)

    // Registry has the session
    const reg = JSON.parse(
      readFileSync(
        join(tempHome, '.claude', 'channels', 'orchestrator', 'registry.json'),
        'utf-8',
      ),
    )
    expect(reg.sessions[sid]).toBeDefined()

    // Daemon's stderr does NOT contain the legacy "Killed zombie process" line
    expect(r.stderr).not.toMatch(/Killed zombie process/)
    // Daemon's stderr DOES contain its own boot banner
    expect(r.stderr).toMatch(/orchestrator-daemon.*Starting on port/)
  })

  it('yields (exit 0) when a healthy peer is already on the port', async () => {
    const key = writeKey(tempHome)
    const port = await pickPort()

    // First daemon takes the port
    const first = spawnDaemon({ home: tempHome, port })
    running.push(first)
    await waitForServer(port)

    // Second daemon attempts to start on the same port — should detect the
    // healthy peer and exit cleanly with code 0.
    const second = spawnDaemon({ home: tempHome, port })
    running.push(second)
    const exitCode = await Promise.race([
      second.exitCodeWhenSettled(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ])

    expect(exitCode).toBe(0)
    expect(second.stderr).toMatch(/Healthy peer already serving/)

    // First daemon must STILL be listening — peer detection didn't kill it.
    const res = await fetch(`http://127.0.0.1:${port}/webhook`, { method: 'GET' })
    expect(res.status).toBe(405) // POST only

    // Use the key just to round-trip a signed POST and confirm the first
    // is genuinely still serving (not zombie).
    const sid = '00000000-0000-0000-0000-bbbbbbbbbbbb'
    const post = await postSigned(port, key, {
      event: 'SessionStart',
      sessionId: sid,
      name: 'still-alive',
      cwd: '/tmp',
      port: 49272,
      pid: 200,
      timestamp: new Date().toISOString(),
    })
    expect(post.status).toBe(200)
  })

  it('persists Crash events identically to MCP-mode (shape + alert + audit)', async () => {
    const key = writeKey(tempHome)
    const port = await pickPort()
    const r = spawnDaemon({ home: tempHome, port })
    running.push(r)
    await waitForServer(port)

    const sid = '00000000-0000-0000-0000-cccccccccccc'
    for (let i = 1; i <= 3; i++) {
      await postSigned(port, key, {
        event: 'Crash',
        sessionId: sid,
        exitCode: 139,
        signal: 'SIGSEGV',
        errStr: `daemon-mode crash ${i}`,
        classification: 'unexpected',
        timestamp: new Date().toISOString(),
      })
    }
    await new Promise((r) => setTimeout(r, 200))

    // crash-history.json — same canonical shape as MCP-mode emits
    const ch = JSON.parse(
      readFileSync(
        join(tempHome, '.claude', 'channels', 'orchestrator', 'crash-history.json'),
        'utf-8',
      ),
    )
    expect(ch.sessions[sid].crashes).toHaveLength(3)
    expect(ch.sessions[sid].crashes[0].classification).toBe('unexpected')
    expect(typeof ch.sessions[sid].crashes[0].ts).toBe('number')
    expect(ch.sessions[sid].lastAlertAt).toBeTruthy()

    // restarts.log — 3 CRASH lines
    const log = readFileSync(
      join(tempHome, '.claude', 'channels', 'orchestrator', 'sessions', sid, 'restarts.log'),
      'utf-8',
    )
    const crashLines = log.split('\n').filter((l) => l.includes('CRASH:'))
    expect(crashLines).toHaveLength(3)

    // events.jsonl — alert fired exactly once
    const events = readFileSync(
      join(tempHome, '.claude', 'channels', 'orchestrator', 'events.jsonl'),
      'utf-8',
    )
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    const alerts = events.filter((e) => e.type === 'crash-loop-alert')
    expect(alerts).toHaveLength(1)
  })
})
