import Fastify from 'fastify'
import type { Logger } from 'pino'

export const createHealthServer = (probes: { ready: () => boolean; live: () => boolean }, logger: Logger) => {
  const server = Fastify({ loggerInstance: logger, disableRequestLogging: true })
  server.get('/health/live', async (_request, reply) =>
    probes.live() ? { status: 'ok' } : reply.code(503).send({ status: 'failing' })
  )
  server.get('/health/ready', async (_request, reply) =>
    probes.ready() ? { status: 'ok' } : reply.code(503).send({ status: 'failing' })
  )
  return server
}
