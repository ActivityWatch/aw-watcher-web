import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: [
      'tests/consent.test.ts',
      'tests/browser-fork.test.ts',
      'tests/popup-settings.test.ts',
      'tests/connection-hint.test.ts',
      'tests/server-url.test.ts',
    ],
  },
})
