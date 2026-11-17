import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

// curate-decisions.json holds Mack's per-tweet call on whether its images belong in his visual
// reference pool. It is not a rating of what the tweet links to, so it lands as a label on the
// save, never as a verdict on a resource.

const DECISIONS = new Set(['accepted', 'rejected', 'skipped']);
export const MACK_TASTE_CURATE = 'mack-taste:curate';

export function readCurateDecisions(filePath: string): Map<string, string> {
  const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${filePath}: expected an object`);
  const out = new Map<string, string>();
  for (const [tweetId, decision] of Object.entries(raw)) {
    if (typeof decision === 'string' && DECISIONS.has(decision)) out.set(tweetId, decision);
  }
  return out;
}

export function importCurateLabels(db: DatabaseSync, decisions: Map<string, string>): number {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO judgements (target_kind, target_key, kind, value, note, source, created_at)
    VALUES ('item', ?, 'label', ?, 'images judged for the mack-taste reference pool; decision date not recorded', ?, ?)`);
  const now = new Date().toISOString();
  let added = 0;
  db.exec('BEGIN');
  try {
    for (const [tweetId, decision] of decisions) {
      added += Number(insert.run(`x:${tweetId}`, `images ${decision}`, MACK_TASTE_CURATE, now).changes);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return added;
}
