// Operator-side helper. Run it under Color Vault so the labels are in its environment, and pipe it to the box:
//   vault_exec ... node push-secrets.cjs relay  | ssh hermes@MAC <secrets dir env> .../install-secrets.sh relay   (see deploy/README.md section 3)
//   vault_exec ... node push-secrets.cjs hermes | ssh hermes@MAC <secrets dir env> .../install-secrets.sh hermes
// Vault labels: ACE_RELAY_TOKEN, HERMES_API_SERVER_KEY, COLORLLM_HERMES_AGENT_ACE_BOT_PROD and TAVILY_API_KEY_HERMES
// (Vault label TAVILY_API_KEY_HERMES is written as the env var TAVILY_API_KEY, the name Hermes' tavily provider reads; label COLORLLM_HERMES_AGENT_ACE_BOT_PROD is written as HERMES_COLORLLM_KEY, the name config.yaml references). HERMES_API_SERVER_KEY feeds BOTH sides, so the two
// files can never disagree. This prints NAME=value lines for one target and nothing else; it never logs a value.
'use strict';
const e = process.env;
const targets = {
  relay: [['ACE_RELAY_TOKEN', 'ACE_RELAY_TOKEN'], ['HERMES_API_KEY', 'HERMES_API_SERVER_KEY']],
  hermes: [['API_SERVER_KEY', 'HERMES_API_SERVER_KEY'], ['HERMES_COLORLLM_KEY', 'COLORLLM_HERMES_AGENT_ACE_BOT_PROD'], ['TAVILY_API_KEY', 'TAVILY_API_KEY_HERMES']],
};
const rows = targets[process.argv[2]];
if (!rows) { process.stderr.write('usage: push-secrets.cjs relay|hermes\n'); process.exit(2); }
const missing = rows.filter(([, label]) => !(e[label] || '').trim()).map(([, label]) => label);
if (missing.length) { process.stderr.write('missing Vault labels: ' + missing.join(', ') + '\n'); process.exit(1); }
process.stdout.write(rows.map(([name, label]) => `${name}=${e[label].trim()}`).join('\n') + '\n');
