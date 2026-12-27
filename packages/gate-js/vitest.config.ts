import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['../../tools/scripts/windows-home.setup.mjs'],
    include: ['src/**/__tests__/**/*.test.ts'],
    // Several tests start a gate seven times or more, which can take 5 s on a busy Windows machine.
    testTimeout: 15_000,
  },
})
