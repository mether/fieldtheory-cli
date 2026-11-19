import { spawn } from 'node:child_process';

// The model only reads X post text. The prompts were tuned on 160 saves labelled by hand
// (19 Nov 2026): Haiku was right on 8 of 9 stale flags and 8 of 9 slop flags; it misses some by design.

export type SuggestionKind = 'stale' | 'slop';

export interface RawFlag { id: string; reason: string; replacedBy?: string }

/** Sends one batch of formatted posts to a model and returns what it flagged. */
export type Judge = (kind: SuggestionKind, input: string) => Promise<RawFlag[]>;

export const PROMPTS: Record<SuggestionKind, string> = {
  slop: `You sort X (Twitter) posts that a senior product designer and design engineer bookmarked. Flag a post as "slop" only when its text is engagement bait or empty hype: hooks like "HOLY SHIT", "this will change your life", "you're not ready", "top 1%", "bookmark this", "save this", "be honest, which one", a thread teaser with no content, a listicle of hype with no specifics, claims with no evidence, or a disguised ad.
Do NOT flag: design shots and visual posts with a short caption (the image is the content), product or release announcements with real details, links to articles, repos or tools, personal work-in-progress, opinions with an argument, or anything you are unsure about. When in doubt, do not flag.
Return only the posts you flag, each with a reason of 12 words or fewer.`,
  stale: `You sort X (Twitter) posts that a designer and design engineer bookmarked. For each OLD post you get up to 3 NEWER posts on a similar topic. Say that the old post is "replaced" only when one newer post clearly supersedes it: a newer version or release of the same tool or product, a newer roundup or list of the same kind of thing, or advice tied to a model or version that the newer post shows is out of date. Similar topic alone is not enough. Design inspiration, essays and opinions never go stale. When in doubt, say not replaced.
Return only the old posts that are replaced, with the id of the newer post that replaces them and a reason of 15 words or fewer.`,
};

const flagSchema = (kind: SuggestionKind) => ({
  type: 'object',
  properties: {
    flags: {
      type: 'array',
      items: kind === 'slop'
        ? { type: 'object', properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id', 'reason'] }
        : { type: 'object', properties: { id: { type: 'string' }, replacedBy: { type: 'string' }, reason: { type: 'string' } }, required: ['id', 'replacedBy', 'reason'] },
    },
  },
  required: ['flags'],
});

/** A judge that runs `claude -p` in bare mode with no tools, so a call carries only the prompt and the posts. */
export function claudeJudge(model: string): Judge {
  return (kind, input) => new Promise((resolve, reject) => {
    const args = ['-p', '--bare', '--model', model, '--tools', '', '--no-session-persistence',
      '--system-prompt', PROMPTS[kind], '--json-schema', JSON.stringify(flagSchema(kind)), '--output-format', 'json'];
    const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        const events = JSON.parse(out) as Array<{ type?: string; is_error?: boolean; result?: string; structured_output?: { flags?: unknown } }>;
        const result = events.find((e) => e.type === 'result');
        if (!result || result.is_error) throw new Error(result?.result ?? 'no result');
        const so = result.structured_output ?? JSON.parse(result.result ?? '{}');
        resolve(Array.isArray(so.flags) ? (so.flags as RawFlag[]) : []);
      } catch (error) {
        reject(new Error(`claude exited ${code}: ${(error as Error).message} ${err.slice(0, 200)}`));
      }
    });
    child.stdin.end(input);
  });
}
