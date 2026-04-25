// Lifted from cortextos/src/bus/message.ts:14-44 (loadSigningKey / hmacSign / hmacVerify)
// — see docs/research/cortextos-vs-resilient-channel/ARCHITECTURE-SEVEN-STEALS.md §"Steal 2"
/**
 * HMAC-SHA256 primitives for signed webhook authentication.
 *
 * Symmetric-key auth only. Header name is `x-sender-sig`, value is the hex
 * digest of `hmac-sha256(key, body)`. Key file is mode 0o600.
 *
 * Default behaviour is opt-in via key-file presence:
 *   - key file absent  → callers warn-and-accept (no verification)
 *   - key file present → callers verify and 401 on mismatch
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'

const HEX_RE = /^[0-9a-fA-F]+$/

/**
 * Synchronously load the symmetric key from disk.
 *
 * Returns the trimmed file contents (hex string) or `null` if the file does
 * not exist. Logs a stderr warning when the file mode is laxer than 0o600.
 * Any other error (permission denied, unreadable, etc.) is rethrown.
 */
export function loadKey(path: string): string | null {
  let raw: string
  try {
    raw = readFileSync(path, 'utf-8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    throw err
  }

  const mode = statSync(path).mode & 0o777
  if (mode > 0o600) {
    const octal = mode.toString(8).padStart(3, '0')
    console.error(
      `[hmac] WARNING: key file ${path} has lax permissions (mode 0${octal}); recommend chmod 600`,
    )
  }

  return raw.trim()
}

/**
 * Compute the hex HMAC-SHA256 of `body` under `key`. UTF-8 byte-equivalent to
 * `openssl dgst -sha256 -hmac "$key" -hex` over the same body bytes.
 */
export function sign(key: string, body: string): string {
  return createHmac('sha256', key).update(body, 'utf8').digest('hex')
}

/**
 * Constant-time compare an incoming signature against the expected HMAC.
 *
 * Returns `false` (never throws) when:
 *   - `sig` is not a string
 *   - `sig.length !== expected.length`
 *   - `sig` is not valid hex
 */
export function verify(key: string, body: string, sig: string): boolean {
  if (typeof sig !== 'string') return false
  const expected = sign(key, body)
  if (sig.length !== expected.length) return false
  if (!HEX_RE.test(sig)) return false
  // Buffers are guaranteed equal-length and valid hex from the guards above —
  // timingSafeEqual cannot throw at this point.
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'))
}
