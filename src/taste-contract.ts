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
  validateRecordDetailed(record: unknown, mediaKind: MediaKind): TasteValidationResult;
}

export type TasteValidationErrorCode =
  | 'const_mismatch'
  | 'enum_outside_vocabulary'
  | 'type_mismatch'
  | 'empty_string'
  | 'string_too_long'
  | 'pattern_mismatch'
  | 'array_type_mismatch'
  | 'array_too_short'
  | 'array_too_long'
  | 'duplicate_items'
  | 'object_type_mismatch'
  | 'required_field'
  | 'unknown_field'
  | 'subtype_required'
  | 'subtype_invalid'
  | 'subtype_unsupported'
  | 'summary_duplicate'
  | 'technique_reading_label'
  | 'other_label_required'
  | 'other_without_selection';

export interface TasteValidationErrorDetails {
  path?: string;
  field?: string;
  surface?: string;
  value?: JsonValue;
  allowed?: JsonValue[];
  max?: number;
}

export class TasteValidationError extends Error {
  readonly code: TasteValidationErrorCode;
  readonly details: TasteValidationErrorDetails;

  constructor(code: TasteValidationErrorCode, message: string, details: TasteValidationErrorDetails = {}) {
    super(message);
    this.name = 'TasteValidationError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface TasteValidationResult {
  record: JsonObject;
  normalised: string[];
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

/** Render an offending value without letting a provider payload make errors unwieldy. */
export function formatTasteValue(value: unknown): string {
  let rendered: string;
  try {
    rendered = JSON.stringify(value) ?? String(value);
  } catch {
    rendered = String(value);
  }
  return rendered.slice(0, 60);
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
    throw validationError(
      'const_mismatch',
      `${location} must equal ${JSON.stringify(schema.const)}`,
      { path: location, value: value as JsonValue, allowed: [schema.const as JsonValue] },
    );
  }

  const enumValues = schema.enum;
  if (Array.isArray(enumValues) && !enumValues.some((candidate) => candidate === value)) {
    throw validationError(
      'enum_outside_vocabulary',
      `${location} is outside the controlled vocabulary (got ${formatTasteValue(value)})`,
      { path: location, value: value as JsonValue, allowed: enumValues },
    );
  }

  if (schema.type === 'string') {
    if (typeof value !== 'string') {
      throw validationError('type_mismatch', `${location} must be a string`, { path: location, value: value as JsonValue });
    }
    if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) {
      throw validationError('empty_string', `${location} must not be empty`, { path: location, max: schema.minLength });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      throw validationError(
        'string_too_long',
        `${location} must be at most ${schema.maxLength} characters`,
        { path: location, max: schema.maxLength },
      );
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      throw validationError('pattern_mismatch', `${location} does not match the required pattern`, { path: location });
    }
    return;
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw validationError('array_type_mismatch', `${location} must be an array`, { path: location });
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      throw validationError('array_too_short', `${location} has fewer than ${schema.minItems} items`, { path: location, max: schema.minItems });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      throw validationError('array_too_long', `${location} has more than ${schema.maxItems} items`, { path: location, max: schema.maxItems });
    }
    if (schema.uniqueItems === true) {
      const serialized = value.map((item) => JSON.stringify(item));
      if (new Set(serialized).size !== serialized.length) {
        throw validationError('duplicate_items', `${location} must contain unique items`, { path: location });
      }
    }
    const itemSchema = schema.items;
    if (isObject(itemSchema)) {
      value.forEach((item, index) => validateSchemaNode(item, itemSchema, `${location}[${index}]`));
    }
    return;
  }

  if (schema.type === 'object') {
    if (!isObject(value)) throw validationError('object_type_mismatch', `${location} must be an object`, { path: location });
    const properties = isObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === 'string' && !(key in value)) {
        throw validationError('required_field', `${location}.${key} is required`, { path: `${location}.${key}`, field: key });
      }
    }
    if (schema.additionalProperties === false) {
      const unknown = Object.keys(value).find((key) => !(key in properties));
      if (unknown) throw validationError('unknown_field', `${location}.${unknown} is not allowed`, { path: `${location}.${unknown}`, field: unknown });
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

function validationError(
  code: TasteValidationErrorCode,
  message: string,
  details: TasteValidationErrorDetails = {},
): TasteValidationError {
  return new TasteValidationError(code, message, details);
}

function normaliseSoftRules(output: JsonObject, schema: JsonObject): string[] {
  const changed = new Set<string>();
  const properties = isObject(schema.properties) ? schema.properties : {};

  const searchTerms = output.search_terms;
  if (Array.isArray(searchTerms)) {
    const deduplicated: JsonValue[] = [];
    const seen = new Set<string>();
    for (const term of searchTerms) {
      const normalisedTerm = typeof term === 'string' ? term.toLowerCase() : term;
      const key = JSON.stringify(normalisedTerm);
      if (seen.has(key)) {
        changed.add('search_terms');
        continue;
      }
      seen.add(key);
      deduplicated.push(normalisedTerm);
      if (normalisedTerm !== term) changed.add('search_terms');
    }
    output.search_terms = deduplicated;
  }

  const visibleText = output.visible_text;
  const visibleTextSchema = properties.visible_text;
  if (typeof visibleText === 'string' && isObject(visibleTextSchema) && typeof visibleTextSchema.maxLength === 'number'
      && visibleText.length > visibleTextSchema.maxLength) {
    output.visible_text = visibleText.slice(0, visibleTextSchema.maxLength);
    changed.add('visible_text');
  }

  const otherValues = output.other_values;
  if (isObject(otherValues)) {
    for (const field of Object.keys(otherValues)) {
      const label = otherValues[field];
      if (label === null || (typeof label === 'string' && !label.trim())) {
        delete otherValues[field];
        changed.add(`other_values.${field}`);
        continue;
      }
      const fieldSchema = properties[field];
      if (!schemaAllowsOther(fieldSchema) || !selectedOther(output[field])) {
        delete otherValues[field];
        changed.add(`other_values.${field}`);
      }
    }
  }

  const truncateArrays = (value: JsonValue, node: JsonObject, location: string): void => {
    const fieldName = location.startsWith('$.') ? location.slice(2) : location;
    if (node.type === 'array' && Array.isArray(value)) {
      if (typeof node.maxItems === 'number' && value.length > node.maxItems) {
        value.splice(node.maxItems);
        changed.add(fieldName);
      }
      const itemSchema = node.items;
      if (isObject(itemSchema)) {
        value.forEach((item, index) => truncateArrays(item, itemSchema, `${location}[${index}]`));
      }
      return;
    }
    if (node.type !== 'object' || !isObject(value)) return;
    const childProperties = isObject(node.properties) ? node.properties : {};
    for (const [key, child] of Object.entries(childProperties)) {
      if (isObject(child) && key in value) truncateArrays(value[key], child, `${location}.${key}`);
    }
  };
  truncateArrays(output, schema, '$');
  return [...changed];
}

/** Remove provider-emitted null properties before schema and cross-field checks. */
function normaliseNullProperties(value: JsonValue, schema: JsonObject, location: string): string[] {
  const changed: string[] = [];
  if (schema.type === 'object' && isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((key): key is string => typeof key === 'string')
        : [],
    );
    for (const [key, childSchema] of Object.entries(properties)) {
      if (!(key in value)) continue;
      if (value[key] === null) {
        const childLocation = `${location}.${key}`;
        if (key === 'other_values' && !required.has(key)) {
          value[key] = {};
        } else {
          delete value[key];
        }
        changed.push(childLocation.startsWith('$.') ? childLocation.slice(2) : childLocation);
        continue;
      }
      if (isObject(childSchema)) {
        changed.push(...normaliseNullProperties(value[key], childSchema, `${location}.${key}`));
      }
    }
    if (isObject(schema.additionalProperties)) {
      for (const [key, child] of Object.entries(value)) {
        if (key in properties) continue;
        const childLocation = `${location}.${key}`;
        if (child === null) {
          delete value[key];
          changed.push(childLocation.startsWith('$.') ? childLocation.slice(2) : childLocation);
          continue;
        }
        changed.push(...normaliseNullProperties(child, schema.additionalProperties, childLocation));
      }
    }
    return changed;
  }
  if (schema.type === 'array' && Array.isArray(value) && isObject(schema.items)) {
    value.forEach((item, index) => {
      changed.push(...normaliseNullProperties(item, schema.items as JsonObject, `${location}[${index}]`));
    });
  }
  return changed;
}

function validateContractRecord(
  contract: TasteContractDocument,
  record: unknown,
  mediaKind: MediaKind,
): TasteValidationResult {
  if (!contract.media_kinds.includes(mediaKind)) {
    throw new Error(`Unsupported taste media kind: ${mediaKind}`);
  }
  if (!isObject(record)) throw new Error(`Taste record must be a JSON object.`);

  const schema = contractSchema(contract, mediaKind);
  const output = structuredClone(record) as JsonObject;
  const normalised = [
    ...normaliseNullProperties(output, schema, '$'),
    ...normaliseSoftRules(output, schema),
  ];
  validateSchemaNode(output, schema, '$');

  // A still may omit media_kind for back-compat; an explicit kind must agree.
  if (mediaKind === 'video' && output.media_kind !== 'video') {
    throw new Error('video record must carry media_kind "video"');
  }
  if (mediaKind === 'still' && 'media_kind' in output && output.media_kind !== 'still') {
    throw new Error('still record must carry media_kind "still" when present');
  }

  const vocabulary = contract.vocabulary;
  const techniqueGroups = isObject(vocabulary.technique_groups) ? vocabulary.technique_groups : {};
  const techniqueLabels = new Set(Object.values(techniqueGroups).flatMap((group) => (
    Array.isArray(group) ? group.filter((name): name is string => typeof name === 'string') : []
  )).map((name) => name.toLowerCase().replace(/[^a-z0-9]/g, '')));
  if (Array.isArray(output.techniques)) {
    output.techniques.forEach((item, index) => {
      if (isObject(item) && typeof item.reading === 'string'
        && techniqueLabels.has(item.reading.toLowerCase().replace(/[^a-z0-9]/g, ''))) {
        throw validationError(
          'technique_reading_label',
          `$.techniques[${index}].reading must explain visible evidence and its effect, not repeat a technique label`,
          { path: `$.techniques[${index}].reading`, field: 'techniques', value: item.reading },
        );
      }
    });
  }
  const subtypeDimensions = isObject(vocabulary.subtype_dimensions)
    ? vocabulary.subtype_dimensions
    : {};
  const surface = output.surface_type;
  const surfaceName = typeof surface === 'string' ? surface : String(surface);
  const subtypeValues = typeof surface === 'string' && Array.isArray(subtypeDimensions[surface])
    ? subtypeDimensions[surface]
    : undefined;
  if (subtypeValues) {
    if (!('subtype' in output)) {
      throw validationError(
        'subtype_required',
        `$.subtype is required for surface_type ${surface}`,
        { path: '$.subtype', field: 'subtype', surface: surfaceName, allowed: subtypeValues },
      );
    }
    if (!subtypeValues.includes(output.subtype as JsonValue)) {
      throw validationError(
        'subtype_invalid',
        `$.subtype is invalid for surface_type ${surface} (got ${formatTasteValue(output.subtype)})`,
        { path: '$.subtype', field: 'subtype', surface: surfaceName, value: output.subtype as JsonValue, allowed: subtypeValues },
      );
    }
  } else if ('subtype' in output) {
    throw validationError(
      'subtype_unsupported',
      `$.subtype is not supported for surface_type ${String(surface)} (got ${formatTasteValue(output.subtype)})`,
      { path: '$.subtype', field: 'subtype', surface: String(surface), value: output.subtype as JsonValue },
    );
  }

  if (typeof output.notes === 'string' && typeof output.summary === 'string' &&
      normalizeProse(output.notes) === normalizeProse(output.summary)) {
    throw validationError(
      'summary_duplicate',
      '$.summary must be an evocative register/metaphor, not duplicate notes',
      { path: '$.summary', field: 'summary' },
    );
  }

  const otherValues = output.other_values;
  const otherMap = isObject(otherValues) ? otherValues : {};
  const selectable: Record<string, unknown> = {};
  const properties = isObject(schema.properties) ? schema.properties : {};
  for (const [field, fieldSchema] of Object.entries(properties)) {
    if (schemaAllowsOther(fieldSchema)) selectable[field] = output[field];
  }

  for (const [field, value] of Object.entries(selectable)) {
    if (selectedOther(value) && (typeof otherMap[field] !== 'string' || !otherMap[field].trim())) {
      throw validationError(
        'other_label_required',
        `$.other_values.${field} is required when ${field} uses other`,
        { path: `$.other_values.${field}`, field },
      );
    }
  }
  // Non-matching labels are a soft provider mistake: normalise them away
  // before the hard schema and escape-hatch checks above.

  if (mediaKind === 'still' && !('media_kind' in output)) output.media_kind = 'still';
  return { record: output, normalised };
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
    validateRecord: (record, mediaKind) => validateContractRecord(contract, record, mediaKind).record,
    validateRecordDetailed: (record, mediaKind) => validateContractRecord(contract, record, mediaKind),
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

export function validateRecordDetailed(record: unknown, mediaKind: MediaKind): TasteValidationResult {
  if (!activeContract) throw new Error('Taste contract has not been loaded.');
  return activeContract.validateRecordDetailed(record, mediaKind);
}
