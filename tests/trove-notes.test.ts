import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('notes export: drops locked and deleted notes and redacts a secret everywhere it appears', () => {
  const out = execFileSync('python3', ['-I', path.join(ROOT, 'scripts/trove/notes_export.py'), '--fixture', path.join(ROOT, 'tests/fixtures/trove/notes.json')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const rows = out.trim().split('\n').map((line) => JSON.parse(line) as { id: string; text: string });
  assert.deepEqual(rows.map((r) => r.id), ['a', 'b']);
  assert.ok(rows.every((r) => !r.text.includes('ghp_')), 'no GitHub token survives');
});

test('notes import: notes become saves keyed by note id, and their links become resources', async () => {
  const { openTroveDb } = await import('../src/trove/db.js');
  const { importSaves } = await import('../src/trove/import.js');
  const { readAppleNotes } = await import('../src/trove/notes-source.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const db = openTroveDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trove-notes-test-')), 'trove.db'));
  const stats = await importSaves(db, readAppleNotes(path.join(ROOT, 'tests/fixtures/trove/notes.json')));
  assert.equal(stats.saves, 2);
  const rows = db.prepare("SELECT i.source, i.source_id, r.key FROM items i JOIN item_resources ir ON ir.item_id = i.id JOIN resources r ON r.id = ir.resource_id").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ source: 'apple-notes', source_id: 'a', key: 'beui.dev' }]);
});
