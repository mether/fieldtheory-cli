import type { DatabaseSync } from 'node:sqlite';

export type Liveness = 'gone' | 'moved' | 'alive';

/**
 * Records that a resource is gone or moved. Judgements are append-only, so the record survives
 * re-imports, and a later 'alive' verdict (from Mack or a re-check) brings it back. One source can
 * record each value once per resource (judgements_imported_once), so a re-check that flips back to a
 * value it already gave needs its own source name, such as 'trove:check:2027-01'.
 */
export function markLiveness(db: DatabaseSync, key: string, value: Liveness, note: string, source = 'trove:check'): boolean {
  const result = db.prepare(`
    INSERT OR IGNORE INTO judgements (target_kind, target_key, kind, value, note, source, created_at)
    VALUES ('resource', ?, 'verdict', ?, ?, ?, ?)`).run(key, value, note, source, new Date().toISOString());
  return result.changes > 0;
}

/** SQL for "this resource's latest liveness verdict is not gone or moved". Expects the resource aliased as r. */
export const IS_LIVE = `COALESCE((
  SELECT j.value FROM judgements j
  WHERE j.target_kind = 'resource' AND j.target_key = r.key AND j.kind = 'verdict' AND j.value IN ('gone', 'moved', 'alive')
  ORDER BY j.created_at DESC, j.id DESC LIMIT 1), 'alive') = 'alive'`;
