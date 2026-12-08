const DEFAULT_ENGINE = 'https://agent-chat-engine-prod.dongpt.workers.dev';
const isLoopback = (h) => h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';

function int(env, name, def, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

function url(name, value, { allowLoopbackHttp }) {
  let u;
  try { u = new URL(value); } catch { throw new Error(`${name} is not a valid URL`); }
  const secure = u.protocol === 'https:' || (allowLoopbackHttp && u.protocol === 'http:' && isLoopback(u.hostname));
  if (!secure) throw new Error(`${name} must be https (plain http is only accepted for loopback)`);
  if (u.username || u.password || u.search || u.hash) throw new Error(`${name} must not carry credentials, a query or a fragment`);
  return u.origin + u.pathname.replace(/\/+$/, '');
}

/**
 * Settings come from the environment only. Values are validated here and never printed:
 *   ACE_RELAY_TOKEN   the one-time xsck_ connection token (Vault label ACE_RELAY_TOKEN)
 *   ACE_ENGINE_URL    engine base URL (default: prod)
 *   HERMES_API_URL    Hermes api_server base URL, internal network only (default http://hermes:8642)
 *   HERMES_API_KEY    must equal the Hermes API_SERVER_KEY
 */
export function loadConfig(env = process.env) {
  const token = (env.ACE_RELAY_TOKEN ?? '').trim();
  if (!/^xsck_[0-9a-f]{64}$/.test(token)) throw new Error('ACE_RELAY_TOKEN is missing or not an xsck_ connection token');
  const hermesKey = (env.HERMES_API_KEY ?? '').trim();
  if (hermesKey.length < 16) throw new Error('HERMES_API_KEY is missing or shorter than 16 characters');
  const devLoopback = env.ACE_RELAY_DEV_LOOPBACK === '1'; // tests only: allow http/ws to 127.0.0.1
  const engineUrl = url('ACE_ENGINE_URL', env.ACE_ENGINE_URL || DEFAULT_ENGINE, { allowLoopbackHttp: devLoopback });
  const hermesUrl = (() => {
    const raw = env.HERMES_API_URL || 'http://hermes:8642';
    let u; try { u = new URL(raw); } catch { throw new Error('HERMES_API_URL is not a valid URL'); }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('HERMES_API_URL must be a plain http(s) URL');
    return u.origin + u.pathname.replace(/\/+$/, '');
  })();
  return {
    token, hermesKey, engineUrl, hermesUrl, devLoopback,
    hermesModel: env.HERMES_MODEL || 'hermes-agent',
    hermesTimeoutMs: int(env, 'HERMES_TIMEOUT_MS', 240_000, 5_000, 1_500_000),
    maxConcurrent: int(env, 'RELAY_MAX_CONCURRENT', 3, 1, 10),
    maxQueue: int(env, 'RELAY_MAX_QUEUE', 20, 0, 200),
    logLevel: env.LOG_LEVEL || 'info',
    // Timers below are overridable only so the tests can run fast; the defaults are the protocol values.
    backoffBaseMs: int(env, 'RELAY_BACKOFF_BASE_MS', 1_000, 1, 60_000),
    backoffMaxMs: int(env, 'RELAY_BACKOFF_MAX_MS', 60_000, 1, 600_000),
    rotateAfterMs: int(env, 'RELAY_ROTATE_AFTER_MS', 55 * 60_000, 1_000, 59 * 60_000),
    deadAfterMs: int(env, 'RELAY_DEAD_AFTER_MS', 90_000, 1_000, 600_000),
    healthFile: env.RELAY_HEALTH_FILE || '/tmp/ace-relay.ok',
  };
}
