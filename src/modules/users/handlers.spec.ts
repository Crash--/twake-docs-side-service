import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Sql } from '../../db.ts'
import { MalformedEventError } from '../../events/envelope.ts'
import { FakeDocs } from '../../product/fake.ts'
import { ENSURE, FakeCommands, type EnsureCommand } from '../../stack/commands.ts'
import { closeTestDb, silentLogger, testDb } from '../../testing/db.ts'
import { createEntryPoints } from '../pointers/entrypoints.ts'
import { buildLanguageMapper, handleSettingsUpdated } from '../settings/handlers.ts'
import { findUserBySub, handleUserCreated } from './handlers.ts'

const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service' }

describe('user.created', () => {
  let sql: Sql
  let docs: FakeDocs
  let commands: FakeCommands
  beforeEach(async () => {
    sql = await testDb()
    docs = new FakeDocs()
    commands = new FakeCommands()
  })
  afterAll(closeTestDb)

  const handle = () =>
    handleUserCreated({
      sql,
      docs,
      entryPoints: createEntryPoints({ sql, docs, commands, options, logger: silentLogger })
    })

  it('keeps the instance, creates the user in Docs ahead of login, and writes their pointers (I2, U1)', async () => {
    // carol was invited on A before having an account: the fake converts the
    // invitation by giving her an access when she is created
    docs.addUser('alice', 'alice@example.com')
    docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    docs.ensureUser = async (user) => {
      docs.users.set(user.sub, { email: user.email })
      docs.docs.get('A')!.accesses.set(user.sub, 'editor')
      docs.calls.push(`ensureUser:${user.sub}`)
      return { id: user.sub, created: true }
    }
    await handle()({
      source: 'amqp',
      id: 'm1',
      type: 'user.created',
      payload: { twakeId: 'carol', internalEmail: 'carol@example.com', workplaceFqdn: 'carol.example', organizationId: 'acme' }
    })
    expect(await findUserBySub(sql, 'carol')).toMatchObject({ email: 'carol@example.com', instance: 'carol.example', org_id: 'acme' })
    expect(docs.calls).toContain('ensureUser:carol')
    const sent = commands.ofType(ENSURE) as EnsureCommand[]
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ instance: 'carol.example', externalId: 'A', role: 'editor', folder: 'Docs' })
  })

  it('refuses a message without instance', async () => {
    await expect(
      handle()({ source: 'amqp', id: 'm2', type: 'user.created', payload: { twakeId: 'x', internalEmail: 'x@example.com' } })
    ).rejects.toThrow(MalformedEventError)
  })
})

describe('user.settings.updated', () => {
  it('maps the language and writes language and timezone (K1, K2, K10)', async () => {
    const docs = new FakeDocs()
    docs.addUser('alice', 'alice@example.com')
    const handle = handleSettingsUpdated({ docs, mapLanguage: buildLanguageMapper({}) })
    await handle({
      source: 'amqp',
      id: 'm1',
      type: 'user.settings.updated',
      payload: { timestamp: 1, payload: { email: 'alice@example.com', language: 'fr', timezone: 'Europe/Paris' } }
    })
    expect(docs.users.get('alice')).toMatchObject({ language: 'fr-fr', timezone: 'Europe/Paris' })
    // A language Docs does not have: ignored, the rest applies (K3)
    await handle({
      source: 'amqp',
      id: 'm2',
      type: 'user.settings.updated',
      payload: { payload: { email: 'alice@example.com', language: 'vi', timezone: 'Asia/Saigon' } }
    })
    expect(docs.users.get('alice')).toMatchObject({ language: 'fr-fr', timezone: 'Asia/Saigon' })
  })

  it('maps regional codes and overrides', () => {
    const map = buildLanguageMapper({ vi: 'en-us' })
    expect(map('fr-FR')).toBe('fr-fr')
    expect(map('vi')).toBe('en-us')
    expect(map('xx')).toBeNull()
    expect(map(null)).toBeNull()
  })
})
