// Structured JSON logs. Secrets and message bodies never reach a log line:
//  - callers pass only ids, counts, codes and durations;
//  - every string is scrubbed against the registered secret values as a second line of defence;
//  - there is deliberately no switch that turns message bodies on.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({ level = 'info', sink = (line) => process.stdout.write(line + '\n'), secrets = [] } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  const hidden = new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 6));

  const scrub = (v) => {
    if (typeof v === 'string') {
      let out = v;
      for (const s of hidden) if (out.includes(s)) out = out.split(s).join('[redacted]');
      // Any xsck_ token or ticket query value that was not registered still must not leak.
      return out.replace(/xsck_[0-9a-zA-Z]+/g, 'xsck_[redacted]').replace(/([?&]ticket=)[^&\s"]+/g, '$1[redacted]');
    }
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
    return v;
  };

  const emit = (lvl, event, fields) => {
    if ((LEVELS[lvl] ?? 0) < min) return;
    const rec = scrub({ ts: new Date().toISOString(), level: lvl, event, ...fields });
    sink(JSON.stringify(rec));
  };
  return {
    addSecret(s) { if (typeof s === 'string' && s.length >= 6) hidden.add(s); },
    debug: (e, f = {}) => emit('debug', e, f),
    info: (e, f = {}) => emit('info', e, f),
    warn: (e, f = {}) => emit('warn', e, f),
    error: (e, f = {}) => emit('error', e, f),
  };
}

/** Error text safe to log: class name and code only, never the message (it can embed URLs or bodies). */
export function errInfo(err) {
  return { err: err?.name ?? 'Error', code: err?.code ?? err?.cause?.code ?? undefined };
}
