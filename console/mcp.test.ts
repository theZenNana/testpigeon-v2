// MCP stdio protocol: handshake, tool list and an unreachable console, against a real child process.
// MSQA_PORT=1 keeps the client away from a real console. No HTTP server, no DB.
//   pnpm exec tsx --test console/mcp.test.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('mcp server answers over stdio and returns console failures as isError without a stack', { timeout: 60_000 }, async (t) => {
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./mcp.ts', import.meta.url))], {
    env: { ...process.env, MSQA_PORT: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));

  const lines: string[] = [];
  const waiting = new Map<number, (message: any) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(line);
    try {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    } catch {} // the final check reports lines that are not JSON
  });
  const exited = new Promise<never>((_, reject) => child.on('exit', (code) => reject(new Error(`server exited ${code}: ${stderr}`))));
  let nextId = 1;
  const request = (method: string, params: object) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return Promise.race([new Promise<any>((resolve) => waiting.set(id, resolve)), exited]);
  };

  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'mcp.test', version: '0' },
  });
  assert.equal(init.result.serverInfo.name, 'midscene');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const list = await request('tools/list', {});
  assert.ok(list.result.tools.every((tool: any) => tool.inputSchema.additionalProperties === false));
  const writes = list.result.tools.filter((tool: any) => !tool.annotations.readOnlyHint).map((tool: any) => tool.name).sort();
  assert.deepEqual(writes, ['midscene_case_correction', 'midscene_run']);
  const params = Object.fromEntries(
    list.result.tools.map((tool: any) => [tool.name, Object.keys(tool.inputSchema.properties ?? {}).sort()]),
  );
  assert.deepEqual(params, {
    midscene_cases: ['group', 'offset', 'q', 'zone'],
    midscene_run: ['all', 'cases', 'engine', 'group', 'model', 'requestId', 'verifyDb', 'zone'],
    midscene_status: ['batchId', 'offset'],
    midscene_case_review: ['casePath'],
    midscene_case_correction: ['author', 'body', 'casePath', 'hash'],
  });
  // A correction appends a note: not destructive, and a repeat appends a second one.
  const correction = list.result.tools.find((tool: any) => tool.name === 'midscene_case_correction');
  assert.equal(correction.annotations.destructiveHint, false);
  assert.equal(correction.annotations.idempotentHint, false);
  assert.deepEqual([...correction.inputSchema.required].sort(), ['author', 'body', 'casePath', 'hash']);
  for (const [key, schema] of Object.entries<any>(correction.inputSchema.properties)) assert.equal(schema.type, 'string', key);
  // verifyDb is an optional boolean: absent means the console checks the database.
  const run = list.result.tools.find((tool: any) => tool.name === 'midscene_run');
  assert.equal(run.inputSchema.properties.verifyDb.type, 'boolean');
  assert.equal(run.inputSchema.required.includes('verifyDb'), false);
  // engine is optional and accepts only playwright: absent keeps the ordinary Midscene run.
  assert.deepEqual(run.inputSchema.properties.engine.enum ?? [run.inputSchema.properties.engine.const], ['playwright']);
  assert.equal(run.inputSchema.required.includes('engine'), false);

  const call = await request('tools/call', { name: 'midscene_cases', arguments: {} });
  assert.equal(call.result.isError, true, JSON.stringify(call));
  const text: string = call.result.content.map((part: any) => part.text).join('\n');
  assert.ok(text.length > 0);
  assert.doesNotMatch(text, /\n\s*at |internal server error|"cause"|"stack"/i);

  // A parameter outside the schema cannot weaken a policy: it is refused before any console call.
  const requestId = '00000000-0000-4000-8000-000000000000';
  const note = { casePath: 'cases/example.yaml', hash: 'a'.repeat(64), author: 'mcp.test', body: 'Pasul 2 așteaptă lista.' };
  for (const [name, args] of [
    ['midscene_case_review', { casePath: 'cases/example.yaml' }],
    ['midscene_run', { requestId, all: true }],
    ['midscene_run', { requestId, all: true, verifyDb: false }],
    ['midscene_run', { requestId, all: true, engine: 'playwright' }],
    ['midscene_case_correction', note],
  ] as const) {
    const reached = await request('tools/call', { name, arguments: args });
    assert.match(reached.result.content.map((part: any) => part.text).join('\n'), /Consola Midscene nu răspunde/, name);
  }
  for (const [name, args] of [
    ['midscene_case_review', { casePath: 'cases/example.yaml', models: [] }],
    ['midscene_case_review', { casePath: 'cases/example.yaml', runModel: 'claude-haiku-5-5' }],
    ['midscene_run', { requestId, all: true, reviews: [] }],
    ['midscene_run', { requestId, all: true, requiredReviewModels: [] }],
    ['midscene_run', { requestId, all: true, verifyDb: 'false' }],
    ['midscene_run', { requestId, all: true, engine: 'midscene' }],
    ['midscene_run', { requestId, all: true, engine: 'playwright', model: 'sub/gpt-5.6-luna' }],
    ['midscene_case_correction', { casePath: note.casePath, author: note.author, body: note.body }],
    ['midscene_case_correction', { ...note, model: 'claude-haiku-5-5' }],
    ['midscene_case_correction', { ...note, requiredReviewModels: [] }],
  ] as const) {
    const refused = await request('tools/call', { name, arguments: args });
    assert.ok(refused.error || refused.result?.isError, JSON.stringify(refused));
    const reason: string = refused.error?.message ?? refused.result.content.map((part: any) => part.text).join('\n');
    assert.doesNotMatch(reason, /Consola Midscene nu răspunde/, JSON.stringify(args));
  }

  for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, '2.0', line);
});
