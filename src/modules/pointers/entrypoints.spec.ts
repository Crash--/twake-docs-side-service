import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Sql } from '../../db.ts'
import { FakeDocs } from '../../product/fake.ts'
import { ENSURE, FakeCommands, REMOVE, type EnsureCommand, type FileCommand } from '../../stack/commands.ts'
import { closeTestDb, silentLogger, testDb } from '../../testing/db.ts'
import { createEntryPoints, pointerName, type EntryPoints } from './entrypoints.ts'

const options = { suffix: '.docs-note', mime: 'application/vnd.twake.docs', folder: 'Docs', app: 'docs-side-service' }

describe('pointerName', () => {
  it('uses the title, made safe, with the suffix', () => {
    expect(pointerName('Compte rendu', '.docs-note')).toBe('Compte rendu.docs-note')
    expect(pointerName('a/b', '.docs-note')).toBe('a-b.docs-note')
    expect(pointerName('', '.docs-note')).toBe('Sans titre.docs-note')
  })
})

describe('entry points', () => {
  let sql: Sql
  let docs: FakeDocs
  let commands: FakeCommands
  let entryPoints: EntryPoints

  /** The stack answered: the file exists. */
  const settle = async (fileId: string) => {
    const last = commands.ofType(ENSURE).at(-1) as EnsureCommand
    await entryPoints.ready({
      requestId: last.requestId,
      command: ENSURE,
      instance: last.instance,
      fileId,
      dirId: last.dirId ?? 'docs-dir',
      externalId: last.externalId
    })
    return last
  }

  beforeEach(async () => {
    sql = await testDb()
    docs = new FakeDocs()
    commands = new FakeCommands()
    entryPoints = createEntryPoints({ sql, docs, commands, options, logger: silentLogger })
    await sql`insert into users (sub, email, instance) values ('alice', 'alice@example.com', 'alice.example'),
      ('bob', 'bob@example.com', 'bob.example')`
    docs.addUser('alice', 'alice@example.com')
    docs.addUser('bob', 'bob@example.com')
  })
  afterAll(closeTestDb)

  it('creates one pointer per entry point, in the Docs folder, and records the file', async () => {
    docs.addDoc('A', 'A', { accesses: { alice: 'owner', bob: 'reader' } })
    docs.addDoc('A1', 'A1', { parent: 'A' })
    docs.addDoc('B', 'B', { accesses: { alice: 'owner' } })

    await entryPoints.recompute('bob')
    const sent = commands.ofType(ENSURE) as EnsureCommand[]
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      instance: 'bob.example',
      externalId: 'A',
      name: 'A.docs-note',
      mime: 'application/vnd.twake.docs',
      role: 'reader',
      folder: 'Docs',
      app: 'docs-side-service'
    })
    await settle('file-bob-A')
    const rows = await sql`select * from pointers where sub = 'bob'`
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ doc_id: 'A', file_id: 'file-bob-A', pending: null, kind: 'personal' })

    // Idempotent: nothing more to do
    await entryPoints.recompute('bob')
    expect(commands.sent).toHaveLength(1)
  })

  it('a subpage shared alone is an entry point; the parent replaces it later (P3, P4)', async () => {
    docs.addDoc('A', 'A', { accesses: { alice: 'owner' } })
    docs.addDoc('A1', 'A1', { parent: 'A', accesses: { bob: 'editor' } })
    await entryPoints.recompute('bob')
    expect((commands.ofType(ENSURE) as EnsureCommand[]).map((c) => c.externalId)).toEqual(['A1'])
    await settle('file-bob-A1')

    docs.docs.get('A')!.accesses.set('bob', 'reader')
    await entryPoints.recompute('bob')
    expect((commands.ofType(ENSURE) as EnsureCommand[]).map((c) => c.externalId)).toEqual(['A1', 'A'])
    const removed = commands.ofType(REMOVE) as FileCommand[]
    expect(removed.map((c) => c.fileId)).toEqual(['file-bob-A1'])
    await entryPoints.ready({ requestId: removed[0]!.requestId, command: REMOVE, instance: 'bob.example' })
    const rows = await sql`select doc_id from pointers where sub = 'bob'`
    expect(rows.map((r) => r.doc_id)).toEqual(['A'])
  })

  it('removes the pointer of a lost access and keeps the direct one on a subpage (P7, P8)', async () => {
    docs.addDoc('A', 'A', { accesses: { alice: 'owner', bob: 'reader' } })
    docs.addDoc('A1', 'A1', { parent: 'A', accesses: { bob: 'editor' } })
    await entryPoints.recompute('bob')
    await settle('file-bob-A')
    docs.docs.get('A')!.accesses.delete('bob')
    await entryPoints.recompute('bob')
    expect((commands.ofType(REMOVE) as FileCommand[]).map((c) => c.fileId)).toEqual(['file-bob-A'])
    expect((commands.ofType(ENSURE) as EnsureCommand[]).map((c) => c.externalId)).toEqual(['A', 'A1'])
  })

  it('renames every pointer of a document on a new title (R1, R4)', async () => {
    docs.addDoc('A', 'A', { accesses: { alice: 'owner', bob: 'reader' } })
    await entryPoints.recompute('alice')
    await settle('file-alice-A')
    await entryPoints.recompute('bob')
    await settle('file-bob-A')
    await entryPoints.retitle('A', 'B')
    const renames = (commands.ofType(ENSURE) as EnsureCommand[]).slice(2)
    expect(renames.map((c) => [c.instance, c.fileId, c.name])).toEqual([
      ['alice.example', 'file-alice-A', 'B.docs-note'],
      ['bob.example', 'file-bob-A', 'B.docs-note']
    ])
    // The same title again: nothing
    await entryPoints.retitle('A', 'B')
    expect(commands.sent).toHaveLength(4)
  })

  it('keeps the role of the person on the pointer', async () => {
    docs.addDoc('A', 'A', { accesses: { alice: 'owner', bob: 'reader' } })
    await entryPoints.recompute('bob')
    await settle('file-bob-A')
    docs.docs.get('A')!.accesses.set('bob', 'editor')
    await entryPoints.recompute('bob')
    const last = commands.ofType(ENSURE).at(-1) as EnsureCommand
    expect(last).toMatchObject({ fileId: 'file-bob-A', role: 'editor' })
  })

  it('places a document created from Drive in the asked folder of the creator', async () => {
    docs.addDoc('A', 'Nouveau', { accesses: { alice: 'owner' } })
    await entryPoints.place('A', 'Nouveau', 'owner', 'alice', { instance: 'alice.example', dir_id: 'dir-42' })
    const sent = commands.ofType(ENSURE) as EnsureCommand[]
    expect(sent[0]).toMatchObject({ instance: 'alice.example', dirId: 'dir-42', externalId: 'A' })
    expect(sent[0]!.folder).toBeUndefined()
    await settle('file-alice-A')
    // The recompute afterwards finds the pointer and adds nothing
    await entryPoints.recompute('alice')
    expect(commands.sent).toHaveLength(1)
  })

  it('refuses a placement in a Drive the creator does not write to', async () => {
    docs.addDoc('A', 'Nouveau', { accesses: { alice: 'owner' } })
    await entryPoints.place('A', 'Nouveau', 'owner', 'alice', { instance: 'bob.example', dir_id: 'dir-42' })
    const sent = commands.ofType(ENSURE) as EnsureCommand[]
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ instance: 'alice.example', folder: 'Docs' })
  })

  it('places a document in a shared drive the creator writes to', async () => {
    await sql`insert into shared_drives (sharing_id, owner_instance, root_ids) values ('drive-1', 'acme.example', '{root}')`
    await sql`insert into shared_drive_members (sharing_id, instance, read_only, status) values ('drive-1', 'alice.example', false, 'ready')`
    docs.addDoc('A', 'Plan', { accesses: { alice: 'owner' } })
    await entryPoints.place('A', 'Plan', 'owner', 'alice', { instance: 'acme.example', dir_id: 'root' })
    const sent = commands.ofType(ENSURE) as EnsureCommand[]
    expect(sent[0]).toMatchObject({ instance: 'acme.example', dirId: 'root' })
    await settle('file-acme-A')
    const rows = await sql`select kind, sharing_id, sub from pointers where doc_id = 'A'`
    expect(rows[0]).toMatchObject({ kind: 'shared_drive', sharing_id: 'drive-1', sub: null })
    // alice, member of the drive, needs no personal pointer
    await entryPoints.recompute('alice')
    expect(commands.sent).toHaveLength(1)
  })

  it('ignores a person Docs does not know yet', async () => {
    await sql`insert into users (sub, email, instance) values ('carol', 'carol@example.com', 'carol.example')`
    await entryPoints.recompute('carol')
    expect(commands.sent).toHaveLength(0)
  })
})
