import { z } from 'zod'
import type { Sql } from '../../db.ts'
import { MalformedEventError, type Incoming } from '../../events/envelope.ts'
import type { Docs } from '../../product/port.ts'
import type { EntryPoints } from '../pointers/entrypoints.ts'

/**
 * `user.created` on the auth exchange, published by ldap-rest once the
 * instance exists (ADR 057). The side service keeps the instance of the person
 * (ADR 063: the same source as the workplace locator), creates them in Docs
 * ahead of their first login, and gives them the pointers of the documents
 * they were invited to.
 */
export const userCreated = z.object({
  twakeId: z.string().min(1),
  internalEmail: z.string().email(),
  workplaceFqdn: z.string().min(1),
  organizationId: z.string().optional(),
  // Not in the contract today (ADR 057 lists it as to add): twakeId is the uid,
  // which the SSO gives Docs as sub
  sub: z.string().optional()
})

export interface UserRow {
  sub: string
  email: string
  instance: string
  org_id: string | null
}

export const findUserBySub = async (sql: Sql, sub: string): Promise<UserRow | null> => {
  const rows = await sql<UserRow[]>`select sub, email, instance, org_id from users where sub = ${sub}`
  return rows[0] ?? null
}

export const findUserByEmail = async (sql: Sql, email: string): Promise<UserRow | null> => {
  const rows = await sql<UserRow[]>`
    select sub, email, instance, org_id from users where lower(email) = lower(${email})`
  return rows[0] ?? null
}

export const findUserByInstance = async (sql: Sql, instance: string): Promise<UserRow | null> => {
  const rows = await sql<UserRow[]>`select sub, email, instance, org_id from users where instance = ${instance}`
  return rows[0] ?? null
}

export const handleUserCreated =
  (deps: { sql: Sql; docs: Docs; entryPoints: EntryPoints }) =>
  async (event: Incoming): Promise<void> => {
    const parsed = userCreated.safeParse(event.payload)
    if (!parsed.success) {
      throw new MalformedEventError(`user.created: ${parsed.error.message}`)
    }
    const msg = parsed.data
    const sub = msg.sub ?? msg.twakeId
    await deps.sql`
      insert into users (sub, email, instance, org_id, updated_at)
      values (${sub}, ${msg.internalEmail}, ${msg.workplaceFqdn}, ${msg.organizationId ?? null}, now())
      on conflict (sub) do update set
        email = excluded.email, instance = excluded.instance, org_id = excluded.org_id, updated_at = now()`
    await deps.docs.ensureUser({ sub, email: msg.internalEmail })
    await deps.entryPoints.recompute(sub)
  }
