import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['__tests__/**/*.test.ts'],
    setupFiles: ['../../tools/scripts/windows-home.setup.mjs', '__tests__/isolateHome.ts'],
    testTimeout: 15_000,
    hookTimeout: 30_000,
  },
})
