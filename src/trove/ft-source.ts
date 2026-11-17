import fs from 'node:fs';

// The only place Trove reads the ft store. If saves later come from another source
// (Pond, Apple Notes), only a sibling of this file changes.

export interface SourceSave {
  source: 'x' | 'apple-notes';
  sourceId: string;
  url?: string;
  author?: string;
  text: string;
  quotedText: string;
  postedAt?: string;
  firstSeenAt?: string;
  links: string[];
  quotedLinks: string[];
  mediaCount: number;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function toSave(raw: unknown): SourceSave {
  if (!isObject(raw)) throw new Error('ft record is not an object');
  const tweetId = str(raw.tweetId) ?? str(raw.id);
  if (!tweetId) throw new Error('ft record has no tweetId');
  const quoted = isObject(raw.quotedTweet) ? raw.quotedTweet : {};
  return {
    source: 'x',
    sourceId: tweetId,
    url: str(raw.url),
    author: str(raw.authorHandle),
    text: str(raw.text) ?? '',
    quotedText: str(quoted.text) ?? '',
    postedAt: str(raw.postedAt),
    firstSeenAt: str(raw.firstSeenAt),
    links: strings(raw.links),
    quotedLinks: strings(quoted.links),
    mediaCount: Array.isArray(raw.media) ? raw.media.length : 0,
  };
}

// Splits on \n only: readline also breaks on U+2028/U+2029, which appear inside tweet and note text.
export async function* jsonLines(input: AsyncIterable<string | Buffer>): AsyncGenerator<unknown> {
  let rest = '';
  for await (const chunk of input) {
    const lines = (rest + chunk.toString()).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) yield JSON.parse(line);
  }
  if (rest.trim()) yield JSON.parse(rest);
}

export async function* readFtSaves(jsonlPath: string): AsyncGenerator<SourceSave> {
  for await (const raw of jsonLines(fs.createReadStream(jsonlPath, 'utf8'))) yield toSave(raw);
}
