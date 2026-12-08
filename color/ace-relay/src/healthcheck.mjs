// Docker HEALTHCHECK: healthy while the relay touched its file in the last 120 s (a live, hello'd socket).
import { statSync } from 'node:fs';
try {
  const age = Date.now() - statSync(process.env.RELAY_HEALTH_FILE || '/tmp/ace-relay.ok').mtimeMs;
  process.exit(age < 120_000 ? 0 : 1);
} catch { process.exit(1); }
