/**
 * Unit-level test for the RESILIENT_CHANNEL_REQUIRE_AUTH=1 fail-closed boot
 * guard (Story 2.1, Task 9 / AC #7).
 *
 * Spawns server-orchestrator.ts as a subprocess with HOME pointing to an
 * isolated tempdir (no key file written). Asserts the process exits with
 * code 2 and emits the expected FATAL message to stderr.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'

const ORCHESTRATOR_SCRIPT = join(
  __dirname,
  '..',
  '..',
  'src',
  'server-orchestrator.ts',
)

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

let tempHome: string

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'strict-mode-'))
})

afterEach(() => {
  rmSync(tempHome, { recursive: true, force: true })
})

describe('RESILIENT_CHANNEL_REQUIRE_AUTH boot guard', () => {
  it('exits with code 2 and writes FATAL to stderr when no key file exists', async () => {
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
    expect(stderr).toMatch(/no key file at .+\/\.claude\/channels\/orchestrator\/key/)
    expect(stderr).toMatch(/aborting/)
  })
})
