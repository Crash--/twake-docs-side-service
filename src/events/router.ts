import type { Logger } from 'pino'
import type { Sql } from '../db.ts'
import { MalformedEventError, parseIncoming, type Incoming } from './envelope.ts'

export type Outcome = 'handled' | 'duplicate' | 'unrouted' | 'dropped' | 'failed'

export type Handler = (event: Incoming) => Promise<void>

export interface Router {
  handle(message: unknown, properties: { exchange: string; routingKey: string; messageId?: string }): Promise<Outcome>
}

/**
 * Finds the handler of an event by its type, deduplicates it in the inbox and
 * runs it. The inbox row is written first in its own transaction and removed
 * when the handler fails: the handler's changes to the product are idempotent,
 * so running it again is safe, and a message that fails for good is dead
 * lettered by the delivery limit of the queue.
 */
export const createRouter = (
  sql: Sql,
  routes: Record<string, Handler>,
  logger: Logger,
  onOutcome: (type: string, outcome: Outcome) => void = () => {}
): Router => ({
  async handle(message, properties) {
    let event: Incoming
    try {
      event = parseIncoming(message, properties)
    } catch (err) {
      if (err instanceof MalformedEventError) {
        logger.warn({ err: err.message }, 'malformed event dropped')
        onOutcome(properties.routingKey, 'dropped')
        return 'dropped'
      }
      throw err
    }
    const handler = routes[event.type]
    if (!handler) {
      onOutcome(event.type, 'unrouted')
      return 'unrouted'
    }
    const inserted = await sql`
      insert into inbox (source, id) values (${event.source}, ${event.id})
      on conflict do nothing returning id`
    if (inserted.length === 0) {
      onOutcome(event.type, 'duplicate')
      return 'duplicate'
    }
    try {
      await handler(event)
    } catch (err) {
      await sql`delete from inbox where source = ${event.source} and id = ${event.id}`
      if (err instanceof MalformedEventError) {
        logger.warn({ type: event.type, err: err.message }, 'malformed event dropped')
        onOutcome(event.type, 'dropped')
        return 'dropped'
      }
      onOutcome(event.type, 'failed')
      throw err
    }
    onOutcome(event.type, 'handled')
    return 'handled'
  }
})
