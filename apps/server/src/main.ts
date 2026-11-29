import { DEFAULT_SETTINGS } from '@stagehand/shared';
import { loadConfig } from './config.js';
import { buildApp } from './app.js';

const config = loadConfig();
const app = await buildApp({ config });
await app.fastify.listen({ host: config.host, port: config.port });
const ai = app.core.engine.aiStatus('-', DEFAULT_SETTINGS);
app.fastify.log.info({ aiMode: ai.mode, aiReason: ai.reason, model: ai.model }, `Stagehand server listening on ${config.host}:${config.port}; public URL ${config.publicUrl}`);
app.logSetupCodeIfNeeded();

const shutdown = async (signal: string) => {
  app.fastify.log.info(`received ${signal}, shutting down`);
  await app.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
