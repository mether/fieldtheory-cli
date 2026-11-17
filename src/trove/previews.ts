import type { DatabaseSync } from 'node:sqlite';
import { SHELF } from './import.js';
import { IS_LIVE } from './liveness.js';

export type PreviewMethod = 'screenshot' | 'github-card';
export type PreviewStatus = 'ok' | 'dead' | 'blocked' | 'blank';

export interface PreviewTarget {
  resourceId: number;
  key: string;
  method: PreviewMethod;
  url: string;
  file: string;
}

export interface PreviewOutcome {
  status: PreviewStatus;
  url: string;
  file?: string;
  capturedAt: string;
}

const BLOCKED_TITLE = /just a moment|attention required|access denied|verify you are human|are you a robot|security check|failed to verify/i;
const GONE_TITLE = /\b404\b|not found|doesn.t exist|deployment (?:is )?(?:temporarily )?paused|domain (?:is )?for sale|page unavailable/i;

/** Status from what the loaded page says about itself: a bot wall, a missing page, or the page. */
export function pageStatus(title: string, bodyStart: string): PreviewStatus {
  const said = `${title}\n${bodyStart}`;
  if (BLOCKED_TITLE.test(said)) return 'blocked';
  if (GONE_TITLE.test(said)) return 'dead';
  return 'ok';
}

const REPO_KEY = /^github\.com\/([^/]+\/[^/]+)$/;

/** A file name that is unique per key and safe on every file system. */
export function previewFile(key: string): string {
  return `${key.toLowerCase().replace(/[^a-z0-9.-]+/g, '_')}.png`;
}

/**
 * Where to take a preview from. The stored resource url is the first link ever saved, often a
 * registry JSON file or one component page, so a site is shot at its root. A repo with a homepage
 * is shot there; without one, GitHub's social card is the only picture of it.
 */
export function previewTarget(resourceId: number, key: string, homepage?: string): PreviewTarget {
  const repo = REPO_KEY.exec(key)?.[1];
  const file = previewFile(key);
  if (!repo) return { resourceId, key, method: 'screenshot', url: `https://${key}/`, file };
  if (homepage && /^https?:\/\//i.test(homepage)) return { resourceId, key, method: 'screenshot', url: homepage, file };
  return { resourceId, key, method: 'github-card', url: `https://opengraph.githubassets.com/1/${repo}`, file };
}

/** Live design-system shelf resources, never the whole store: notes link to localhost, consoles and intranets. */
export function shelfResources(db: DatabaseSync): Array<{ id: number; key: string }> {
  return db.prepare(`
    SELECT r.id, r.key FROM resources r JOIN resource_shelves s ON s.resource_id = r.id
    WHERE s.shelf = ? AND ${IS_LIVE} ORDER BY r.key`).all(SHELF) as Array<{ id: number; key: string }>;
}

/** Merges the outcome into facts_json, so registry facts and previews never overwrite each other. */
export function recordPreview(db: DatabaseSync, resourceId: number, outcome: PreviewOutcome): void {
  const row = db.prepare('SELECT facts_json FROM resources WHERE id = ?').get(resourceId) as { facts_json: string } | undefined;
  if (!row) throw new Error(`no resource ${resourceId}`);
  const facts = { ...(JSON.parse(row.facts_json) as Record<string, unknown>), preview: outcome };
  db.prepare('UPDATE resources SET facts_json = ? WHERE id = ?').run(JSON.stringify(facts), resourceId);
}
