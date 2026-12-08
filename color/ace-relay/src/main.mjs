import { writeFileSync, unlinkSync } from 'node:fs';
import { loadConfig } from './config.mjs';
import { createLogger } from './log.mjs';
import { askHermes, sessionIds } from './hermes.mjs';
import { RelayClient } from './relay.mjs';

let cfg;
try { cfg = loadConfig(); } catch (e) {
  // The message names the variable, never its value.
  process.stderr.write(JSON.stringify({ level: 'error', event: 'config_invalid', message: e.message }) + '\n');
  process.exit(2);
}

const log = createLogger({ level: cfg.logLevel, secrets: [cfg.token, cfg.hermesKey] });

const touchHealth = () => { try { writeFileSync(cfg.healthFile, String(Date.now())); } catch { /* read-only fs without tmpfs: health stays red */ } };
let healthTimer = null;
const onHealth = (up) => {
  clearInterval(healthTimer);
  if (up) { touchHealth(); healthTimer = setInterval(touchHealth, 30_000); healthTimer.unref?.(); }
  else { try { unlinkSync(cfg.healthFile); } catch { /* not there */ } }
};

const handler = (job, signal) => {
  const { sessionId, sessionKey } = sessionIds(job.channelId, job.threadId);
  return askHermes(cfg, { text: job.text, sessionId, sessionKey, idempotencyKey: job.runId, signal });
};

const client = new RelayClient({ cfg, log, handler, onHealth });
log.info('starting', { engine_host: new URL(cfg.engineUrl).host, hermes_host: new URL(cfg.hermesUrl).host, max_concurrent: cfg.maxConcurrent });
client.start();

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, async () => { log.info('stopping', { sig }); await client.stop(); process.exit(0); });
}
