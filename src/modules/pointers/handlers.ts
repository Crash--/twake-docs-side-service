import { z } from 'zod'
import type { Logger } from 'pino'
import type { Sql } from '../../db.ts'
import { MalformedEventError, type Incoming } from '../../events/envelope.ts'
import { DOCS, DRIVE } from '../../events/topology.ts'
import type { Docs } from '../../product/port.ts'
import type { Handler } from '../../events/router.ts'
import type { EntryPoints } from './entrypoints.ts'

const document = z.object({
  id: z.string().min(1),
  title: z.string().default(''),
  parent_id: z.string().nullable().optional(),
  depth: z.number().optional(),
  creator: z.string().nullable().optional(),
  deleted: z.boolean().optional(),
  placement: z.object({ instance: z.string().min(1), dir_id: z.string().min(1) }).optional()
})

const access = z.object({
  document_id: z.string().min(1),
  sub: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  role: z.string(),
  managed: z.boolean().optional()
})

const ready = z.object({
  requestId: z.string().optional(),
  command: z.string(),
  instance: z.string(),
  fileId: z.string().optional(),
  dirId: z.string().optional(),
  externalId: z.string().optional(),
  gone: z.boolean().optional()
})

const parse = <T>(schema: z.ZodType<T>, event: Incoming): T => {
  const parsed = schema.safeParse(event.payload)
  if (!parsed.success) throw new MalformedEventError(`${event.type}: ${parsed.error.message}`)
  return parsed.data
}

/** Who has an entry point to recompute when a document changes: everyone with
 * an access on it or on an ancestor is covered by their own access events; a
 * trash or a move needs the people who hold a pointer to it or to a child. */
const subsWithPointers = async (sql: Sql, docId: string): Promise<string[]> => {
  const rows = await sql<{ sub: string }[]>`
    select distinct sub from pointers where kind = 'personal' and sub is not null and doc_id = ${docId}`
  return rows.map((r) => r.sub)
}

export const pointerRoutes = (deps: {
  sql: Sql
  docs: Docs
  entryPoints: EntryPoints
  logger: Logger
}): Record<string, Handler> => {
  const { sql, entryPoints } = deps

  const remember = async (doc: z.infer<typeof document>) => {
    await sql`
      insert into documents (id, title, parent_id, creator, deleted, updated_at)
      values (${doc.id}, ${doc.title}, ${doc.parent_id ?? null}, ${doc.creator ?? null}, ${doc.deleted ?? false}, now())
      on conflict (id) do update set title = excluded.title, parent_id = excluded.parent_id,
        creator = coalesce(excluded.creator, documents.creator), deleted = excluded.deleted, updated_at = now()`
  }

  const recomputeHolders = async (docId: string, extra: string[] = []) => {
    const subs = new Set([...(await subsWithPointers(sql, docId)), ...extra])
    for (const sub of subs) await entryPoints.recompute(sub)
  }

  return {
    [DOCS.documentCreated]: async (event) => {
      const doc = parse(document, event)
      await remember(doc)
      const creator = doc.creator ?? event.actor
      if (!creator) return
      if (doc.placement && (doc.parent_id ?? null) === null) {
        await entryPoints.place(doc.id, doc.title, 'owner', creator, doc.placement)
        return
      }
      // A root: an entry point of its creator. A subpage: nothing for anyone.
      if ((doc.parent_id ?? null) === null) await entryPoints.recompute(creator)
    },
    [DOCS.documentUpdated]: async (event) => {
      const doc = parse(document, event)
      await remember(doc)
      await entryPoints.retitle(doc.id, doc.title)
    },
    [DOCS.documentMoved]: async (event) => {
      const doc = parse(document, event)
      await remember(doc)
      // The entry points of whoever held a pointer to it may have changed
      await recomputeHolders(doc.id, doc.creator ? [doc.creator] : [])
    },
    [DOCS.documentTrashed]: async (event) => {
      const doc = parse(document, event)
      await remember({ ...doc, deleted: true })
      // The owner's pointer goes to the trash of Drive by the stack's trash
      // (when the trash came from Drive it already is); everyone else's goes.
      const ownerInstances = await sql<{ instance: string }[]>`
        select p.instance from pointers p where p.doc_id = ${doc.id} and p.kind = 'personal'
          and p.role = 'owner'`
      await entryPoints.removeAll(doc.id, { exceptInstances: ownerInstances.map((r) => r.instance) })
      // Subpages shared alone: their holders lose their entry point
      const children = await sql<{ id: string }[]>`select id from documents where parent_id = ${doc.id}`
      for (const child of children) await recomputeHolders(child.id)
    },
    [DOCS.documentRestored]: async (event) => {
      const doc = parse(document, event)
      await remember({ ...doc, deleted: false })
      await recomputeHolders(doc.id, doc.creator ? [doc.creator] : [])
    },
    [DOCS.documentDeleted]: async (event) => {
      const { id } = parse(z.object({ id: z.string().min(1) }), event)
      await entryPoints.removeAll(id)
      await sql`delete from documents where id = ${id}`
    },
    [DOCS.accessCreated]: async (event) => {
      const a = parse(access, event)
      if (a.sub) await entryPoints.recompute(a.sub)
    },
    [DOCS.accessUpdated]: async (event) => {
      const a = parse(access, event)
      if (a.sub) await entryPoints.recompute(a.sub)
    },
    [DOCS.accessDeleted]: async (event) => {
      const a = parse(access, event)
      if (a.sub) await entryPoints.recompute(a.sub)
    },
    [DOCS.invitationCreated]: async () => {},
    [DOCS.invitationDeleted]: async () => {},
    [DRIVE.pointerReady]: async (event) => {
      await entryPoints.ready(parse(ready, event))
    }
  }
}
