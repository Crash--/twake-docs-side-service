import pino from 'pino'
import { connect, migrate, truncateAll, type Sql } from '../db.ts'

/** The test database: DATABASE_URL, or the Postgres of docker-compose.test.yml. */
export const testDatabaseUrl =
  process.env.DATABASE_URL ?? 'postgres://postgres:test@127.0.0.1:4668/sideservice'

export const silentLogger = pino({ level: 'silent' })

let shared: Sql | null = null

export const testDb = async (): Promise<Sql> => {
  if (!shared) {
    shared = connect(testDatabaseUrl)
    await migrate(shared)
  }
  await truncateAll(shared)
  return shared
}

export const closeTestDb = async () => {
  if (shared) await shared.end({ timeout: 2 })
  shared = null
}
