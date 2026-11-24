import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.spec.ts'],
    // The tests share one Postgres (DATABASE_URL): one file at a time
    fileParallelism: false,
    testTimeout: 20_000
  }
})
