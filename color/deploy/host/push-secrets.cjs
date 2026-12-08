// Operator-side helper. Run it under Color Vault so the labels are in its environment, and pipe it to the box:
//   vault_exec ... node push-secrets.cjs relay  | ssh hermes@MAC <secrets dir env> .../install-secrets.sh relay   (see deploy/README.md section 3)
//   vault_exec ... node push-secrets.cjs hermes | ssh hermes@MAC <secrets dir env> .../install-secrets.sh hermes
// Vault labels: ACE_RELAY_TOKEN, HERMES_API_SERVER_KEY, HERMES_COLORLLM_KEY and ONE search key label
// (default TAVILY_API_KEY; set SEARCH_KEY_NAME for another). HERMES_API_SERVER_KEY feeds BOTH sides, so the two
// files can never disagree. This prints NAME=value lines for one target and nothing else; it never logs a value.
'use strict';
const e = process.env;
const search = e.SEARCH_KEY_NAME || 'TAVILY_API_KEY';
// Same allowlist as install-secrets.sh, checked BEFORE any value is read, so a mistyped or hostile SEARCH_KEY_NAME can never make this helper emit another credential.
if (!/^(TAVILY|EXA|FIRECRAWL|PARALLEL|PERPLEXITY|BRAVE_SEARCH|KEENABLE)_API_KEY$/.test(search)) { process.stderr.write('SEARCH_KEY_NAME is not an allowed search key label\n'); process.exit(2); }
const targets = {
  relay: [['ACE_RELAY_TOKEN', 'ACE_RELAY_TOKEN'], ['HERMES_API_KEY', 'HERMES_API_SERVER_KEY']],
  hermes: [['API_SERVER_KEY', 'HERMES_API_SERVER_KEY'], ['HERMES_COLORLLM_KEY', 'HERMES_COLORLLM_KEY'], [search, search]],
};
const rows = targets[process.argv[2]];
if (!rows) { process.stderr.write('usage: push-secrets.cjs relay|hermes\n'); process.exit(2); }
const missing = rows.filter(([, label]) => !(e[label] || '').trim()).map(([, label]) => label);
if (missing.length) { process.stderr.write('missing Vault labels: ' + missing.join(', ') + '\n'); process.exit(1); }
process.stdout.write(rows.map(([name, label]) => `${name}=${e[label].trim()}`).join('\n') + '\n');
