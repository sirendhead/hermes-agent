import { loadConfig } from '../../src/config.mjs';
import { createLogger } from '../../src/log.mjs';
import { askHermes, sessionIds } from '../../src/hermes.mjs';
import { RelayClient } from '../../src/relay.mjs';
import { startEngine, TOKEN } from './mock-engine.mjs';
import { startHermes, HERMES_KEY } from './mock-hermes.mjs';

export async function setup(envOverrides = {}) {
  const engine = await startEngine();
  const hermes = await startHermes();
  const lines = [];
  const cfg = loadConfig({
    ACE_RELAY_TOKEN: TOKEN, HERMES_API_KEY: HERMES_KEY, ACE_ENGINE_URL: engine.url, HERMES_API_URL: hermes.url,
    ACE_RELAY_DEV_LOOPBACK: '1', ACE_ALLOWED_CHANNEL_IDS: 'chan1', RELAY_BACKOFF_BASE_MS: '20', RELAY_BACKOFF_MAX_MS: '100', LOG_LEVEL: 'debug', ...envOverrides,
  });
  const log = createLogger({ level: 'debug', sink: (l) => lines.push(l), secrets: [cfg.token, cfg.hermesKey] });
  const handler = (job, signal) => {
    const { sessionId, sessionKey } = sessionIds(job.channelId, job.threadId);
    return askHermes(cfg, { text: job.text, sessionId, sessionKey, idempotencyKey: job.runId, signal });
  };
  const client = new RelayClient({ cfg, log, handler });
  client.start();
  await engine.until(() => engine.live().length === 1 && client._live().length === 1);
  return { engine, hermes, lines, cfg, client, async done() { await client.stop(200); engine.close(); hermes.close(); } };
}
