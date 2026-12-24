import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['../../tools/scripts/windows-home.setup.mjs'],
    include: ['src/**/__tests__/**/*.test.ts'],
  },
})
