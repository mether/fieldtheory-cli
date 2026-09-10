/**
 * Schema-constrained vision calls for arrival-time taste tagging.
 *
 * The regular engine is text-only, so this sibling owns the vision-specific
 * CLI arguments, media attachments, structured result parsing, and failure
 * classification. The child process is injectable to keep tests offline.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  redactSecrets,
  resolveEngine,
  type ResolvedEngine,
} from './engine.js';
import {
  prompt as activePrompt,
  schemaFor as activeSchemaFor,
  validateRecord as activeValidateRecord,
  validateRecordDetailed as activeValidateRecordDetailed,
  type JsonObject,
  type JsonValue,
  type LoadedTasteContract,
  type MediaKind,
  type TasteValidationErrorDetails,
  type TasteValidationResult,
  TasteValidationError,
} from './taste-contract.js';

export const VISION_TIMEOUT_MS = 300_000;
export const VISION_RETRY_BACKOFF_MS = 100;

/** Codex startup errors caused by model refresh or an inherited MCP server. */
export const CODEX_STARTUP_FAILURE_MARKERS = [
  'codex_models_manager::manager: failed to refresh available models: timeout waiting for child process to exit',
  'rmcp::transport::worker: worker quit with fatal: Transport channel closed',
] as const;

export function isCodexStartupFailure(value: string): boolean {
  return (
    /codex_models_manager::manager:[\s\S]*failed to refresh available models:[\s\S]*timeout waiting for child process to exit/i.test(value)
    || /rmcp::transport::worker:[\s\S]*worker quit with fatal:[\s\S]*transport channel closed/i.test(value)
  );
}

/** Fast-path markers for a provider/session limit. */
export const LIMIT_MARKERS = [
  'rate_limit',
  'rate limit',
  'usage limit',
  'session limit',
  'limit reached',
  'quota',
  'overloaded',
  'insufficient credit',
  'resets at',
] as const;

/** Keep this short: the default Claude system prompt is needlessly expensive. */
export const SYSTEM_PROMPT =
  'You are a design-reference tagger. Read the image you are given and return one JSON record via the StructuredOutput tool. Do nothing else.';

export const VISION_SYSTEM_PROMPT = SYSTEM_PROMPT;

export type VisionEngineName = 'claude' | 'codex';
export type VisionFailureClass = 'limit' | 'invalid' | 'refused' | 'timeout' | 'spawn';

/** Provider-reported token usage for one vision call. */
export interface VisionUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

/** The media fields accepted from the worklist and frame extractor. */
export interface VisionMediaEntry {
  mediaKind?: MediaKind;
  media_kind?: MediaKind;
  imagePath?: string;
  image_path?: string;
  posterPath?: string;
  poster_path?: string;
  poster?: string;
  posterFramePath?: string;
  poster_frame_path?: string;
  montagePath?: string;
  montage_path?: string;
  montage?: string;
  montageFramePath?: string;
  montage_frame_path?: string;
  localPath?: string;
  local_path?: string;
  imagePaths?: string[];
  image_paths?: string[];
  caption?: string;
  mediaDir?: string;
  media_dir?: string;
}

export interface VisionContract {
  prompt: string;
  schemaFor(mediaKind: MediaKind): JsonObject;
  validateRecord(record: unknown, mediaKind: MediaKind): JsonObject;
  validateRecordDetailed?(record: unknown, mediaKind: MediaKind): TasteValidationResult;
}

export type VisionSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface VisionEngineOptions {
  /** Contract loaded by U3. If omitted, the active contract is used. */
  contract?: VisionContract | LoadedTasteContract;
  engine?: VisionEngineName | ResolvedEngine;
  model?: string;
  effort?: string;
  mediaDir?: string;
  timeoutMs?: number;
  spawnImpl?: VisionSpawn;
  /** Backwards-compatible spelling for callers that name the seam directly. */
  spawn?: VisionSpawn;
  /** Validation feedback for one repair retry, appended to the model prompt. */
  repairError?: string;
  /** Disable Codex's provider-side output schema and retain the inline schema. */
  noOutputSchema?: boolean;
  /** Shared by one run so a provider rejection switches later calls to inline. */
  outputSchemaState?: VisionOutputSchemaState;
  dryRun?: boolean;
}

export interface VisionOutputSchemaState {
  rejected: boolean;
  noticePrinted: boolean;
  schemaProbe?: Promise<void>;
}

export interface VisionDryRun {
  dryRun: true;
  engine: VisionEngineName;
  argv: string[];
  prompt: string;
  cwd: string;
  mediaKind: MediaKind;
}

export interface VisionSuccess {
  ok: true;
  status: 'success';
  engine: string;
  mediaKind: MediaKind;
  record: JsonObject;
  costUsd: number;
  totalCostUsd: number;
  usage?: VisionUsage;
  normalised?: string[];
  retryReason?: string;
  costSource: 'reported' | 'derived' | 'unknown';
}

export interface VisionFailure {
  ok: false;
  status: 'failed';
  engine: string;
  mediaKind: MediaKind;
  failure: VisionFailureClass;
  /** Alias useful to callers that distinguish this from a domain error. */
  failureClass: VisionFailureClass;
  error: string;
  costUsd: number;
  totalCostUsd: number;
  usage?: VisionUsage;
  validationError?: VisionValidationError;
  retryReason?: string;
  costSource: 'reported' | 'derived' | 'unknown';
}

export interface VisionValidationError {
  code: string;
  details: TasteValidationErrorDetails;
  message: string;
}

export type VisionResult = VisionSuccess | VisionFailure;

interface VisionPaths {
  kind: MediaKind;
  paths: string[];
  cwd: string;
}

interface BuiltVisionCall {
  argv: string[];
  prompt: string;
  cwd: string;
  engine: VisionEngineName;
  mediaKind: MediaKind;
  outputSchemaPath?: string;
}

interface ParsedEvent {
  record?: unknown;
  costUsd: number;
  usage?: VisionUsage;
  costSource: 'reported' | 'derived' | 'unknown';
  isError: boolean;
  subtype?: string;
  resultText: string;
  error?: string;
}

export interface VisionPrice {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

/** Prices are USD per million tokens, keyed by model prefix. */
export const CODEX_PRICES: Record<string, VisionPrice> = {
  'gpt-5.6-luna': { input: 0.20, cached: 0.02, cacheWrite: 0.25, output: 1.20 },
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mediaKindOf(entry: VisionMediaEntry): MediaKind {
  const kind = entry.mediaKind ?? entry.media_kind ?? 'still';
  if (kind !== 'still' && kind !== 'video') {
    throw new Error(`Unsupported taste media kind: ${String(kind)}`);
  }
  return kind;
}

function rawPathsOf(entry: VisionMediaEntry, kind: MediaKind): string[] {
  const listed = entry.imagePaths ?? entry.image_paths;
  const poster = entry.posterPath ?? entry.poster_path ?? entry.posterFramePath ?? entry.poster_frame_path ?? entry.poster
    ?? entry.imagePath ?? entry.image_path ?? entry.localPath ?? entry.local_path;
  const montage = entry.montagePath ?? entry.montage_path ?? entry.montageFramePath ?? entry.montage_frame_path ?? entry.montage;
  if (kind === 'video') {
    const paths = listed?.length ? [...listed] : [poster ?? '', montage ?? ''];
    if (!paths[0] || !paths[1]) throw new Error('Video taste entry requires poster and montage paths.');
    return paths.slice(0, 2);
  }
  const still = listed?.[0] ?? poster;
  if (!still) throw new Error('Still taste entry requires an image path.');
  return [still];
}

function mediaPaths(entry: VisionMediaEntry, options: VisionEngineOptions): VisionPaths {
  const kind = mediaKindOf(entry);
  const rawPaths = rawPathsOf(entry, kind);
  const requestedDir = options.mediaDir ?? entry.mediaDir ?? entry.media_dir;
  const cwd = path.resolve(requestedDir ?? path.dirname(path.resolve(rawPaths[0]!)));
  const paths = rawPaths.map((raw) => path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwd, raw));
  return { kind, paths, cwd };
}

function contractFor(options: VisionEngineOptions): VisionContract {
  if (options.contract) return options.contract;
  return {
    prompt: activePrompt,
    schemaFor: activeSchemaFor,
    validateRecord: activeValidateRecord,
    validateRecordDetailed: activeValidateRecordDetailed,
  };
}

function captionOf(entry: VisionMediaEntry): string {
  return (entry.caption ?? '').trim().slice(0, 600);
}

/** Assemble the prompt, including explicit Read instructions for every image. */
export function buildVisionPrompt(
  entry: VisionMediaEntry,
  options: VisionEngineOptions = {},
): string {
  const { kind, paths } = mediaPaths(entry, options);
  const contract = contractFor(options);
  const read = kind === 'video'
    ? `Read the poster frame at ${paths[0]} and the motion montage at ${paths[1]} before you answer.`
    : `Read the image at ${paths[0]} before you answer.`;
  return [
    contract.prompt.trim(),
    read,
    `Advisory caption (the pixels win if it disagrees): ${captionOf(entry)}`,
    ...(options.repairError ? [options.repairError] : []),
  ].filter(Boolean).join('\n\n');
}

function schemaString(entry: VisionMediaEntry, options: VisionEngineOptions): string {
  const kind = mediaKindOf(entry);
  return JSON.stringify(contractFor(options).schemaFor(kind));
}

const CONDITIONAL_SCHEMA_KEYS = new Set([
  'if',
  'then',
  'else',
  'dependentRequired',
  'dependentSchemas',
  'anyOf',
]);

/** Keywords accepted by Codex/OpenAI strict structured outputs. */
const PROVIDER_SCHEMA_KEYS = new Set([
  'type',
  'enum',
  'items',
  'properties',
  'required',
  'additionalProperties',
  'description',
  'title',
]);

function isFreeObjectSchema(value: unknown): boolean {
  if (!isObject(value) || value.type !== 'object') return false;
  return isObject(value.additionalProperties);
}

function schemaAllowsOther(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (Array.isArray(value.enum) && value.enum.includes('other')) return true;
  return isObject(value.items)
    && Array.isArray(value.items.enum)
    && value.items.enum.includes('other');
}

function otherValueSchema(sourceProperties: Record<string, unknown> | undefined): JsonObject {
  const properties: JsonObject = {};
  for (const [field, fieldSchema] of Object.entries(sourceProperties ?? {})) {
    if (!schemaAllowsOther(fieldSchema)) continue;
    properties[field] = { type: ['string', 'null'] };
  }
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function nullableProviderNode(node: JsonObject): JsonObject {
  const output = structuredClone(node) as JsonObject;
  const type = output.type;
  if (typeof type === 'string') {
    output.type = [type, 'null'];
  } else if (Array.isArray(type)) {
    const types = type.filter((value): value is string => typeof value === 'string');
    if (!types.includes('null')) types.push('null');
    output.type = types;
  } else {
    output.type = ['null'];
  }
  if (Array.isArray(output.enum) && !output.enum.some((value) => value === null)) {
    output.enum = [...output.enum, null];
  }
  return output;
}

function inferredType(node: JsonObject): JsonValue {
  if (isObject(node.properties) || 'additionalProperties' in node) return 'object';
  if ('items' in node) return 'array';
  if (Array.isArray(node.enum)) {
    const types = new Set(node.enum.map((value) => (
      value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    )));
    if (types.size === 1) return [...types][0] as string;
    if (types.size > 1 && types.has('null')) {
      types.delete('null');
      if (types.size === 1) return [([...types][0] as string), 'null'];
    }
  }
  return 'string';
}

/**
 * Convert a contract schema to the strict subset accepted by Codex/OpenAI
 * structured outputs. The contract remains authoritative for validation; this
 * variant only describes what the provider may emit.
 */
export function deriveCodexOutputSchema(schema: JsonObject): JsonObject {
  const deriveNode = (value: unknown, optional = false): JsonValue => {
    if (Array.isArray(value)) return value.map((item) => deriveNode(item));
    if (!isObject(value)) return value as JsonValue;

    const output: JsonObject = {};
    const sourceProperties = isObject(value.properties) ? value.properties : undefined;
    const sourceRequired = new Set(
      Array.isArray(value.required)
        ? value.required.filter((key): key is string => typeof key === 'string')
        : [],
    );

    for (const [key, child] of Object.entries(value)) {
      if (CONDITIONAL_SCHEMA_KEYS.has(key)
        || (key !== 'const' && !PROVIDER_SCHEMA_KEYS.has(key))
        || key === 'required' || key === 'properties' || key === 'additionalProperties') {
        continue;
      }
      if (key === 'const') {
        // const is useful to the contract validator but is not in the provider
        // subset; enum expresses the same constraint for one value.
        output.enum = [child as JsonValue];
        continue;
      }
      output[key] = deriveNode(child);
    }

    if (sourceProperties) {
      const properties: JsonObject = {};
      for (const [key, child] of Object.entries(sourceProperties)) {
        // OpenAI's strict mode does not support arbitrary-key object schemas.
        // Project the contract's free-form escape hatch into a closed object
        // whose keys are derived from the fields that allow the `other` value.
        // Keep it required so the provider emits nulls for unused dimensions.
        if (key === 'other_values' && isFreeObjectSchema(child)) {
          properties[key] = otherValueSchema(sourceProperties);
          continue;
        }
        const childSchema = deriveNode(child, !sourceRequired.has(key));
        if (isObject(childSchema)) properties[key] = childSchema as JsonObject;
      }
      output.properties = properties;
      output.required = Object.keys(properties);
      output.additionalProperties = false;
    } else if (value.type === 'object' || isObject(value.additionalProperties)) {
      output.additionalProperties = false;
    }

    if (output.type === 'array') {
      // Codex rejects arrays without a typed items schema. Tuple schemas and
      // unconstrained arrays are contract-valid but need a provider fallback.
      if (!isObject(output.items)) output.items = { type: 'string' };
      else if (!('type' in output.items)) output.items.type = inferredType(output.items);
    }
    if (!('type' in output)) output.type = inferredType(output);

    return optional ? nullableProviderNode(output) : output;
  };

  const derived = deriveNode(schema);
  if (!isObject(derived)) throw new Error('Taste record schema must be an object.');
  return derived as JsonObject;
}

/** Alias used by callers that refer to the provider schema generically. */
export const deriveProviderSchema = deriveCodexOutputSchema;

function outputSchemaDisabled(options: VisionEngineOptions): boolean {
  return options.noOutputSchema === true || process.env.FT_TASTE_NO_OUTPUT_SCHEMA === '1';
}

function writeCodexOutputSchema(schema: JsonObject): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ft-taste-schema-'));
  const filePath = path.join(directory, 'record.schema.json');
  writeFileSync(filePath, `${JSON.stringify(deriveCodexOutputSchema(schema))}\n`, 'utf8');
  return filePath;
}

function cleanupOutputSchema(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    rmSync(path.dirname(filePath), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; the file lives in a dedicated system temp folder.
  }
}

function engineNameOf(engine: VisionEngineName | ResolvedEngine | undefined): VisionEngineName {
  if (!engine) return 'claude';
  return typeof engine === 'string' ? engine : engine.name as VisionEngineName;
}

function engineModelOf(engine: VisionEngineName | ResolvedEngine | undefined, options: VisionEngineOptions): string | undefined {
  if (options.model) return options.model;
  return typeof engine === 'object' ? engine.model : undefined;
}

function engineEffortOf(engine: VisionEngineName | ResolvedEngine | undefined, options: VisionEngineOptions): string | undefined {
  if (options.effort) return options.effort;
  return typeof engine === 'object' ? engine.effort : undefined;
}

/**
 * Build the argv and cwd for one call. Claude receives the schema as an
 * inline JSON string. Codex has no compatible inline schema flag, so the
 * schema is included in its stdin prompt, matching fanout/run.sh.
 */
export function buildVisionArgv(
  entry: VisionMediaEntry,
  options: VisionEngineOptions = {},
): BuiltVisionCall {
  const engine = options.engine;
  const name = engineNameOf(engine);
  if (name !== 'claude' && name !== 'codex') throw new Error(`Unknown vision engine: ${name}`);
  const { kind, paths, cwd } = mediaPaths(entry, options);
  let prompt = buildVisionPrompt(entry, options);
  const schema = schemaString(entry, options);
  const model = engineModelOf(engine, options);
  const effort = engineEffortOf(engine, options);

  if (name === 'claude') {
    const argv = claudeArgv(prompt, schema, model, effort);
    return { argv, prompt, cwd, engine: name, mediaKind: kind };
  }

  let outputSchemaPath: string | undefined;
  if (outputSchemaDisabled(options)) {
    prompt = `${SYSTEM_PROMPT}\n\n${prompt}\n\nYour output MUST conform to this JSON Schema (return JSON only):\n${schema}`;
  } else {
    outputSchemaPath = writeCodexOutputSchema(contractFor(options).schemaFor(kind));
    prompt = `${SYSTEM_PROMPT}\n\n${prompt}`;
  }
  const argv = [
    'exec',
    '--json',
    ...(model ? ['-m', model] : []),
    ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    // Taste calls must not inherit the user's MCP servers. In particular,
    // parallel calls otherwise contend while MCP HTTP headers are refreshed.
    '-c', 'mcp_servers={}',
    '--ephemeral',
    '-C', cwd,
    '--skip-git-repo-check',
    ...(outputSchemaPath ? ['--output-schema', outputSchemaPath] : []),
    '-i', paths[0]!,
    ...(kind === 'video' ? ['-i', paths[1]!] : []),
    '-s', 'read-only',
    '-',
  ];
  return { argv, prompt, cwd, engine: name, mediaKind: kind, ...(outputSchemaPath ? { outputSchemaPath } : {}) };
}

/** Alias retained for callers that use the runner terminology. */
export const visionArgv = buildVisionArgv;
export const buildPrompt = buildVisionPrompt;

/** Pure Claude invocation shape, kept public for dry-run and contract tests. */
export function claudeArgv(
  prompt: string,
  schema: JsonObject | string,
  model?: string,
  effort?: string,
): string[] {
  const schemaText = typeof schema === 'string' ? schema : JSON.stringify(schema);
  const argv = [
    '-p', prompt,
    '--output-format', 'json',
    '--json-schema', schemaText,
    '--tools', 'Read',
    '--permission-mode', 'bypassPermissions',
    '--system-prompt', SYSTEM_PROMPT,
  ];
  if (model) argv.push('--model', model);
  if (effort) argv.push('--effort', effort);
  // Measured headless tagging costs $0.28–$0.39 per still with the interactive environment.
  // That environment adds about 64k cache-write + 47k cache-read tokens to each call.
  // Lean flags reduce comparable calls to ~$0.02 while preserving OAuth login.
  argv.push(
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}',
    '--no-session-persistence',
    '--exclude-dynamic-system-prompt-sections',
    '--no-chrome',
  );
  return argv;
}

/** Dry-run convenience for callers that only need the argument vector. */
export function dryRunVision(
  entry: VisionMediaEntry,
  options: VisionEngineOptions = {},
): string[] {
  return buildVisionArgv(entry, { ...options, dryRun: true }).argv;
}

function parseJsonEvents(stdout: string): unknown[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    // Some CLI versions emit JSONL despite --output-format json.
    return trimmed.split('\n').flatMap((line) => {
      try { return [JSON.parse(line) as unknown]; } catch { return []; }
    });
  }
}

function tokenNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function usageFromRaw(raw: unknown, codex: boolean): VisionUsage | undefined {
  if (!isObject(raw)) return undefined;
  const usage: VisionUsage = {
    inputTokens: tokenNumber(raw.input_tokens),
    cachedInputTokens: tokenNumber(raw.cached_input_tokens ?? raw.cache_read_input_tokens),
    cacheWriteInputTokens: tokenNumber(raw.cache_write_input_tokens ?? raw.cache_creation_input_tokens),
    outputTokens: tokenNumber(raw.output_tokens),
    reasoningOutputTokens: tokenNumber(raw.reasoning_output_tokens),
  };
  // A usage object with none of the known counters is not a reported usage
  // record.  This keeps the field optional for older Claude responses.
  if (!codex && !('input_tokens' in raw) && !('output_tokens' in raw)
    && !('cache_read_input_tokens' in raw) && !('cache_creation_input_tokens' in raw)) return undefined;
  if (codex && !('input_tokens' in raw) && !('output_tokens' in raw)
    && !('cached_input_tokens' in raw) && !('cache_write_input_tokens' in raw)) return undefined;
  return usage;
}

function codexPriceTable(): Record<string, VisionPrice> {
  const table: Record<string, VisionPrice> = { ...CODEX_PRICES };
  const raw = process.env.FT_TASTE_PRICE_JSON?.trim();
  if (!raw) return table;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) return table;
    for (const [model, value] of Object.entries(parsed)) {
      if (!isObject(value)) continue;
      const prices = {
        input: Number(value.input),
        cached: Number(value.cached),
        cacheWrite: Number(value.cacheWrite),
        output: Number(value.output),
      };
      if (Object.values(prices).every((price) => Number.isFinite(price) && price >= 0)) table[model] = prices;
    }
  } catch {
    // Invalid environment overrides are ignored; an unknown model remains
    // explicitly marked unknown below.
  }
  return table;
}

function priceForModel(model: string | undefined): VisionPrice | undefined {
  if (!model) return undefined;
  const table = codexPriceTable();
  const key = Object.keys(table)
    .filter((prefix) => model.startsWith(prefix))
    .sort((a, b) => b.length - a.length)[0];
  return key ? table[key] : undefined;
}

export function deriveCodexCost(usage: VisionUsage | undefined, model?: string): {
  costUsd: number;
  costSource: 'derived' | 'unknown';
} {
  const prices = priceForModel(model);
  if (!prices || !usage) return { costUsd: 0, costSource: 'unknown' };
  const uncachedInput = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const costUsd = (
    uncachedInput * prices.input
    + usage.cachedInputTokens * prices.cached
    + usage.cacheWriteInputTokens * prices.cacheWrite
    + usage.outputTokens * prices.output
  ) / 1_000_000;
  return { costUsd, costSource: 'derived' };
}

function parseAgentMessageRecord(events: unknown[]): unknown | undefined {
  for (const event of [...events].reverse()) {
    if (!isObject(event)) continue;
    const item = event.item;
    if (event.type === 'item.completed' && isObject(item) && item.type === 'agent_message') {
      const text = typeof item.text === 'string' ? item.text : '';
      try {
        const parsed: unknown = JSON.parse(text.trim());
        if (isObject(parsed)) return parsed;
      } catch {
        // Keep looking in case a later event carries a parseable last message.
      }
    }
    // A few codex versions expose the -o/last-message payload directly.
    if (event.type === 'last_message' || event.type === 'agent_message') {
      const text = typeof event.text === 'string' ? event.text : '';
      try {
        const parsed: unknown = JSON.parse(text.trim());
        if (isObject(parsed)) return parsed;
      } catch {}
    }
  }
  return undefined;
}

/** Pull structured output, cost, and provider status from a result event. */
export function extractVisionResult(
  stdout: string,
  allowBareRecord = false,
  options: { model?: string; engine?: VisionEngineName } | string = {},
): ParsedEvent {
  const parseOptions = typeof options === 'string' ? { model: options, engine: 'codex' as const } : options;
  const events = parseJsonEvents(stdout);
  const result = [...events].reverse().find((event) => isObject(event) && event.type === 'result');
  if (!result || !isObject(result)) {
    if (parseOptions.engine === 'codex' || allowBareRecord) {
      const usageEvent = [...events].reverse().find((event) => isObject(event) && event.type === 'turn.completed');
      const usage = usageEvent && isObject(usageEvent) ? usageFromRaw(usageEvent.usage, true) : undefined;
      const record = parseOptions.engine === 'codex' ? parseAgentMessageRecord(events) : undefined;
      const bare = record ?? (allowBareRecord
        ? [...events].reverse().find((event) => isObject(event) && !('type' in event))
        : undefined);
      if (bare && isObject(bare)) {
        const derived = parseOptions.engine === 'codex' ? deriveCodexCost(usage, parseOptions.model) : { costUsd: 0, costSource: 'unknown' as const };
        return { costUsd: derived.costUsd, costSource: derived.costSource, usage, isError: false, subtype: 'success', resultText: '', record: bare };
      }
      if (parseOptions.engine === 'codex' && usage) {
        const derived = deriveCodexCost(usage, parseOptions.model);
        return { costUsd: derived.costUsd, costSource: derived.costSource, usage, isError: false, subtype: 'success', resultText: '', error: 'CLI response carried no agent message' };
      }
    }
    if (allowBareRecord) {
      const bare = [...events].reverse().find((event) => isObject(event) && !('type' in event));
      if (bare && isObject(bare)) {
        return { costUsd: 0, costSource: 'unknown', isError: false, subtype: 'success', resultText: '', record: bare };
      }
    }
    return { costUsd: 0, costSource: parseOptions.engine === 'codex' ? 'unknown' : 'reported', isError: false, resultText: '', error: 'CLI response carried no result event' };
  }
  const rawCost = result.total_cost_usd;
  const parsedCost = typeof rawCost === 'number' ? rawCost : Number(rawCost ?? 0);
  const costUsd = Number.isFinite(parsedCost) ? parsedCost : 0;
  const usage = usageFromRaw(result.usage, false);
  const resultText = typeof result.result === 'string' ? result.result : String(result.result ?? '');
  const isError = result.is_error === true;
  const subtype = typeof result.subtype === 'string' ? result.subtype : undefined;
  if (isError || (subtype && subtype !== 'success')) {
    return { costUsd, costSource: 'reported', usage, isError, subtype, resultText, error: resultText || subtype || 'vision CLI returned an error' };
  }
  if (!('structured_output' in result) || !isObject(result.structured_output)) {
    return { costUsd, costSource: 'reported', usage, isError, subtype, resultText, error: 'result event carried no structured_output' };
  }
  return { costUsd, costSource: 'reported', usage, isError, subtype, resultText, record: result.structured_output };
}

/** Alias matching the Python runner's helper. */
export const extractResult = extractVisionResult;

function lower(value: string): string {
  return value.toLowerCase();
}

function hasLimitMarker(value: string): boolean {
  const haystack = lower(value);
  return LIMIT_MARKERS.some((marker) => haystack.includes(marker));
}

function looksRefused(value: string): boolean {
  return /\b(refus(?:e|ed|al)|cannot assist|can't assist|unable to comply|content policy|safety policy|not able to help)\b/i.test(value);
}

function validationInfo(error: unknown): VisionValidationError | undefined {
  if (!(error instanceof TasteValidationError)) return undefined;
  return { code: error.code, details: error.details, message: error.message };
}

function failure(
  kind: VisionFailureClass,
  engine: string,
  mediaKind: MediaKind,
  error: string,
  costUsd = 0,
  usage?: VisionUsage,
  costSource: VisionFailure['costSource'] = engine.startsWith('claude') ? 'reported' : 'unknown',
  extras: Pick<VisionFailure, 'validationError' | 'retryReason'> = {},
): VisionFailure {
  return {
    ok: false,
    status: 'failed',
    engine,
    mediaKind,
    failure: kind,
    failureClass: kind,
    error,
    costUsd,
    totalCostUsd: costUsd,
    ...(usage ? { usage } : {}),
    ...(extras.validationError ? { validationError: extras.validationError } : {}),
    ...(extras.retryReason ? { retryReason: extras.retryReason } : {}),
    costSource,
  };
}

function defaultResolvedEngine(name: VisionEngineName): ResolvedEngine {
  return {
    name,
    config: { bin: name, args: (prompt: string) => [prompt] },
    label: name,
  };
}

async function resolveVisionEngine(
  options: VisionEngineOptions,
): Promise<ResolvedEngine> {
  if (typeof options.engine === 'object') return options.engine;
  const name = options.engine;
  // A custom spawner is an explicitly offline/test path; it does not need a
  // locally installed binary. Real calls always use engine.ts resolution.
  try {
    return await resolveEngine({
      ...(name ? { engine: name } : {}),
      model: options.model,
      effort: options.effort,
    });
  } catch (error) {
    if (options.spawnImpl ?? options.spawn) return defaultResolvedEngine(name ?? 'claude');
    throw error;
  }
}

function asText(chunk: unknown): string {
  return typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
}

function stderrTail(value: string): string {
  const bytes = Buffer.from(value, 'utf8');
  const clipped = bytes.length > 4_096
    ? `…${bytes.subarray(bytes.length - 4_096).toString('utf8')}`
    : value;
  return redactSecrets(clipped);
}

/** Run a single vision call, or return its argv when dryRun is set. */
async function runVisionCallOnce(
  entry: VisionMediaEntry,
  options: VisionEngineOptions = {},
): Promise<VisionResult | VisionDryRun> {
  if (options.dryRun) {
    const built = buildVisionArgv(entry, options);
    const { outputSchemaPath: _outputSchemaPath, ...dryRunBuilt } = built;
    const result: VisionDryRun = { dryRun: true, ...dryRunBuilt };
    cleanupOutputSchema(built.outputSchemaPath);
    return result;
  }
  const resolved = await resolveVisionEngine(options);
  const built = buildVisionArgv(entry, { ...options, engine: resolved });
  const spawnImpl = options.spawnImpl ?? options.spawn ?? spawn;
  const command = resolved.config.bin;
  let child: ChildProcess;
  try {
    child = spawnImpl(command, built.argv, {
      cwd: built.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    cleanupOutputSchema(built.outputSchemaPath);
    return failure('spawn', resolved.label, built.mediaKind, (error as Error).message);
  }
  const stdout: string[] = [];
  const stderr: string[] = [];
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  return await new Promise<VisionResult>((resolve) => {
    const finish = (result: VisionResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanupOutputSchema(built.outputSchemaPath);
      resolve(result);
    };
    const kill = (): void => {
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 2_000);
      killTimer.unref();
    };

    child.stdout?.on('data', (chunk: unknown) => stdout.push(asText(chunk)));
    child.stderr?.on('data', (chunk: unknown) => stderr.push(asText(chunk)));

    timer = setTimeout(() => {
      if (settled) return;
      kill();
      const detail = stderrTail(stderr.join(''));
      finish(failure(
        'timeout',
        resolved.label,
        built.mediaKind,
        `vision call timed out after ${options.timeoutMs ?? VISION_TIMEOUT_MS}ms${detail ? ` — ${detail}` : ''}`,
      ));
    }, options.timeoutMs ?? VISION_TIMEOUT_MS);

    child.on('error', (error: Error) => {
      finish(failure('spawn', resolved.label, built.mediaKind, error.message));
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      const out = stdout.join('');
      const err = stderr.join('');
      const startupDetail = `${err}\n${out}`;
      if (built.engine === 'codex' && isCodexStartupFailure(startupDetail)) {
        finish(failure('spawn', resolved.label, built.mediaKind, stderrTail(err || out || 'Codex startup failed')));
        return;
      }
      if (code !== 0) {
        if (built.outputSchemaPath && /\bschema\b/i.test(`${err}\n${out}`)) {
          const schemaState = options.outputSchemaState;
          if (schemaState) schemaState.rejected = true;
          if (!schemaState || !schemaState.noticePrinted) {
            if (schemaState) schemaState.noticePrinted = true;
            process.stderr.write('  Taste provider rejected --output-schema; retrying with inline schema.\n');
          }
          void runVisionCall(entry, { ...options, noOutputSchema: true }).then((fallback) => {
            if ('dryRun' in fallback) {
              finish(failure('spawn', resolved.label, built.mediaKind, 'inline schema fallback did not run'));
            } else {
              finish(fallback);
            }
          }).catch((error: unknown) => {
            finish(failure('spawn', resolved.label, built.mediaKind, error instanceof Error ? error.message : String(error)));
          });
          return;
        }
        const detail = stderrTail(err || out || `child exited with code ${code ?? 'null'}${signal ? ` (${signal})` : ''}`);
        finish(failure(hasLimitMarker(`${err}\n${out}`) ? 'limit' : (looksRefused(detail) ? 'refused' : 'spawn'), resolved.label, built.mediaKind, detail));
        return;
      }
      const parsed = extractVisionResult(out, built.engine === 'codex', {
        engine: built.engine,
        ...(resolved.model ? { model: resolved.model } : {}),
      });
      const combined = `${err}\n${parsed.resultText}\n${parsed.error ?? ''}`;
      if (hasLimitMarker(combined)) {
        finish(failure('limit', resolved.label, built.mediaKind, stderrTail((parsed.error ?? err) || 'provider limit reached'), parsed.costUsd, parsed.usage, parsed.costSource));
        return;
      }
      if (parsed.isError || parsed.subtype !== 'success') {
        const kind = looksRefused(combined) || parsed.isError ? 'refused' : 'invalid';
        finish(failure(kind, resolved.label, built.mediaKind, stderrTail((parsed.error ?? parsed.resultText) || 'vision call failed'), parsed.costUsd, parsed.usage, parsed.costSource));
        return;
      }
      if (!parsed.record) {
        finish(failure('invalid', resolved.label, built.mediaKind, stderrTail(parsed.error ?? 'CLI response carried no structured_output'), parsed.costUsd, parsed.usage, parsed.costSource));
        return;
      }
      try {
        const contract = contractFor(options);
        const validated = contract.validateRecordDetailed
          ? contract.validateRecordDetailed(parsed.record, built.mediaKind)
          : { record: contract.validateRecord(parsed.record, built.mediaKind), normalised: [] };
        finish({
          ok: true,
          status: 'success',
          engine: resolved.label,
          mediaKind: built.mediaKind,
          record: validated.record,
          costUsd: parsed.costUsd,
          totalCostUsd: parsed.costUsd,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
          ...(validated.normalised.length ? { normalised: validated.normalised } : {}),
          costSource: parsed.costSource,
        });
      } catch (error) {
        finish(failure(
          'invalid',
          resolved.label,
          built.mediaKind,
          stderrTail((error as Error).message),
          parsed.costUsd,
          parsed.usage,
          parsed.costSource,
          validationInfo(error) ? { validationError: validationInfo(error) } : {},
        ));
      }
    });

    // Claude receives its prompt in argv and only needs EOF. Codex mirrors
    // run.sh: '-' tells it to read the prompt from stdin.
    try {
      child.stdin?.end(built.engine === 'codex' ? built.prompt : undefined);
    } catch (error) {
      finish(failure('spawn', resolved.label, built.mediaKind, (error as Error).message));
    }
  });
}

/**
 * Run one vision call, serializing the first provider-schema probe within a
 * shared run. This prevents a concurrent batch from starting several calls
 * with a schema the provider has already rejected.
 */
async function runVisionCallBase(
  entry: VisionMediaEntry,
  options: VisionEngineOptions = {},
): Promise<VisionResult | VisionDryRun> {
  const schemaState = options.outputSchemaState;
  if (!schemaState || options.noOutputSchema) return runVisionCallOnce(entry, options);

  if (schemaState.schemaProbe) {
    await schemaState.schemaProbe;
    return runVisionCallOnce(
      entry,
      schemaState.rejected ? { ...options, noOutputSchema: true } : options,
    );
  }

  let releaseProbe!: () => void;
  schemaState.schemaProbe = new Promise<void>((resolve) => { releaseProbe = resolve; });
  try {
    return await runVisionCallOnce(entry, options);
  } finally {
    releaseProbe();
  }
}

export async function runVisionCall(
  entry: VisionMediaEntry,
  options: VisionEngineOptions = {},
): Promise<VisionResult | VisionDryRun> {
  const first = await runVisionCallBase(entry, options);
  if ('dryRun' in first || first.ok || first.retryReason || !first.engine.startsWith('codex')
      || first.failure !== 'spawn' || !isCodexStartupFailure(first.error)) {
    return first;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, VISION_RETRY_BACKOFF_MS));
  const retry = await runVisionCallBase(entry, options);
  if ('dryRun' in retry) return retry;
  return { ...retry, retryReason: first.error };
}

export const invokeVision = runVisionCall;
export const tagVisionEntry = runVisionCall;
export const classifyVision = runVisionCall;

/** Execute entries one at a time; concurrency is intentionally not exposed. */
export async function runVisionBatch(
  entries: VisionMediaEntry[],
  options: VisionEngineOptions = {},
): Promise<Array<VisionResult | VisionDryRun>> {
  const outputSchemaState = options.outputSchemaState ?? { rejected: false, noticePrinted: false };
  const results: Array<VisionResult | VisionDryRun> = [];
  for (const entry of entries) results.push(await runVisionCall(entry, { ...options, outputSchemaState }));
  return results;
}
