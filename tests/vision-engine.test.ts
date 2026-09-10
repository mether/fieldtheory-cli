import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { loadTasteContract, type JsonObject } from '../src/taste-contract.js';
import {
  LIMIT_MARKERS,
  CODEX_STARTUP_FAILURE_MARKERS,
  SYSTEM_PROMPT,
  buildVisionArgv,
  claudeArgv,
  deriveCodexCost,
  deriveCodexOutputSchema,
  extractVisionResult,
  runVisionBatch,
  runVisionCall,
  isCodexStartupFailure,
  type VisionSpawn,
} from '../src/vision-engine.js';

const fixturePath = path.join(import.meta.dirname, 'fixtures', 'tag-schema.json');
const v2FixturePath = path.join(import.meta.dirname, 'fixtures', 'tag-schema-v2.json');

function stillRecord(overrides: JsonObject = {}): JsonObject {
  return {
    surface_type: 'dashboard_saas',
    subtype: 'overview',
    palette: 'dark_neutral',
    accent_hue: 'electric_blue',
    type_treatment: 'refined_sans',
    layout: 'card_based',
    dimensionality: 'flat',
    density: 'medium',
    mood: 'clinical_technical',
    motifs: ['dot_grid'],
    notes: 'Fraud-risk analytics dashboard with metric cards and a data table.',
    relevance: 'design_relevant',
    elements: ['chart', 'table'],
    summary: 'A midnight operations cockpit',
    key_takeaway: 'Keep the alert hierarchy calm and legible.',
    reuse_notes: 'Useful for dense operational products.',
    other_values: {},
    ...overrides,
  };
}

function videoRecord(overrides: JsonObject = {}): JsonObject {
  return {
    ...stillRecord(),
    media_kind: 'video',
    motion_pacing: 'snappy',
    motion_easing: 'smooth_eased',
    motion_transition: 'in_place_update',
    motion_role: 'functional_ui_feedback',
    motion_devices: ['build_on_reveal'],
    ...overrides,
  };
}

class StubChild extends EventEmitter {
  readonly stdin = { end: (_input?: string): void => undefined };
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly killedWith: string[] = [];

  kill(signal?: NodeJS.Signals): boolean {
    if (signal) this.killedWith.push(signal);
    return true;
  }
}

function stubSpawn(
  output: unknown,
  options: { stderr?: string; code?: number | null; delayMs?: number } = {},
): { spawn: VisionSpawn; child: StubChild; calls: Array<{ command: string; args: readonly string[]; cwd?: string }> } {
  const child = new StubChild();
  const calls: Array<{ command: string; args: readonly string[]; cwd?: string }> = [];
  const spawn = ((command: string, args: readonly string[], spawnOptions: { cwd?: string }) => {
    calls.push({ command, args, cwd: spawnOptions.cwd });
    const finish = (): void => {
      if (options.stderr) child.stderr.emit('data', options.stderr);
      if (output !== undefined) child.stdout.emit('data', typeof output === 'string' ? output : JSON.stringify(output));
      child.emit('close', options.code ?? 0, null);
    };
    if (options.delayMs) setTimeout(finish, options.delayMs);
    else queueMicrotask(finish);
    return child;
  }) as VisionSpawn;
  return { spawn, child, calls };
}

function resultEvent(record: unknown, extra: JsonObject = {}): unknown[] {
  return [{ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.031, structured_output: record, ...extra }];
}

test('success result event returns validated record and cost', async () => {
  const contract = loadTasteContract(fixturePath);
  const fake = stubSpawn(resultEvent(stillRecord()));
  const result = await runVisionCall(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png', caption: 'A dashboard' },
    { contract, spawnImpl: fake.spawn },
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.record.surface_type, 'dashboard_saas');
    assert.equal(result.costUsd, 0.031);
  }
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.child.killedWith, []);
});

test('error result with a limit marker classifies as limit', async () => {
  const contract = loadTasteContract(fixturePath);
  const fake = stubSpawn(resultEvent(undefined, {
    subtype: 'error',
    is_error: true,
    result: `You've hit your ${LIMIT_MARKERS[2]}`,
    total_cost_usd: 0.002,
  }));
  const result = await runVisionCall(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, spawnImpl: fake.spawn },
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.failure, 'limit');
    assert.equal(result.costUsd, 0.002);
  }
});

test('schema-valid output with a pairing mismatch is invalid and not returned', async () => {
  const contract = loadTasteContract(fixturePath);
  const fake = stubSpawn(resultEvent(stillRecord({ subtype: 'hero' })));
  const result = await runVisionCall(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, spawnImpl: fake.spawn },
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.failure, 'invalid');
  assert.equal('record' in result, false);
});

test('a child exceeding the timeout is killed and classifies as timeout', async () => {
  const contract = loadTasteContract(fixturePath);
  const fake = stubSpawn(undefined, { delayMs: 100 });
  const result = await runVisionCall(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, spawnImpl: fake.spawn, timeoutMs: 10 },
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.failure, 'timeout');
  assert.ok(fake.child.killedWith.includes('SIGTERM'));
});

test('still argv carries exactly one image path and required system/schema arguments', () => {
  const contract = loadTasteContract(fixturePath);
  const built = buildVisionArgv(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract },
  );
  assert.equal((built.argv.join('\n').match(/\/tmp\/media\/still\.png/g) ?? []).length, 1);
  assert.equal(built.argv.includes(SYSTEM_PROMPT), true);
  const schema = JSON.stringify(contract.schemaFor('still'));
  assert.equal(built.argv.includes(schema), true);
  assert.equal(built.argv.includes('--output-format'), true);
  assert.equal(built.argv.includes('json'), true);
  assert.equal(built.cwd, '/tmp/media');
});

test('Codex provider schema requires all retained properties, nulls optionals, and strips conditionals', () => {
  const schema = deriveCodexOutputSchema({
    type: 'object',
    additionalProperties: false,
    required: ['fixed'],
    properties: {
      fixed: { type: 'string' },
      optional: { type: 'string', enum: ['x'] },
      other_values: { type: 'object', additionalProperties: { type: 'string' } },
    },
    if: { required: ['fixed'] },
    then: { required: ['optional'] },
    dependentRequired: { fixed: ['optional'] },
    anyOf: [{ required: ['fixed'] }],
  });
  assert.deepEqual(schema.required, ['fixed', 'optional', 'other_values']);
  assert.deepEqual(schema.properties?.optional, {
    type: ['string', 'null'],
    enum: ['x', null],
  });
  assert.deepEqual(schema.properties?.other_values, {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  });
  for (const key of ['if', 'then', 'dependentRequired', 'anyOf']) assert.equal(key in schema, false);
});

test('v2 contract derives to a provider-safe schema for still and video', () => {
  const contract = loadTasteContract(v2FixturePath);
  const unsupported = new Set([
    'const',
    'if',
    'then',
    'else',
    'dependentRequired',
    'dependentSchemas',
    'anyOf',
    'minItems',
    'maxItems',
    'minLength',
    'maxLength',
    'uniqueItems',
    'pattern',
    'format',
  ]);
  for (const kind of ['still', 'video'] as const) {
    const provider = deriveCodexOutputSchema(contract.schemaFor(kind));
    const violations: string[] = [];
    const visit = (value: unknown, location: string): void => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, `${location}[${index}]`));
        return;
      }
      if (!value || typeof value !== 'object') return;
      const object = value as Record<string, unknown>;
      for (const [key, child] of Object.entries(object)) {
        if (unsupported.has(key)) violations.push(`${location}.${key}`);
        visit(child, `${location}.${key}`);
      }
      const type = object.type;
      if (type === 'array' || (Array.isArray(type) && type.includes('array'))) {
        const items = object.items;
        if (!items || typeof items !== 'object' || Array.isArray(items) || !('type' in items)) {
          violations.push(`${location}.items must be a typed schema`);
        }
      }
    };
    visit(provider, '$');
    assert.deepEqual(violations, [], `${kind} provider schema violations`);
    assert.deepEqual(provider.required, Object.keys(provider.properties as Record<string, unknown>));
    assert.equal(provider.additionalProperties, false);
    const source = contract.schemaFor(kind);
    const sourceRequired = new Set(
      Array.isArray(source.required)
        ? source.required.filter((key): key is string => typeof key === 'string')
        : [],
    );
    const providerProperties = provider.properties as Record<string, unknown>;
    const sourceProperties = source.properties as Record<string, JsonObject>;
    for (const [key, child] of Object.entries(sourceProperties)) {
      if (key === 'other_values') continue;
      if (sourceRequired.has(key) || !(key in providerProperties)) continue;
      const providerChild = providerProperties[key] as JsonObject;
      assert.ok(
        Array.isArray(providerChild.type) && providerChild.type.includes('null'),
        `${kind}.${key} should remain nullable in the provider projection`,
      );
      if (Array.isArray(child.enum)) {
        assert.ok(Array.isArray(providerChild.enum) && providerChild.enum.includes(null), `${kind}.${key} enum should include null`);
      }
    }
    const expectedOtherFields = kind === 'still'
      ? ['accent_hue', 'dimensionality', 'elements', 'layout', 'mood', 'motifs', 'palette', 'surface_type', 'type_treatment']
      : [
        'accent_hue', 'dimensionality', 'elements', 'layout', 'mood', 'motifs',
        'motion_devices', 'motion_easing', 'motion_pacing', 'motion_role',
        'motion_transition', 'palette', 'surface_type', 'type_treatment',
      ];
    const otherValues = providerProperties.other_values as JsonObject;
    assert.deepEqual(Object.keys(otherValues.properties as Record<string, unknown>), expectedOtherFields);
    assert.deepEqual(otherValues.required, expectedOtherFields);
    assert.equal(otherValues.additionalProperties, false);
    for (const field of expectedOtherFields) {
      assert.deepEqual((otherValues.properties as Record<string, unknown>)[field], { type: ['string', 'null'] });
    }
    if (kind === 'video') assert.deepEqual(provider.properties?.media_kind, { enum: ['video'], type: 'string' });
  }
});

test('provider schema adds a type to unconstrained or enum-only array items', () => {
  assert.deepEqual(deriveCodexOutputSchema({ type: 'array' }), {
    type: 'array',
    items: { type: 'string' },
  });
  assert.deepEqual(deriveCodexOutputSchema({
    type: 'array',
    items: { enum: ['x', 'y'], minLength: 1 },
  }), {
    type: 'array',
    items: { enum: ['x', 'y'], type: 'string' },
  });
});

test('active Codex argv uses a temp output schema and removes its inline schema block', () => {
  const contract = loadTasteContract(fixturePath);
  const built = buildVisionArgv(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, engine: 'codex' },
  );
  const schemaIndex = built.argv.indexOf('--output-schema');
  assert.notEqual(schemaIndex, -1);
  const schemaPath = built.argv[schemaIndex + 1];
  assert.ok(schemaPath && fs.existsSync(schemaPath));
  assert.equal(built.prompt.includes('Your output MUST conform to this JSON Schema'), false);
  const providerSchema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as { required?: string[] };
  assert.equal(providerSchema.required?.includes('subtype'), true);
  fs.rmSync(path.dirname(schemaPath), { recursive: true, force: true });
});

test('Codex taste argv disables inherited MCP servers with a config override', () => {
  const contract = loadTasteContract(fixturePath);
  const built = buildVisionArgv(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, engine: 'codex' },
  );
  const configOverrides = built.argv.flatMap((value, index) => value === '-c' ? [built.argv[index + 1]] : []);
  assert.ok(configOverrides.includes('mcp_servers={}'));
  assert.equal(built.argv.includes('--ignore-user-config'), false);
});

test('Codex provider schema can be disabled by option or environment', () => {
  const contract = loadTasteContract(fixturePath);
  const optionBuilt = buildVisionArgv(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, engine: 'codex', noOutputSchema: true },
  );
  assert.equal(optionBuilt.argv.includes('--output-schema'), false);
  assert.match(optionBuilt.prompt, /Your output MUST conform to this JSON Schema/);

  const previous = process.env.FT_TASTE_NO_OUTPUT_SCHEMA;
  process.env.FT_TASTE_NO_OUTPUT_SCHEMA = '1';
  try {
    const envBuilt = buildVisionArgv(
      { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
      { contract, engine: 'codex' },
    );
    assert.equal(envBuilt.argv.includes('--output-schema'), false);
    assert.match(envBuilt.prompt, /Your output MUST conform to this JSON Schema/);
  } finally {
    if (previous === undefined) delete process.env.FT_TASTE_NO_OUTPUT_SCHEMA;
    else process.env.FT_TASTE_NO_OUTPUT_SCHEMA = previous;
  }
});

test('Codex schema rejection retries with the inline schema and returns the validated record', async () => {
  const contract = loadTasteContract(fixturePath);
  const calls: Array<{ args: readonly string[] }> = [];
  let attempt = 0;
  const spawn = ((command: string, args: readonly string[], spawnOptions: { cwd?: string }) => {
    calls.push({ args });
    const child = new StubChild();
    queueMicrotask(() => {
      if (attempt++ === 0) {
        child.stderr.emit('data', 'provider rejected output schema: unsupported keyword');
        child.emit('close', 2, null);
      } else {
        child.stdout.emit('data', JSON.stringify(resultEvent(stillRecord())));
        child.emit('close', 0, null);
      }
    });
    return child;
  }) as VisionSpawn;
  const result = await runVisionCall(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, engine: 'codex', spawnImpl: spawn },
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.args.includes('--output-schema'), true);
  assert.equal(calls[1]?.args.includes('--output-schema'), false);
});

test('Codex schema rejection is remembered once for the rest of a batch', async () => {
  const contract = loadTasteContract(fixturePath);
  const calls: Array<{ args: readonly string[] }> = [];
  let attempt = 0;
  const spawn = ((_command: string, args: readonly string[]) => {
    calls.push({ args });
    const child = new StubChild();
    queueMicrotask(() => {
      if (attempt++ === 0) {
        child.stderr.emit('data', 'provider rejected output schema: unsupported keyword');
        child.emit('close', 2, null);
      } else {
        child.stdout.emit('data', JSON.stringify(resultEvent(stillRecord())));
        child.emit('close', 0, null);
      }
    });
    return child;
  }) as VisionSpawn;
  const writes: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  try {
    const results = await runVisionBatch(
      [
        { mediaKind: 'still', imagePath: '/tmp/media/a.png' },
        { mediaKind: 'still', imagePath: '/tmp/media/b.png' },
      ],
      { contract, engine: 'codex', spawnImpl: spawn },
    );
    assert.equal(results.every((result) => result.ok), true);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0]?.args.includes('--output-schema'), true);
  assert.equal(calls[1]?.args.includes('--output-schema'), false);
  assert.equal(calls[2]?.args.includes('--output-schema'), false);
  assert.equal(writes.filter((line) => line.includes('Taste provider rejected --output-schema')).length, 1);
});

test('Codex model-refresh and MCP transport signatures classify as spawn and retry once', async () => {
  const contract = loadTasteContract(fixturePath);
  assert.equal(isCodexStartupFailure(CODEX_STARTUP_FAILURE_MARKERS[0]), true);
  assert.equal(isCodexStartupFailure(`${CODEX_STARTUP_FAILURE_MARKERS[1]} ... MCP HTTP header`), true);
  const calls: Array<{ args: readonly string[] }> = [];
  let attempt = 0;
  const spawn = ((_command: string, args: readonly string[]) => {
    calls.push({ args });
    const child = new StubChild();
    queueMicrotask(() => {
      if (attempt++ === 0) {
        child.stderr.emit('data', CODEX_STARTUP_FAILURE_MARKERS[1]);
        child.emit('close', 1, null);
      } else {
        child.stdout.emit('data', JSON.stringify(resultEvent(stillRecord())));
        child.emit('close', 0, null);
      }
    });
    return child;
  }) as VisionSpawn;
  const result = await runVisionCall(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, engine: 'codex', spawnImpl: spawn },
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.match(String(result.retryReason), /Transport channel closed/);
});

test('repair feedback is appended to the vision prompt', () => {
  const contract = loadTasteContract(fixturePath);
  const built = buildVisionArgv(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, engine: 'codex', repairError: 'Your previous record was rejected: $.subtype is required.' },
  );
  assert.match(built.prompt, /Your previous record was rejected: \$\.subtype is required\./);
});

test('claude argv strips the interactive environment for headless calls', () => {
  const argv = claudeArgv('tag this image', '{}');
  for (const flag of [
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--exclude-dynamic-system-prompt-sections',
    '--no-chrome',
  ]) {
    assert.equal(argv.includes(flag), true, `missing ${flag}`);
  }
  const mcpConfigIndex = argv.indexOf('--mcp-config');
  assert.notEqual(mcpConfigIndex, -1);
  assert.equal(argv[mcpConfigIndex + 1], '{"mcpServers":{}}');
});

test('video argv names poster and montage, and carries the video schema', () => {
  const contract = loadTasteContract(fixturePath);
  const built = buildVisionArgv(
    { mediaKind: 'video', posterPath: '/tmp/media/poster.png', montagePath: '/tmp/media/montage.png' },
    { contract, engine: 'codex' },
  );
  assert.equal((built.argv.join('\n').match(/\/tmp\/media\/poster\.png/g) ?? []).length, 1);
  assert.equal((built.argv.join('\n').match(/\/tmp\/media\/montage\.png/g) ?? []).length, 1);
  assert.equal(built.argv.includes(SYSTEM_PROMPT), false); // Codex carries it in stdin.
  assert.equal(built.prompt.includes(SYSTEM_PROMPT), true);
  assert.equal(built.prompt.includes('Your output MUST conform to this JSON Schema'), false);
  assert.equal(built.argv.includes('--output-schema'), true);
});

test('codex plain JSON output uses the same validation path', async () => {
  const contract = loadTasteContract(fixturePath);
  const fake = stubSpawn(videoRecord());
  const result = await runVisionCall(
    { mediaKind: 'video', posterPath: '/tmp/media/poster.png', montagePath: '/tmp/media/montage.png' },
    { contract, engine: 'codex', spawnImpl: fake.spawn },
  );
  assert.equal(result.ok, true);
  assert.equal(fake.calls[0]?.command, 'codex');
});

test('codex JSONL agent message and turn usage derive luna cost', async () => {
  const contract = loadTasteContract(fixturePath);
  const output = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'codex-one-events.jsonl'), 'utf8');
  const fake = stubSpawn(output);
  const result = await runVisionCall(
    { mediaKind: 'still', imagePath: '/tmp/media/still.png' },
    { contract, engine: 'codex', model: 'gpt-5.6-luna', spawnImpl: fake.spawn },
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.costSource, 'derived');
    assert.equal(result.costUsd, 0.00400276);
    assert.deepEqual(result.usage, {
      inputTokens: 22049,
      cachedInputTokens: 5888,
      cacheWriteInputTokens: 0,
      outputTokens: 544,
      reasoningOutputTokens: 313,
    });
  }
  assert.equal(fake.calls[0]?.args.includes('--json'), true);
});

test('unknown codex model has zero cost and unknown source', () => {
  const output = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'codex-one-events.jsonl'), 'utf8');
  const parsed = extractVisionResult(output, true, { engine: 'codex', model: 'future-model' });
  assert.equal(parsed.costUsd, 0);
  assert.equal(parsed.costSource, 'unknown');
  assert.deepEqual(deriveCodexCost(parsed.usage, 'future-model'), { costUsd: 0, costSource: 'unknown' });
});

test('claude usage is passed through when reported', () => {
  const parsed = extractVisionResult(JSON.stringify(resultEvent(stillRecord(), {
    usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 4 },
  })));
  assert.deepEqual(parsed.usage, {
    inputTokens: 10,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 2,
    outputTokens: 4,
    reasoningOutputTokens: 0,
  });
  assert.equal(parsed.costSource, 'reported');
});

test('dry run returns argv without spawning', async () => {
  const contract = loadTasteContract(fixturePath);
  let spawned = false;
  const result = await runVisionCall(
    { mediaKind: 'still', imagePath: '/tmp/fake/still.png' },
    {
      contract,
      dryRun: true,
      spawnImpl: (() => {
        spawned = true;
        throw new Error('must not spawn');
      }) as VisionSpawn,
    },
  );
  assert.equal(spawned, false);
  assert.equal(result.dryRun, true);
  if (result.dryRun) assert.equal(result.argv[0], '-p');
});

test('fixture remains readable after tests', () => {
  assert.ok(fs.existsSync(fixturePath));
});
