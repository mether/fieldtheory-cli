import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  loadTasteContract,
  prompt,
  schemaFor,
  validateRecord,
  stableStringify,
  type JsonObject,
} from '../src/taste-contract.js';
import { savePreferences, tasteContractPath } from '../src/preferences.js';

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

function v2StillRecord(overrides: JsonObject = {}): JsonObject {
  return {
    evidence: ['near-black dashboard canvas', 'medium sans-serif labels'],
    search_terms: ['fraud risk', 'analytics dashboard', 'metric cards', 'dense table', 'operations', 'investigations'],
    visible_text: 'Open investigations 42',
    ambiguous: [],
    media_kind: 'still',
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

test('loads the frozen contract and exposes its schema and prompt', () => {
  const loaded = loadTasteContract(fixturePath);
  assert.equal(loaded.prompt, loaded.contract.prompt);
  assert.equal(prompt, loaded.contract.prompt);
  assert.equal(schemaFor('still').type, 'object');
  assert.equal(loaded.schemaFor('video').properties.media_kind.const, 'video');
});

test('loads the v2 fixture and validates its required evidence fields', () => {
  const loaded = loadTasteContract(v2FixturePath);
  assert.equal(loaded.contract.contract_version, 2);
  const valid = loaded.validateRecord(v2StillRecord(), 'still');
  assert.equal(valid.media_kind, 'still');

  const missingEvidence = v2StillRecord();
  delete missingEvidence.evidence;
  assert.throws(
    () => loaded.validateRecord(missingEvidence, 'still'),
    /\$\.evidence is required/,
  );
});

test('rejects an unsupported taste contract version with the existing error', () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ft-taste-contract-'));
  try {
    const changed = JSON.parse(fs.readFileSync(v2FixturePath, 'utf8')) as JsonObject;
    changed.contract_version = 3;
    const candidate = path.join(tempDir, 'version-3.json');
    writeFileSync(candidate, JSON.stringify(changed));
    assert.throws(
      () => loadTasteContract(candidate),
      /Unsupported taste contract version: 3/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('rejects a vocabulary hash mismatch and names stored and recomputed values', () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ft-taste-contract-'));
  try {
    const changed = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as JsonObject;
    const vocabulary = changed.vocabulary as JsonObject;
    const dimensions = vocabulary.dimensions as JsonObject;
    const surfaceValues = dimensions.surface_type as string[];
    surfaceValues[0] = `${surfaceValues[0]}_changed`;
    const candidate = path.join(tempDir, 'changed.json');
    writeFileSync(candidate, JSON.stringify(changed));
    assert.throws(
      () => loadTasteContract(candidate),
      /vocabulary_sha256 mismatch: stored [0-9a-f]+, recomputed [0-9a-f]+/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('rejects a subtype belonging to another surface', () => {
  const loaded = loadTasteContract(fixturePath);
  assert.throws(
    () => loaded.validateRecord(stillRecord({ subtype: 'hero' }), 'still'),
    /subtype is invalid for surface_type dashboard_saas/,
  );
});

test('treats provider nulls as absent for optional fields and keeps required errors', () => {
  const loaded = loadTasteContract(v2FixturePath);
  const other = loaded.validateRecord(
    v2StillRecord({ surface_type: 'other', subtype: null, media_kind: null, other_values: { surface_type: 'custom surface' } }),
    'still',
  );
  assert.equal('subtype' in other, false);
  assert.equal(other.media_kind, 'still');
  assert.deepEqual(other.other_values, { surface_type: 'custom surface' });
  const emptyOther = loaded.validateRecord(v2StillRecord({ other_values: null }), 'still');
  assert.deepEqual(emptyOther.other_values, {});

  assert.throws(
    () => loaded.validateRecord(v2StillRecord({ subtype: null }), 'still'),
    /\$\.subtype is required for surface_type dashboard_saas/,
  );
  assert.throws(
    () => loaded.validateRecord(v2StillRecord({ notes: null }), 'still'),
    /\$\.notes is required/,
  );
});

test('controlled-vocabulary errors include a clipped offending value', () => {
  const loaded = loadTasteContract(fixturePath);
  assert.throws(
    () => loaded.validateRecord(stillRecord({ subtype: 'hero' }), 'still'),
    /\$\.subtype is invalid for surface_type dashboard_saas \(got "hero"\)/,
  );
  assert.throws(
    () => loaded.validateRecord(stillRecord({ elements: ['chart', null] }), 'still'),
    /\$\.elements\[1\] is outside the controlled vocabulary \(got null\)/,
  );
  const longValue = 'x'.repeat(100);
  assert.throws(
    () => loaded.validateRecord(stillRecord({ elements: ['chart', longValue] }), 'still'),
    (error: unknown) => error instanceof Error && error.message.includes(`got ${JSON.stringify(longValue).slice(0, 60)}`)
      && !error.message.includes(JSON.stringify(longValue)),
  );
});

test('video records require every motion facet and still records carry none', () => {
  const loaded = loadTasteContract(fixturePath);
  const missingPacing = videoRecord();
  delete missingPacing.motion_pacing;
  assert.throws(() => loaded.validateRecord(missingPacing, 'video'), /motion_pacing is required/);
  assert.throws(
    () => loaded.validateRecord(stillRecord({ motion_pacing: 'snappy' }), 'still'),
    /motion_pacing is not allowed/,
  );
});

test('other selections require explanations and unrelated explanations are dropped', () => {
  const loaded = loadTasteContract(fixturePath);
  assert.throws(
    () => loaded.validateRecord(stillRecord({ palette: 'other' }), 'still'),
    /other_values\.palette is required/,
  );
  const result = loaded.validateRecord(stillRecord({ other_values: { palette: 'warm sepia' } }), 'still');
  assert.deepEqual(result.other_values, {});
});

test('other_values drops nested null and empty labels before storing the selected label', () => {
  const loaded = loadTasteContract(v2FixturePath);
  const fields = [
    'accent_hue', 'dimensionality', 'elements', 'layout', 'mood',
    'motifs', 'palette', 'surface_type', 'type_treatment',
  ];
  const result = loaded.validateRecord(
    v2StillRecord({
      palette: 'other',
      other_values: {
        ...Object.fromEntries(fields.map((field) => [field, null])),
        palette: 'warm sepia wash',
        surface_type: '',
      },
    }),
    'still',
  );
  assert.deepEqual(result.other_values, { palette: 'warm sepia wash' });
});

test('other selections with all-null labels still fail the hard label rule', () => {
  const loaded = loadTasteContract(v2FixturePath);
  const fields = [
    'accent_hue', 'dimensionality', 'elements', 'layout', 'mood',
    'motifs', 'palette', 'surface_type', 'type_treatment',
  ];
  assert.throws(
    () => loaded.validateRecord(v2StillRecord({
      surface_type: 'other',
      subtype: null,
      other_values: Object.fromEntries(fields.map((field) => [field, null])),
    }), 'still'),
    /\$\.other_values\.surface_type is required when surface_type uses other/,
  );
});

test('v2 soft rules normalise search terms, visible text, other labels, and bounded arrays', () => {
  const loaded = loadTasteContract(v2FixturePath);
  const input = v2StillRecord({
    evidence: ['one', 'two', 'three', 'four', 'five', 'six'],
    search_terms: ['Fraud Risk', 'fraud risk', 'Analytics', 'metrics', 'tables', 'ops', 'alerts', 'dense', 'dark', 'blue', 'extra'],
    visible_text: 'x'.repeat(130),
    elements: ['chart', 'table', 'headline_display', 'sidebar'],
    other_values: { palette: 'warm sepia', mood: 'warm human' },
  });
  const detailed = loaded.validateRecordDetailed(input, 'still');
  assert.deepEqual(detailed.record.search_terms, ['fraud risk', 'analytics', 'metrics', 'tables', 'ops', 'alerts', 'dense', 'dark', 'blue', 'extra']);
  assert.equal(detailed.record.visible_text, 'x'.repeat(120));
  assert.deepEqual(detailed.record.evidence, ['one', 'two', 'three', 'four']);
  assert.deepEqual(detailed.record.elements, ['chart', 'table', 'headline_display']);
  assert.deepEqual(detailed.record.other_values, {});
  for (const field of ['search_terms', 'visible_text', 'evidence', 'elements', 'other_values.palette', 'other_values.mood']) {
    assert.ok(detailed.normalised.includes(field), `expected ${field} in normalised fields`);
  }
  assert.equal(input.visible_text, 'x'.repeat(130));
});

test('valid still and video records pass validation without mutating input', () => {
  const loaded = loadTasteContract(fixturePath);
  const still = stillRecord();
  const video = videoRecord();
  const stillResult = validateRecord(still, 'still');
  const videoResult = loaded.validateRecord(video, 'video');
  assert.equal(stillResult.media_kind, 'still');
  assert.equal(videoResult.media_kind, 'video');
  assert.deepEqual(still.media_kind, undefined);
  assert.equal(video.motion_pacing, 'snappy');
});

test('technique readings must explain evidence rather than repeat any technique label', () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ft-taste-techniques-'));
  try {
    const changed = JSON.parse(fs.readFileSync(v2FixturePath, 'utf8')) as JsonObject;
    const vocabulary = changed.vocabulary as JsonObject;
    const names = ['juxtaposition', 'signal_colour', 'system_as_diagram', 'real_content'];
    vocabulary.technique_groups = { test: names };
    for (const schema of Object.values(changed.record_schemas as JsonObject)) {
      const properties = (schema as JsonObject).properties as JsonObject;
      properties.techniques = {
        type: 'array', minItems: 1, maxItems: 2,
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            technique: { type: 'string', enum: names },
            reading: { type: 'string', minLength: 1, maxLength: 140 },
          },
          required: ['technique', 'reading'],
        },
      };
    }
    (changed.hashes as JsonObject).vocabulary_sha256 = createHash('sha256')
      .update(stableStringify({ vocabulary, record_schemas: changed.record_schemas }))
      .digest('hex');
    const candidate = path.join(tempDir, 'contract.json');
    writeFileSync(candidate, JSON.stringify(changed));
    const loaded = loadTasteContract(candidate);
    for (const reading of ['juxtaposition', 'Juxtaposition.', '**signal colour**',
      '  SYSTEM-AS-DIAGRAM!  ', '`real_content`']) {
      assert.throws(() => loaded.validateRecord(v2StillRecord({
        techniques: [{ technique: 'juxtaposition', reading }],
      }), 'still'), /visible evidence and its effect/);
    }
    const techniques = [{ technique: 'juxtaposition', reading:
      'Juxtaposition of the two states makes their differences easy to compare.' }];
    const input = v2StillRecord({ techniques });
    const before = structuredClone(input);
    assert.deepEqual(loaded.validateRecord(input, 'still').techniques, techniques);
    assert.deepEqual(input, before);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('taste contract preference defaults to unset and FT_TASTE_CONTRACT overrides it', () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ft-taste-preferences-'));
  const oldDataDir = process.env.FT_DATA_DIR;
  const oldContract = process.env.FT_TASTE_CONTRACT;
  try {
    process.env.FT_DATA_DIR = tempDir;
    delete process.env.FT_TASTE_CONTRACT;
    assert.equal(tasteContractPath(), undefined);
    savePreferences({ taste: { contractPath: '/from/preferences.json' } });
    assert.equal(tasteContractPath(), '/from/preferences.json');
    process.env.FT_TASTE_CONTRACT = '/from/environment.json';
    assert.equal(tasteContractPath(), '/from/environment.json');
  } finally {
    if (oldDataDir === undefined) delete process.env.FT_DATA_DIR;
    else process.env.FT_DATA_DIR = oldDataDir;
    if (oldContract === undefined) delete process.env.FT_TASTE_CONTRACT;
    else process.env.FT_TASTE_CONTRACT = oldContract;
    rmSync(tempDir, { recursive: true, force: true });
  }
});
