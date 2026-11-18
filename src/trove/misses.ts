import fs from 'node:fs';
import path from 'node:path';
import { troveDbPath } from './db.js';

// Real searches that failed. Each line is a candidate question for the next frozen test set
// (eval queries.v2), so the score tracks how Mack searches rather than the set it was tuned on.

export interface Miss { at: string; query: string; found: string | null; note: string | null }

export const missesPath = (): string => path.join(path.dirname(troveDbPath()), 'misses.jsonl');

export function logMiss(query: string, found: string | null = null, note: string | null = null, file = missesPath()): Miss {
  const miss: Miss = { at: new Date().toISOString(), query, found, note };
  fs.appendFileSync(file, `${JSON.stringify(miss)}\n`, { mode: 0o600 });
  return miss;
}
