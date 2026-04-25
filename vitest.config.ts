import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

/**
 * Vitest config for resilient-channel.
 *
 * Story 3.1 needs cross-package imports of `pending-approvals.ts` and
 * `envelope/types.ts` from `@hyperdrive.bot/claude-channels`. Both packages
 * use `.js` import suffixes (NodeNext convention) but vitest's resolver
 * needs help mapping those to the actual `.ts` source files in the sibling
 * package. The alias below covers the relative-path forms used by
 * `server-orchestrator.ts` and the integration test.
 */
export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^(.*)\/cli\/claude-channels\/(.+)\.js$/,
        replacement: resolve(__dirname, '../../../cli/claude-channels') + '/$2.ts',
      },
    ],
  },
})
