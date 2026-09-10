import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type MediaKind = 'still' | 'video';
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

interface TasteHashes extends JsonObject {
  vocabulary_sha256: string;
  prompt_sha256: string;
}

export interface TasteContractDocument extends JsonObject {
  contract_version: number;
  default_media_kind: MediaKind;
  media_kinds: MediaKind[];
  hashes: TasteHashes;
  prompt: string;
  record_schemas: Record<MediaKind, JsonObject>;
  vocabulary: JsonObject;
}

export interface LoadedTasteContract {
  contract: TasteContractDocument;
  path: string;
  prompt: string;
  schemaFor(mediaKind: MediaKind): JsonObject;
  validateRecord(record: unknown, mediaKind: MediaKind): JsonObject;
}

/** The prompt from the most recently loaded contract. */
export let prompt = '';

const SUPPORTED_CONTRACT_VERSIONS = new Set<number>([1, 2]);

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Encode the JSON subset used by the contract with recursively sorted keys.
 * Arrays retain their order; the contract deliberately contains no floats.
 */
export function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value) as string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function contractSchema(contract: TasteContractDocument, mediaKind: MediaKind): JsonObject {
  if (!contract.media_kinds.includes(mediaKind) || !isObject(contract.record_schemas[mediaKind])) {
    throw new Error(`Taste contract does not provide a ${mediaKind} record schema.`);
  }
  return contract.record_schemas[mediaKind];
}

function validateSchemaNode(value: unknown, schema: JsonObject, location: string): void {
  if ('const' in schema && value !== schema.const) {
    throw new Error(`${location} must equal ${JSON.stringify(schema.const)}`);
  }

  const enumValues = schema.enum;
  if (Array.isArray(enumValues) && !enumValues.some((candidate) => candidate === value)) {
    throw new Error(`${location} is outside the controlled vocabulary`);
  }

  if (schema.type === 'string') {
    if (typeof value !== 'string') throw new Error(`${location} must be a string`);
    if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) {
      throw new Error(`${location} must not be empty`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      throw new Error(`${location} must be at most ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      throw new Error(`${location} does not match the required pattern`);
    }
    return;
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Error(`${location} must be an array`);
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      throw new Error(`${location} has fewer than ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      throw new Error(`${location} has more than ${schema.maxItems} items`);
    }
    if (schema.uniqueItems === true) {
      const serialized = value.map((item) => JSON.stringify(item));
      if (new Set(serialized).size !== serialized.length) {
        throw new Error(`${location} must contain unique items`);
      }
    }
    const itemSchema = schema.items;
    if (isObject(itemSchema)) {
      value.forEach((item, index) => validateSchemaNode(item, itemSchema, `${location}[${index}]`));
    }
    return;
  }

  if (schema.type === 'object') {
    if (!isObject(value)) throw new Error(`${location} must be an object`);
    const properties = isObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === 'string' && !(key in value)) throw new Error(`${location}.${key} is required`);
    }
    if (schema.additionalProperties === false) {
      const unknown = Object.keys(value).find((key) => !(key in properties));
      if (unknown) throw new Error(`${location}.${unknown} is not allowed`);
    }
    for (const [key, child] of Object.entries(value)) {
      const childSchema = properties[key];
      if (isObject(childSchema)) validateSchemaNode(child, childSchema, `${location}.${key}`);
    }
    if (isObject(schema.additionalProperties)) {
      for (const [key, child] of Object.entries(value)) {
        if (!(key in properties)) validateSchemaNode(child, schema.additionalProperties, `${location}.${key}`);
      }
    }
  }
}

function schemaAllowsOther(schema: unknown): boolean {
  if (!isObject(schema)) return false;
  if (Array.isArray(schema.enum) && schema.enum.includes('other')) return true;
  const items = schema.items;
  return isObject(items) && Array.isArray(items.enum) && items.enum.includes('other');
}

function selectedOther(value: unknown): boolean {
  return value === 'other' || (Array.isArray(value) && value.includes('other'));
}

function normalizeProse(value: string): string {
  return value.toLowerCase().trim().split(/\s+/).join(' ');
}

function validateContractRecord(
  contract: TasteContractDocument,
  record: unknown,
  mediaKind: MediaKind,
): JsonObject {
  if (!contract.media_kinds.includes(mediaKind)) {
    throw new Error(`Unsupported taste media kind: ${mediaKind}`);
  }
  if (!isObject(record)) throw new Error(`Taste record must be a JSON object.`);

  const schema = contractSchema(contract, mediaKind);
  validateSchemaNode(record, schema, '$');

  // A still may omit media_kind for back-compat; an explicit kind must agree.
  if (mediaKind === 'video' && record.media_kind !== 'video') {
    throw new Error('video record must carry media_kind "video"');
  }
  if (mediaKind === 'still' && 'media_kind' in record && record.media_kind !== 'still') {
    throw new Error('still record must carry media_kind "still" when present');
  }

  const vocabulary = contract.vocabulary;
  const subtypeDimensions = isObject(vocabulary.subtype_dimensions)
    ? vocabulary.subtype_dimensions
    : {};
  const surface = record.surface_type;
  const subtypeValues = typeof surface === 'string' && Array.isArray(subtypeDimensions[surface])
    ? subtypeDimensions[surface]
    : undefined;
  if (subtypeValues) {
    if (!('subtype' in record)) {
      throw new Error(`$.subtype is required for surface_type ${surface}`);
    }
    if (!subtypeValues.includes(record.subtype as JsonValue)) {
      throw new Error(`$.subtype is invalid for surface_type ${surface}`);
    }
  } else if ('subtype' in record) {
    throw new Error(`$.subtype is not supported for surface_type ${String(surface)}`);
  }

  if (typeof record.notes === 'string' && typeof record.summary === 'string' &&
      normalizeProse(record.notes) === normalizeProse(record.summary)) {
    throw new Error('$.summary must be an evocative register/metaphor, not duplicate notes');
  }

  const otherValues = record.other_values;
  const otherMap = isObject(otherValues) ? otherValues : {};
  const selectable: Record<string, unknown> = {};
  const properties = isObject(schema.properties) ? schema.properties : {};
  for (const [field, fieldSchema] of Object.entries(properties)) {
    if (schemaAllowsOther(fieldSchema)) selectable[field] = record[field];
  }

  for (const [field, value] of Object.entries(selectable)) {
    if (selectedOther(value) && (typeof otherMap[field] !== 'string' || !otherMap[field].trim())) {
      throw new Error(`$.other_values.${field} is required when ${field} uses other`);
    }
  }
  for (const field of Object.keys(otherMap)) {
    if (!selectedOther(selectable[field])) {
      throw new Error(`$.other_values.${field} has no matching other selection`);
    }
  }

  const output = structuredClone(record) as JsonObject;
  if (mediaKind === 'still' && !('media_kind' in output)) output.media_kind = 'still';
  return output;
}

export function loadTasteContract(contractPath: string): LoadedTasteContract {
  const resolved = path.resolve(contractPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new Error(`Taste contract could not be read as JSON: ${(error as Error).message}`);
  }
  if (!isObject(parsed)) throw new Error('Taste contract must be a JSON object.');
  if (!SUPPORTED_CONTRACT_VERSIONS.has(parsed.contract_version as number)) {
    throw new Error(`Unsupported taste contract version: ${String(parsed.contract_version)}`);
  }
  if (typeof parsed.prompt !== 'string') throw new Error('Taste contract is missing its prompt.');
  if (!isObject(parsed.hashes) || typeof parsed.hashes.vocabulary_sha256 !== 'string' ||
      typeof parsed.hashes.prompt_sha256 !== 'string') {
    throw new Error('Taste contract is missing vocabulary_sha256 or prompt_sha256.');
  }
  if (!isObject(parsed.vocabulary) || !isObject(parsed.record_schemas)) {
    throw new Error('Taste contract must provide vocabulary and record_schemas.');
  }
  if (!Array.isArray(parsed.media_kinds) || !parsed.media_kinds.every((kind) => kind === 'still' || kind === 'video')) {
    throw new Error('Taste contract must provide still and video media kinds.');
  }

  const contract = parsed as unknown as TasteContractDocument;
  const recomputedVocabulary = sha256(stableStringify({
    record_schemas: contract.record_schemas,
    vocabulary: contract.vocabulary,
  }));
  const recomputedPrompt = sha256(contract.prompt);
  if (contract.hashes.vocabulary_sha256 !== recomputedVocabulary) {
    throw new Error(
      `Taste contract vocabulary_sha256 mismatch: stored ${contract.hashes.vocabulary_sha256}, recomputed ${recomputedVocabulary}`,
    );
  }
  if (contract.hashes.prompt_sha256 !== recomputedPrompt) {
    throw new Error(
      `Taste contract prompt_sha256 mismatch: stored ${contract.hashes.prompt_sha256}, recomputed ${recomputedPrompt}`,
    );
  }

  const loaded: LoadedTasteContract = {
    contract,
    path: resolved,
    prompt: contract.prompt,
    schemaFor: (mediaKind) => structuredClone(contractSchema(contract, mediaKind)),
    validateRecord: (record, mediaKind) => validateContractRecord(contract, record, mediaKind),
  };
  prompt = loaded.prompt;
  activeContract = loaded;
  return loaded;
}

let activeContract: LoadedTasteContract | undefined;

export function schemaFor(mediaKind: MediaKind): JsonObject {
  if (!activeContract) throw new Error('Taste contract has not been loaded.');
  return activeContract.schemaFor(mediaKind);
}

export function validateRecord(record: unknown, mediaKind: MediaKind): JsonObject {
  if (!activeContract) throw new Error('Taste contract has not been loaded.');
  return activeContract.validateRecord(record, mediaKind);
}
