// Operator-side helper. Run it under Color Vault so the labels are in its environment, and pipe it to the box:
//   vault_exec ... node push-secrets.cjs <bot-id> relay  | ssh hermes@MAC .../install-secrets.sh <bot-id> relay    (deploy/README.md section 3)
//   vault_exec ... node push-secrets.cjs <bot-id> hermes | ssh hermes@MAC .../install-secrets.sh <bot-id> hermes
// Vault labels per bot (BOT = bot id upper-cased, '-' -> '_'): ACE_RELAY_TOKEN_<BOT>, HERMES_API_SERVER_KEY_<BOT>, COLORLLM_HERMES_BOT_<BOT>_PROD;
// search key: TAVILY_API_KEY_HERMES_<BOT> when set, else the shared TAVILY_API_KEY_HERMES. Bot `pilot` keeps its original labels (ACE_RELAY_TOKEN, HERMES_API_SERVER_KEY,
// COLORLLM_HERMES_AGENT_ACE_BOT_PROD). Written as the env names the containers read: TAVILY_API_KEY, HERMES_COLORLLM_KEY,
// API_SERVER_KEY + HERMES_API_KEY (one label feeds both sides, so they can never disagree). Prints NAME=value lines for one target only.
'use strict';
const e = process.env;
const [bot, target] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(bot || '') || !['relay', 'hermes'].includes(target)) {
  process.stderr.write('usage: push-secrets.cjs <bot-id> relay|hermes\n'); process.exit(2);
}
const B = bot.toUpperCase().replace(/-/g, '_');
const L = bot === 'pilot'
  ? { relay: 'ACE_RELAY_TOKEN', api: 'HERMES_API_SERVER_KEY', llm: 'COLORLLM_HERMES_AGENT_ACE_BOT_PROD' }
  : { relay: `ACE_RELAY_TOKEN_${B}`, api: `HERMES_API_SERVER_KEY_${B}`, llm: `COLORLLM_HERMES_BOT_${B}_PROD` };   // HERMES_BOT_ never collides with pilot's HERMES_AGENT_ label
const rows = {
  relay: [['ACE_RELAY_TOKEN', L.relay], ['HERMES_API_KEY', L.api]],
  hermes: [['API_SERVER_KEY', L.api], ['HERMES_COLORLLM_KEY', L.llm], ['TAVILY_API_KEY', bot !== 'pilot' && (e[`TAVILY_API_KEY_HERMES_${B}`] || '').trim() ? `TAVILY_API_KEY_HERMES_${B}` : 'TAVILY_API_KEY_HERMES']],
}[target];
const missing = rows.filter(([, label]) => !(e[label] || '').trim()).map(([, label]) => label);
if (missing.length) { process.stderr.write('missing Vault labels: ' + missing.join(', ') + '\n'); process.exit(1); }
process.stdout.write(rows.map(([name, label]) => `${name}=${e[label].trim()}`).join('\n') + '\n');
