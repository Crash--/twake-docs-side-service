import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Sql } from '../db.ts'
import { closeTestDb, silentLogger, testDb } from '../testing/db.ts'
import { MalformedEventError, parseIncoming } from './envelope.ts'
import { createRouter } from './router.ts'

const event = (id: string, type = 'com.twake.docs.document.created.v1') => ({
  specversion: '1.0',
  id,
  source: 'twake://docs',
  type,
  time: '2026-11-24T10:00:00Z',
  twakeactor: 'alice',
  data: { id: 'A' }
})

describe('parseIncoming', () => {
  it('reads a CloudEvent', () => {
    const parsed = parseIncoming(event('e1'), { exchange: 'activity', routingKey: 'x' })
    expect(parsed).toMatchObject({ source: 'twake://docs', id: 'e1', actor: 'alice', payload: { id: 'A' } })
  })
  it('reads a platform message by its message id and routing key', () => {
    const parsed = parseIncoming({ twakeId: 'bob' }, { exchange: 'auth', routingKey: 'user.created', messageId: 'm1' })
    expect(parsed).toMatchObject({ source: 'amqp', id: 'm1', type: 'user.created' })
  })
  it('refuses a platform message without id', () => {
    expect(() => parseIncoming({}, { exchange: 'auth', routingKey: 'user.created' })).toThrow(MalformedEventError)
  })
})

describe('router', () => {
  let sql: Sql
  beforeEach(async () => {
    sql = await testDb()
  })
  afterAll(closeTestDb)

  it('runs a handler once per event, and tells the outcome', async () => {
    const seen: string[] = []
    const outcomes: string[] = []
    const router = createRouter(
      sql,
      { 'com.twake.docs.document.created.v1': async (e) => void seen.push(e.id) },
      silentLogger,
      (_type, outcome) => void outcomes.push(outcome)
    )
    const props = { exchange: 'activity', routingKey: 'com.twake.docs.document.created.v1' }
    expect(await router.handle(event('e1'), props)).toBe('handled')
    expect(await router.handle(event('e1'), props)).toBe('duplicate')
    expect(await router.handle(event('e2', 'com.twake.docs.unknown.v1'), props)).toBe('unrouted')
    expect(seen).toEqual(['e1'])
    expect(outcomes).toEqual(['handled', 'duplicate', 'unrouted'])
  })

  it('lets a failed event be retried, and drops a malformed one', async () => {
    let attempts = 0
    const router = createRouter(
      sql,
      {
        'com.twake.docs.document.created.v1': async () => {
          attempts++
          if (attempts === 1) throw new Error('Docs down')
        },
        'com.twake.docs.access.created.v1': async () => {
          throw new MalformedEventError('no sub')
        }
      },
      silentLogger
    )
    const props = { exchange: 'activity', routingKey: 'x' }
    await expect(router.handle(event('e1'), props)).rejects.toThrow('Docs down')
    expect(await router.handle(event('e1'), props)).toBe('handled')
    expect(attempts).toBe(2)
    expect(await router.handle(event('e3', 'com.twake.docs.access.created.v1'), props)).toBe('dropped')
    // A dropped event is not in the inbox: a corrected redelivery would run
    const rows = await sql`select id from inbox`
    expect(rows.map((r) => r.id)).toEqual(['e1'])
  })
})
