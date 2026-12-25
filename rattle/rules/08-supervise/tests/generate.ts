// Writes vectors.jsonl from the TypeScript rules as they were before this slice, at commit 4da28f8. The vectors are the
// reference and never follow the new code. To repeat it, extract that commit, link node_modules, copy the installed binary,
// then:
//   MSQA_OFFLINE=1 node rattle/rules/08-supervise/tests/generate.ts <extracted dir> > vectors.jsonl
import { createHash } from 'node:crypto';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { routed, rules, type Process } from './replay.ts';

const seen = new Set<string>();
const print = (rule: string, vector: { input: unknown; expected: unknown }) => {
  const line = JSON.stringify({ rule, ...vector });
  if (!seen.has(line)) console.log(line);
  seen.add(line);
};
async function write<K extends keyof typeof rules>(rule: K, ...asked: Parameters<(typeof rules)[K]>) {
  print(rule, await (rules[rule] as (...args: any[]) => any)(...asked));
}

const OPUS = 'claude-opus-5-5', HAIKU = 'claude-haiku-5-5', TRIAGE = 'gemini-decision-2-opus', GLM = 'sub/glm-5.3-flash', LUNA = 'sub/gpt-5.6-luna';
const IDS = [OPUS, HAIKU, TRIAGE, GLM, LUNA, 'fable', 'gpt-6-astra', 'sub/gpt-6', 'sub/gpt-5.4', 'sub/gpt-5.4-mini', 'sub/free-router', 'sub/', 'glm-5.3-flash', '', 'unknown', 'toString', 'claude-haiku-5-5 ', 'Claude-Haiku-5-5'];

// ---- Models and their ways
for (const id of IDS) await write('model_spec', id);
await routed({ [HAIKU]: undefined, [OPUS]: 'codex', [GLM]: 'claude', unknown: 'claude', [TRIAGE]: 'codex' }, async () => {
  for (const id of [HAIKU, OPUS, GLM, 'unknown', TRIAGE]) await write('model_spec', id);
});
for (const asker of ['Review', 'Screen', 'Execution']) for (const model of [OPUS, HAIKU, GLM, LUNA, 'fable', 'gpt-6-astra', 'unknown', TRIAGE, 'sub/gpt-5.4', '']) await write('route_model', { asker, model });
for (const asker of ['Screen', 'Execution']) await write('route_model', { asker });
for (const model of [OPUS, 'gpt-6-astra', 'unknown', GLM]) for (const images of [1, 2]) await write('route_model', { asker: 'Review', model, images });
await write('route_model', { asker: 'Completion' });
for (const way of [undefined, 'codex'] as const) await routed({ [OPUS]: way, [HAIKU]: way, [GLM]: 'claude' }, async () => {
  await write('route_model', { asker: 'Completion' });
  for (const asker of ['Review', 'Screen', 'Execution']) for (const model of [OPUS, HAIKU, GLM]) await write('route_model', { asker, model });
});

// ---- The environment of a child
const SAFE = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_CACHE_HOME', 'PLAYWRIGHT_BROWSERS_PATH', 'DOCKER_HOST'];
const HIDDEN = ['TMPDIR', 'OPENAI_API_KEY', 'MIDSCENE_MODEL_API_KEY', 'MIDSCENE_MODEL_NAME', 'MSQA_VERIFY_DB', 'NODE_OPTIONS', 'LD_PRELOAD', 'TARGET_URL', 'home', 'HOMES', 'HOM', 'PATH ', '', 'LC_CTYPE', 'SSH_AUTH_SOCK'];
const values = (names: string[], empty: string[] = []) => Object.fromEntries(names.map((name) => [name, empty.includes(name) ? '' : `the ${name}`]));
const everything = values([...SAFE, ...HIDDEN]);
for (const model of [undefined, GLM, LUNA, HAIKU, TRIAGE, 'unknown', '']) await write('child_env', { model, host: everything });
for (const name of [...SAFE, ...HIDDEN]) await write('child_env', { host: values([name]) });
await write('child_env', { host: values(SAFE, SAFE) });
await write('child_env', { host: values(SAFE, ['HOME', 'WAYLAND_DISPLAY']) });
for (const HEADLESS of [undefined, 'true', 'false', '', 'TRUE', '1', 'true ', 'falsey']) for (const host of [{}, values(['WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR'])]) await write('child_env', { host: { ...host, ...(HEADLESS !== undefined && { HEADLESS }) } });
for (const SLOW_MO of ['0', '300', '99999', '100000', '', '-1', '1.5', '00001', '3e2', ' 3', '3\n']) await write('child_env', { model: GLM, host: { SLOW_MO } });
for (const names of [['TARGET_URL'], ['TARGET_URL', 'TARGET_9_A'], ['TARGET_'], ['TARGET_url'], ['HOME'], ['TARGET_A', 'PATH', 'TARGET_B', 'xTARGET_C'], ['TARGET_A-B'], ['TARGET_A\n'], ['']]) await write('child_env', { targets: values(names) });
for (const verifyDb of [true, false]) await write('child_env', { verifyDb, host: { MSQA_VERIFY_DB: String(!verifyDb) } });
// The first thing wrong is the answer.
await write('child_env', { model: 'unknown', tmp: '', targets: { HOME: '' }, host: { HEADLESS: '', SLOW_MO: '' } });
await write('child_env', { model: GLM, tmp: '', targets: { HOME: '' }, host: { HEADLESS: '', SLOW_MO: '' } });
await write('child_env', { model: GLM, targets: { HOME: '' }, host: { HEADLESS: '', SLOW_MO: '' } });
await write('child_env', { model: GLM, host: { HEADLESS: '', SLOW_MO: '' } });
const agent = Object.fromEntries(Object.entries(everything).filter(([name]) => name !== ''));
await write('agent_env', agent);
await write('agent_env', {});
await write('agent_env', values(['HOME', 'TMPDIR', 'PATH'], ['HOME', 'TMPDIR']));

// ---- The case file
const BODY = 'steps: []\n';
const HASH = createHash('sha256').update(BODY).digest('hex');
for (const path of ['cases/a.yaml', 'cases/a.yml', 'cases/e2e/a.b.yaml', 'cases/.yaml', 'cases/..yaml', 'cases/...yaml', 'cases/.a/b.yaml', 'cases/a..b/c.yml', 'cases/a.yaml/', 'cases/../a.yaml', 'cases/a/../b.yaml', 'cases/./a.yaml', 'cases//a.yaml', './cases/a.yaml', '/cases/a.yaml', 'cases/a.json', 'cases/a.yamlx', 'cases/a.YAML', 'cases/yaml', 'casesa.yaml', 'case/a.yaml', 'cases/', 'cases', '', '..', 'cases/a.yaml ', 'cases/ș.yaml', 'cases/a/..yaml', 'cases/.../a.yaml']) await write('check_case', { path, body: BODY, queued: HASH });
const one = { path: 'cases/a.yaml', body: BODY, queued: HASH };
for (const over of [{ packEnv: true }, { engineEnv: true }, { packEnv: true, engineEnv: true }, { body: undefined }, { folder: true }, { queued: undefined }, { queued: '' }, { queued: HASH.toUpperCase() }, { queued: HASH.slice(1) }, { queued: 'x' }, { body: 'steps: [] \n' }, { engineEnv: true, path: 'a' }, { path: 'a', body: undefined, queued: undefined }, { body: undefined, queued: undefined }]) await write('check_case', { ...one, ...over });
const link = (target: string, name: string) => (pack: string) => { writeFileSync(join(pack, target), BODY); symlinkSync(join(pack, target), join(pack, name)); };
await write('check_case', { ...one, path: 'cases/b.yaml', body: BODY, link: (pack: string) => link('cases/a.yaml', 'cases/c.yaml')(pack) });
await write('check_case', { path: 'cases/c.yaml', queued: HASH, body: undefined, link: (pack: string) => { symlinkSync(pack, join(pack, 'cases')); link('a.yaml', 'c.yaml')(pack); } });
await write('check_case', { path: 'cases/a.yaml', queued: HASH, body: undefined, link: (pack: string) => { writeFileSync(join(pack, 'a.yaml'), BODY); symlinkSync(pack, join(pack, 'cases')); } });

// ---- What a child leaves, and the signals it gets
const LEFT: Process[] = [
  { pid: 10, state: 'S', group: 10 }, { pid: 11, state: 'Z', group: 10, mark: true }, { pid: 12, state: 'R', group: 12, mark: true },
  { pid: 13, state: 'S', group: 13 }, { pid: 14, state: 'D', group: 10, mark: true, name: 'a) Z 1 1 (b' },
];
for (const attempt of [0, 1, 18, 19, 20, 21, 4294967295]) await write('sweep', { group: 10, processes: LEFT, attempt });
for (const processes of [[], [LEFT[1]], [LEFT[3]], [LEFT[0]], [LEFT[2]], [LEFT[4]], [LEFT[1], LEFT[3]], [LEFT[1], LEFT[2], LEFT[3]]]) for (const group of [undefined, 10, 13]) await write('sweep', { group, processes, attempt: 0 });
await write('limits', false);
await write('limits', true);
const run = { limit: 960000, grace: 10000 };
for (const at of [0, 1, 959999, 960000, 960001, 4294967295]) await write('next_action', { ...run, at });
for (const at of [960000, 960001, 969999, 970000, 970001]) await write('next_action', { ...run, at, done: 1 });
for (const at of [970000, 999999]) await write('next_action', { ...run, at, done: 2 });
for (const abortAt of [0, 5000, 959999]) {
  for (const late of [0, 1, 2000000]) await write('next_action', { ...run, abortAt, at: abortAt + late });
  for (const late of [0, 9999, 10000, 10001]) await write('next_action', { ...run, abortAt, at: abortAt + late, done: 1 });
  await write('next_action', { ...run, abortAt, at: abortAt + 10000, done: 2 });
}
for (const [exitAt, done] of [[5, 0], [960000, 1], [965000, 1], [970000, 2], [980000, 2]]) await write('next_action', { ...run, exitAt, at: exitAt, done });
await write('next_action', { ...run, abortAt: 3, exitAt: 5, at: 5, done: 1 });
for (const at of [86519999, 86520000]) await write('next_action', { limit: 86520000, grace: 10000, at });
for (const [at, done] of [[0, 0], [1, 0], [1, 1], [2, 1]]) await write('next_action', { limit: 1, grace: 1, at, done });

// ---- The model of a run
const UUID = '0b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f', OTHER = '1b6f8c3e-5d2a-4f1b-9c7e-1a2b3c4d5e6f';
const claude = (fields = {}) => JSON.stringify({ runner: 'claude', run_id: UUID, model: HAIKU, state: 'done', ...fields });
const lite = (fields = {}) => JSON.stringify({ runner: 'litellm', run_id: 'chatcmpl-9f2a7c', model: GLM, ...fields });
const E2E = 'cases/e2e/smoke.yaml';
// Each line alone: what proves a run and what does not.
const LINES = [
  '', 'not json', 'null', '[]', '{}', claude(), lite(), claude({ runner: 'codex' }), claude({ runner: 'Claude' }), claude({ model: 'fable' }), claude({ model: 'gpt-6-astra' }), claude({ model: GLM }), claude({ model: '' }), claude({ model: 7 }),
  claude({ run_id: undefined }), claude({ run_id: 'run-1' }), claude({ run_id: UUID.toUpperCase() }), claude({ run_id: UUID.replace('4f1b', '0f1b') }), claude({ run_id: UUID.replace('4f1b', '8f1b') }), claude({ run_id: UUID.replace('4f1b', '9f1b') }), claude({ run_id: UUID.replace('9c7e', 'cc7e') }),
  claude({ run_id: UUID.replace(/[0-9a-f]/g, '0') }), claude({ run_id: UUID.replace(/[0-9a-f]/g, 'f') }), claude({ run_id: UUID.replace(/[0-9a-f]/g, 'F') }), claude({ run_id: UUID + '0' }), claude({ run_id: UUID.replaceAll('-', '') }), claude({ run_id: UUID + '\n' }),
  lite({ run_id: '' }), lite({ run_id: 'a b' }), lite({ run_id: 'gen-1734-xY.z:1_' }), lite({ run_id: 'x'.repeat(200) }), lite({ run_id: 'x'.repeat(201) }), lite({ run_id: 'a/b' }), lite({ run_id: 'ș' }), lite({ run_id: 'x\n' }), lite({ model: HAIKU }), lite({ model: 'sub/free-router' }), lite({ model: LUNA }), lite({ model: 'sub/gpt-5.4' }), lite({ run_id: UUID }),
];
for (const line of LINES) await write('actual_model', { path: E2E, lines: [line] });
for (const lines of [[claude(), claude()], [claude(), lite()], [lite(), claude()], ['x', claude(), ''], ['x', ''], []]) for (const expected of [HAIKU, GLM, 'fable', '']) await write('actual_model', { path: E2E, lines, expected });
for (const lines of [[claude(), claude({ run_id: OTHER })], ['x', lite(), 'y', lite()]]) await write('actual_model', { path: E2E, lines });
for (const path of [E2E, 'cases/eval/one.yaml', 'cases/one.yaml', 'cases/e2e.yaml', 'x/cases/e2e/a.yaml']) for (const summary of [undefined, HAIKU, GLM, '']) for (const expected of [undefined, HAIKU]) await write('actual_model', { path, summary, expected, lines: [lite()] });
await write('actual_model', { path: E2E, expected: HAIKU });
// Two models without an expected one: the first of them, in either order.
for (const lines of [[claude(), lite()], [lite(), claude()]]) await write('actual_model', { path: E2E, lines });

const opus = (fields = {}) => claude({ model: OPUS, ...fields });
for (const lines of [undefined, [], [''], [opus()], [opus(), opus()], [opus(), opus({ run_id: OTHER })], [opus(), '', opus({ run_id: OTHER }), ''], [opus(), 'x'], [opus(), claude()], [opus(), lite()], [claude(), 'x'], ['x', claude()], [opus(), opus({ run_id: OTHER }), opus()], [opus({ run_id: 'x' })], [opus({ run_id: UUID.toUpperCase() }), opus()]]) for (const calls of [0, 1, 2, 3]) await write('claude_runs', { model: OPUS, calls, lines });
await write('claude_runs', { model: GLM, calls: 1, lines: [lite()] });
await write('claude_runs', { model: '', calls: 1, lines: [opus()] });

// ---- Why a child gave no proof
const REASONS = [
  'Gemini decision unavailable', 'Gemini key missing', 'no openrouter-voice-50.key', 'gemini decision', 'triage: invalid capture', 'triage:invalid capture', 'checkExecution: the model refused the run: x', 'refused the runs', 'refused  the run',
  'runner invalid_value', 'model invalid_value', 'x model invalid_value', 'x.model invalid_value', 'x-runner invalid_value', '\nmodel invalid_value', 'submodel invalid_value', 'sub_model invalid_value', '0runner invalid_value', 'Zrunner invalid_value', 'șmodel invalid_value', 'supermodel invalid_value, model invalid_value', 'model  invalid_value', 'model invalid_valu', 'model invalid_value2', 'run_id invalid_format',
  'x is neither a nor b', 'x is not a LiteLLM route', 'names another model than x', 'not all on x', 'haiku.jsonl missing', 'haikuxjsonl', 'haiku gave no answer within 210 s', 'agent-run attach failed (1)', 'agent run', 'run x ended failed without a reply',
  'the haiku reply is invalid: (root)', 'the haiku reply is not JSON', 'has neither content nor tool_calls', 'calls x, not a tool of the request', 'the reply is not content only', 'LiteLLM answered HTTP 500', 'litellm', 'MIDSCENE_MODEL_API_KEY is not set', 'checkExecution: 1 observed steps for 2 planned', 'step 1 is not the planned x', 'step 1 did not pass', 'step 1 has no duration', 'step 1 has no plain phase and node',
  'triage: no deterministic plan', 'no summary', 'Summary', 'several summaries', 'cases/a.yaml changed since it was queued', 'cases/a.yaml is not a regular file under cases/', 'bad case path x', 'was queued without a hash', '.env exists in the pack', 'xenv exists', '', 'something else', 'summa',
  // Two reasons in one text: the order decides, not the place.
  'summary without a hash', 'summary, haiku.jsonl', 'agent-run --wait-alive output is invalid: model invalid_value', 'agent-run output is not JSON', 'the model refused the run: Gemini key', 'the model refused the run: haiku.jsonl names another model', 'the model refused the run: triage: invalid capture', 'LiteLLM reply is invalid', 'LiteLLM: gave no answer within 210 s', 'reviewModel x gave no answer within 210 s, agent-run', 'is neither a Claude model nor a LiteLLM route, haiku.jsonl', 'did not pass, LiteLLM', 'no deterministic plan did not pass', 'bad case path summary', 'no deterministic plan, no summary',
];
for (const reason of REASONS) await write('stage_refusal', reason);
await write('stage_refusal', 'x'.repeat(5000) + ' did not pass');

const MARK = 'MSQA_STAGE_REFUSED ';
const lost = { missing: true, code: 1, summary: OPUS };
const CODES = ['gemini-error', 'capture-error', 'model-refused', 'wrong-model', 'missing-proof', 'no-answer', 'agent-run-failed', 'invalid-reply', 'litellm-failed', 'step-mismatch', 'no-plan', 'no-summary', 'case-changed', 'error'];
for (const code of CODES) await write('check_stage', { ...lost, stderr: `${MARK}${code}\n` });
for (const stderr of [
  '', MARK, `${MARK}no-plan`, `x\n${MARK}no-plan\ny`, ` ${MARK}no-plan`, `x${MARK}no-plan`, `${MARK}no-plan `, `${MARK} no-plan`, `${MARK}no-plan\r\n`, `x\r${MARK}no-plan`, `x\u2028${MARK}no-plan`, `x\u2029${MARK}no-plan`, `x\u2027${MARK}no-plan`, `x\u20a8${MARK}no-plan`, `x\u0085${MARK}no-plan`, `${MARK}no-plan\u2028y`, `${MARK}no-plan\u2029`, `${MARK}no-plan\u2027`, `${MARK}no-plan\u00a8`, `x\f${MARK}no-plan`,
  `${MARK}no-plan\n${MARK}no-summary\n`, `${MARK}no-plan\n${MARK}secret-code\n`, `${MARK}secret-code\n${MARK}no-plan\n`, `${MARK}no-plan\n${MARK}No-summary\n`, `${MARK}no-plan\n${MARK}no-summary2\n`, `${MARK}no-plan\n${MARK}\n`, `${MARK}no-plan\n${MARK}${'a'.repeat(40)}`, `${MARK}no-plan\n${MARK}${'a'.repeat(41)}`, `${MARK}no-plans`, `${MARK}no-pla`, `${MARK}toString`, `${MARK}constructor`, `${MARK}-`, `${MARK}${MARK}no-plan`, `${MARK}\n${MARK}no-plan`, `MSQA_STAGE_REFUSED\nno-plan`,
]) await write('check_stage', { ...lost, stderr });
for (const status of ['passed', 'failed', 'error']) for (const proof of [undefined, OPUS]) for (const code of [0, 1, null, 143]) await write('check_stage', { status, proof, code, stderr: `${MARK}no-plan` });
for (const missing of [true, false]) for (const status of ['passed', 'failed']) for (const summary of [undefined, OPUS, GLM]) await write('check_stage', { status, proof: OPUS, summary, missing, code: 0, stderr: `${MARK}wrong-model\n` });
for (const path of [E2E, 'cases/one.yaml']) for (const lines of [[opus()], [opus(), lite()], ['x']]) for (const summary of [undefined, OPUS]) await write('check_stage', { path, proof: OPUS, lines, summary, code: 0 });
for (const code of [0, 1, null]) for (const statuses of [undefined, ['passed'], ['passed', 'passed'], ['passed', 'skipped', 'failed'], ['failed'], ['Passed'], ['']]) await write('playwright_gap', { code, statuses });

// ---- What an agent is asked
const image = (kind: string, data = 'AAAA') => `data:image/${kind};base64,${data}`;
for (const messages of [undefined, [], 'x', {}, null, [{}]]) await write('prepare_request', messages === undefined ? {} : { messages });
const tool = (name: unknown, type = 'function') => ({ type, function: { name } });
for (const tools of [[], [tool('a')], [tool('a'), tool('b')], [tool('')], [tool('a'), tool('b', 'x')], [tool(7)], [tool('a'), {}], [null], ['x'], null, 'x', {}]) await write('prepare_request', { tools });
for (const format of ['json_object', 'json_schema', 'text', '', 'json', 7]) await write('prepare_request', { format });
for (const url of [
  image('png'), image('jpeg'), image('webp'), image('gif'), image('jpg'), image('svg+xml'), image('PNG'), image('png', ''), image('png', 'A'), image('png', 'AA=='), image('png', 'AA==='), image('png', 'A A'), image('png', 'AA\n'), image('png', 'A-_A'), image('png', '='), 'data:image/png,AAAA', 'data:image/png;base64;x,AAAA', ' ' + image('png'), 'https://example.test/a.png', 'data:text/png;base64,AAAA', '', 7, null, `data:image/${'x'.repeat(80)},AAAA`,
]) await write('prepare_request', { images: [url] });
await write('prepare_request', { images: [image('png'), image('jpeg'), image('gif'), image('webp'), image('png')], format: 'json_object' });
for (const images of [[image('png'), 'x'], [image('png'), image('gif', 'A'), 'x'], ['x', image('gif', 'A')], [image('png'), image('png'), image('png', 'A')]]) await write('prepare_request', { images });
for (const size of [20971520, 20971521]) await write('prepare_request', { images: [image('png', Buffer.alloc(size).toString('base64'))] });
await write('prepare_request', { messages: [], tools: 'x' });
await write('prepare_request', { tools: 'x', images: ['x'] });

// ---- What an agent answers
const MASK = '[REDACTED]';
for (const reply of [
  '{"content":"x"}', ' \n{"content":"x"}\n ', '```json\n{"content":"x"}\n```', '```\n{"content":"x"}\n```', ' ```json\n{}\n``` ', '```json\n\n```', '```json\n```', '```\n\n```', '```\n```', '```JSON\n{}\n```', '```js\n{}\n```', '```json {}\n```', '```json\n{}```', '```json\n{}\n``', '```\njson\n{}\n```', '`\n{}\n```', '```json\r\n{}\r\n```', '```\n{}\n``` x', 'x ```\n{}\n```', '```json\n```\n{}\n```\n```', '``` \n{}\n```', '   ', '```', '```json\n{}\n\n```',
]) await write('reply_body', { reply });
for (const reply of [`{"content":"${MASK}"}`, `\`\`\`json\n${MASK}\n\`\`\``, '{"content":"x"}', '[REDACTED', '[redacted]']) for (const request of ['x', `the ${MASK}`, '[REDACTED']) await write('reply_body', { reply, request });

const call = (name = 'a', args = '{}', more = {}) => ({ type: 'function', function: { name, arguments: args }, ...more });
const calls = (...tool_calls: unknown[]) => ({ content: null, tool_calls });
for (const json of [false, true]) for (const reply of [{ content: 'x' }, { content: '{}' }, { content: '' }, { content: null }, { content: 'x', tool_calls: [] }, { content: '', tool_calls: [] }, { content: ' ' }, { content: 'null' }, { ...calls(call()), content: 'x' }, calls(call())]) await write('parse_reply', { reply, tools: ['a'], json });
for (const reply of ['', 'x', 'null', '[]', '{}', { content: 7 }, { content: 'x', role: 'assistant' }, calls({ function: { name: 'a', arguments: '{}' } }), calls(call('')), calls(call('a', '{}', { id: '' })), calls(call('a', '{}', { id: 'x' })), calls(call('a', '{}', { x: 1 })), { content: null, tool_calls: null }]) await write('parse_reply', { reply, tools: ['a'] });
for (const args of ['{}', '{"a":1}', '[]', 'null', '1', '"x"', 'true', '', 'x', '{', ' {} ']) await write('parse_reply', { reply: calls(call('a', args)), tools: ['a', 'b'] });
for (const names of [['b'], ['a', 'b'], ['b', 'a'], ['A'], ['a', 'a'], ['a ']]) for (const tools of [[], ['a'], ['a', 'b']]) await write('parse_reply', { reply: calls(...names.map((name) => call(name))), tools });
for (const list of [[call('a'), call('b', 'x')], [call('a', '[]'), call('c')], [call('c', 'x')], [call('a'), call('b'), call('a', '7')]]) await write('parse_reply', { reply: calls(...list), tools: ['a', 'b'], json: true });

const alive = { run_id: UUID, runner: 'claude', model: HAIKU, state: 'alive' };
const done = { ...alive, state: 'done', result_text: 'x' };
const FLAWS = [{ run_id: 'x' }, { runner: 'codex' }, { model: OPUS }, { run_id: '', runner: '', model: '' }, { run_id: UUID.toUpperCase() }, { run_id: undefined }, { state: 7 }, { result_text: 7 }, { result_text: '' }, { model: HAIKU + ' ' }];
await write('check_run', { alive });
for (const it of ['', 'x', 'null', '[]', '{}']) {
  await write('check_run', { alive: it });
  await write('check_run', { alive, done: it });
}
for (const flaw of FLAWS) {
  await write('check_run', { alive: { ...alive, ...flaw } });
  await write('check_run', { alive, done: { ...done, ...flaw } });
}
for (const over of [{}, { run_id: OTHER }, { state: 'failed' }, { state: 'alive' }, { state: 'Done' }, { result_text: undefined }, { result_text: ' ' }, { run_id: OTHER, state: 'failed' }]) await write('check_run', { alive, done: { ...done, ...over } });
await write('check_run', { runner: 'codex', model: 'gpt-6-astra', alive: { ...alive, runner: 'codex', model: 'gpt-6-astra' }, done: { ...done, runner: 'codex', model: 'gpt-6-astra' } });
await write('check_run', { alive: 'x', done });

// ---- The gateway
const choice = (content: unknown = 'x', tool_calls?: unknown) => ({ message: { content, tool_calls } });
const body = (over = {}) => ({ body: { id: 'chatcmpl-1', model: GLM, choices: [choice()], ...over } });
for (const key of ['key', '']) for (const answer of [undefined, { failed: true }, body()]) await write('lite_step', { key, answer });
for (const status of [200, 201, 204, 205, 299, 300, 302, 400, 401, 429, 500, 503, 599]) await write('lite_step', { answer: { status } });
for (const answer of ['', 'x', 'null', '[]', '{}']) await write('lite_step', { answer: { body: answer } });
for (const over of [
  { id: '' }, { id: 'a b' }, { id: 'x'.repeat(200) }, { id: 'x'.repeat(201) }, { id: 'a/b' }, { id: 'a:b.c_d-E9' }, { id: 7 }, { model: 'glm-5.3-flash' }, { model: LUNA }, { model: '' }, { model: 'sub/sub/glm-5.3-flash' }, { model: 'xsub/glm-5.3-flash' }, { model: null },
  { choices: [] }, { choices: [choice(), choice()] }, { choices: [choice(null)] }, { choices: [choice('')] }, { choices: [choice('x', [])] }, { choices: [choice('x', null)] }, { choices: [choice('x', [{}])] }, { choices: [{}] }, { choices: 'x' }, { choices: [choice('x', 'y')] }, { id: '', model: LUNA },
]) await write('lite_step', { answer: body(over) });
for (const model of ['glm-5.3-flash', LUNA, 'sub/']) for (const answered of ['glm-5.3-flash', 'gpt-5.6-luna', '', 'sub/']) await write('lite_step', { model, answer: body({ model: answered }) });

// ---- Verdicts
const VERDICTS = [
  '', 'x', 'null', '{}', '{"ok":true}', '{"ok":true,"reason":"x"}', '{"ok":false,"reason":"x"}', '{"ok":true,"reason":""}', '{"ok":true,"reason":" "}', '{"ok":"true","reason":"x"}', '{"ok":true,"reason":7}', '{"ok":true,"reason":"x","more":1}',
  ...[500, 501].flatMap((size) => [true, false].map((ok) => JSON.stringify({ ok, reason: 'x'.repeat(size) }))), JSON.stringify({ ok: true, reason: ` ${'x'.repeat(500)} ` }), JSON.stringify({ ok: true, reason: '😀'.repeat(250) }), JSON.stringify({ ok: true, reason: '😀'.repeat(251) }),
];
for (const reply of VERDICTS) await write('check_verdict', { reply });
for (const reply of VERDICTS.slice(0, 7)) await write('check_verdict', { reply, screen: true });
await write('check_verdict', { calls: true });

// ---- The double check
for (const image of [undefined, 0, 'folder', 2, 2097152, 2097153]) for (const marker of [undefined, 0, 1, 'folder']) await write('check_capture', { image, marker });
for (const head of [[255, 216], [255, 217], [254, 216], [216, 255], [0, 0]]) for (const image of [2, 2000]) await write('check_capture', { image, head });
await write('check_capture', { image: 1, head: [255] });
await write('check_capture', { image: 2097153, head: [255, 216] });

const first = (noul: unknown = 0.9, over = {}, type = 'noul') => ({ body: { id: 'gen-1', model: 'google/gemini-decision-2-20261215', provider: 'Google AI Studio', answers: { ok: { type, noul } }, ...over } });
const second = (reply: unknown = { ok: true, reason: 'x' }, traceId = UUID) => ({ text: typeof reply === 'string' ? reply : JSON.stringify(reply), traceId });
for (const key of ['key', '']) for (const asked of [{}, { first: first() }, { first: first(0.1) }, { first: first(0.1), second: second() }]) await write('triage_step', { key, ...asked });
for (const score of [0, 0.25, 0.49999999999999994, 0.5, 0.5000000000000001, 1, 1.0000000000000002, 2, -0.1, -5e-324, 5e-324]) for (const more of [{}, { second: second() }]) await write('triage_step', { first: first(score), ...more });
for (const over of [{ id: 'gen-' }, { id: 'x-1' }, { id: 'gen-' + 'x'.repeat(150) }, { id: 'gen-' + 'x'.repeat(151) }, { id: 'gen-a b' }, { id: 7 }, { model: 'google/gemini-decision-2' }, { provider: 'Google' }, { provider: undefined }, { answers: {} }]) for (const score of [0.1, 0.9]) await write('triage_step', { first: first(score, over) });
for (const asked of [{ status: 500 }, { status: 404 }, { body: 'x' }, { body: 'null' }, first('0.9'), first(0.9, {}, 'text')]) await write('triage_step', { first: asked, second: second() });
for (const reply of VERDICTS) await write('triage_step', { first: first(0.2), second: second(reply) });
for (const trace of ['', 'x', UUID.toUpperCase(), UUID.replace('4f1b', '0f1b'), UUID.replace(/[0-9a-f]/g, '0')]) await write('triage_step', { first: first(0.2), second: second(undefined, trace) });

// ---- The client of a Playwright agent
for (const model of [OPUS, HAIKU, undefined, '', 7, OPUS + ' ']) for (const stream of [undefined, true]) await write('opus_step', { model, stream });
for (const stream of [false, true, 0, 'x']) for (const signal of [true, false]) for (const asked of [undefined, true, false]) await write('opus_step', { model: OPUS, stream, signal, calls: asked });
await write('opus_step', { model: HAIKU, stream: true, signal: false });
