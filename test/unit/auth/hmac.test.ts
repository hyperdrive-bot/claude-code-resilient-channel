/**
 * Unit tests for src/auth/hmac.ts (Story 2.1, Task 8 / AC #8).
 *
 * Coverage gate: ≥80% statements + branches on src/auth/hmac.ts.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execSync } from 'node:child_process'

import { sign, verify, loadKey } from '../../../src/auth/hmac.js'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'hmac-unit-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('sign(key, body)', () => {
  it('matches `openssl dgst -sha256 -hmac` for an empty body', () => {
    const key = 'test-key-123'
    const body = ''
    const expected = execSync(`printf '%s' '' | openssl dgst -sha256 -hmac '${key}' -hex | awk '{print $NF}'`)
      .toString()
      .trim()
    expect(sign(key, body)).toBe(expected)
  })

  it('matches `openssl dgst -sha256 -hmac` for an ASCII body', () => {
    const key = 'another-key'
    const body = '{"event":"SessionStart","sessionId":"abc"}'
    const expected = execSync(
      `printf '%s' '${body.replace(/'/g, "'\\''")}' | openssl dgst -sha256 -hmac '${key}' -hex | awk '{print $NF}'`,
    )
      .toString()
      .trim()
    expect(sign(key, body)).toBe(expected)
  })

  it('matches `openssl dgst -sha256 -hmac` for a UTF-8 multi-byte body', () => {
    const key = 'utf8-key'
    const body = 'hello 世界 🌍 émoji'
    const expected = execSync(
      `printf '%s' '${body.replace(/'/g, "'\\''")}' | openssl dgst -sha256 -hmac '${key}' -hex | awk '{print $NF}'`,
    )
      .toString()
      .trim()
    expect(sign(key, body)).toBe(expected)
  })
})

describe('verify(key, body, sig)', () => {
  it('returns true when sig matches sign(key, body)', () => {
    const key = 'k'
    const body = 'hello'
    expect(verify(key, body, sign(key, body))).toBe(true)
  })

  it('returns false (does not throw) on a wrong-but-valid-hex signature', () => {
    const key = 'k'
    const body = 'hello'
    // 64 hex chars (matches SHA-256 length) but wrong value
    const wrong = 'a'.repeat(64)
    expect(verify(key, body, wrong)).toBe(false)
  })

  it('returns false on non-hex input', () => {
    expect(verify('k', 'hello', 'not-hex-zzz')).toBe(false)
  })

  it('returns false on empty signature', () => {
    expect(verify('k', 'hello', '')).toBe(false)
  })

  it('returns false on signature with the wrong length', () => {
    expect(verify('k', 'hello', 'deadbeef')).toBe(false)
  })

  it('treats null/undefined sig as invalid (cast)', () => {
    // verify is typed as (key, body, sig: string), but real-world callers pass
    // `header ?? ''` — confirm we tolerate the empty string path explicitly.
    expect(verify('k', 'hello', undefined as unknown as string)).toBe(false)
  })
})

describe('loadKey(path)', () => {
  it('returns null when the file does not exist', () => {
    expect(loadKey(join(tempDir, 'no-such-file'))).toBeNull()
  })

  it('returns the trimmed content when the file exists', () => {
    const p = join(tempDir, 'key')
    writeFileSync(p, '  hex-content  \n', { mode: 0o600 })
    expect(loadKey(p)).toBe('hex-content')
  })

  it('emits a stderr warning when the file mode is laxer than 0600', () => {
    const p = join(tempDir, 'lax-key')
    writeFileSync(p, 'hex', { mode: 0o600 })
    chmodSync(p, 0o644)
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      loadKey(p)
      const calls = stderrSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(calls).toMatch(/lax permissions/)
    } finally {
      stderrSpy.mockRestore()
    }
  })

  it('does NOT emit a warning when the file mode is exactly 0600', () => {
    const p = join(tempDir, 'tight-key')
    writeFileSync(p, 'hex', { mode: 0o600 })
    chmodSync(p, 0o600)
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      loadKey(p)
      const calls = stderrSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(calls).not.toMatch(/lax permissions/)
    } finally {
      stderrSpy.mockRestore()
    }
  })
})
