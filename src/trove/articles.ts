import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';

// An X article save holds only the article link (x.com/i/article/…). The body is read with the
// `xs` CLI (read-only, Mack's X cookies), which shares X's TweetDetail budget with his browsing.

export interface Article { title: string; text: string }
export type ReadArticle = (tweetId: string) => Promise<Article | null>;

export class RateLimited extends Error {}

export const readArticleWithXs: ReadArticle = async (tweetId) => {
  try {
    const { stdout } = await promisify(execFile)('xs', ['posts', 'inspect', tweetId, '--json', '--quiet', '--full'], { maxBuffer: 32 * 1024 * 1024 });
    const article = (JSON.parse(stdout) as { post?: { article?: Article } }).post?.article;
    return article?.text ? { title: article.title ?? '', text: article.text } : null;
  } catch (error) {
    const message = `${(error as { stderr?: string }).stderr ?? ''} ${(error as Error).message}`;
    if (/rate|429|budget/i.test(message)) throw new RateLimited(message.trim().split('\n').pop());
    throw error;
  }
};

export function pendingArticles(db: DatabaseSync): string[] {
  return (db.prepare(`SELECT source_id FROM items WHERE source = 'x' AND article_fetched_at IS NULL
    AND (text LIKE '%x.com/i/article/%' OR quoted_text LIKE '%x.com/i/article/%') ORDER BY posted_at DESC`).all() as Array<{ source_id: string }>)
    .map((r) => r.source_id);
}

export interface ArticleStats { fetched: number; empty: number; failed: number; left: number; stoppedBy?: string }

/** Fetches up to `limit` pending article bodies. Stops at the first rate limit; failures and the rest stay pending. */
export async function fetchArticles(db: DatabaseSync, read: ReadArticle, limit = Infinity): Promise<ArticleStats> {
  const pending = pendingArticles(db);
  const store = db.prepare("UPDATE items SET article_text = ?, article_fetched_at = ? WHERE source = 'x' AND source_id = ?");
  const stats: ArticleStats = { fetched: 0, empty: 0, failed: 0, left: pending.length };
  for (const id of pending.slice(0, limit)) {
    let article: Article | null;
    try {
      article = await read(id);
    } catch (error) {
      if (error instanceof RateLimited) return { ...stats, stoppedBy: error.message };
      // A deleted post or a network error: leave it pending for the next run.
      stats.failed += 1;
      continue;
    }
    store.run(article ? `${article.title}\n\n${article.text}` : '', new Date().toISOString(), id);
    stats[article ? 'fetched' : 'empty'] += 1;
    stats.left -= 1;
  }
  return stats;
}
