import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonLines, type SourceSave } from './ft-source.js';

const EXPORTER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/trove/notes_export.py');
const PARSER = 'apple-notes-parser==0.2.0';

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// The parser's link list misses some URLs typed as plain text. A URL that ends in "…" is truncated display text.
const TEXT_URL = /\b(?:https?:\/\/|www\.)[^\s<>"'`()[\]{}…“”]+/gi;

export function urlsIn(text: string): string[] {
  return [...text.matchAll(TEXT_URL)]
    .filter((m) => text[m.index + m[0].length] !== '…')
    .map((m) => m[0].replace(/[.,;:!?]+$/, ''))
    .map((u) => (/^www\./i.test(u) ? `https://${u}` : u));
}

const unique = (urls: string[]) => [...new Set(urls)];

export function noteToSave(raw: unknown): SourceSave {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('note export: expected an object');
  const note = raw as Record<string, unknown>;
  const id = str(note.id);
  if (!id) throw new Error('note export: note has no id');
  const title = str(note.title) ?? '';
  const body = str(note.text) ?? '';
  return {
    source: 'apple-notes',
    sourceId: id,
    author: str(note.folder),
    text: body.startsWith(title) ? body : `${title}\n${body}`,
    quotedText: '',
    postedAt: str(note.created),
    links: unique([...strings(note.links), ...urlsIn(body)]),
    quotedLinks: [],
    mediaCount: 0,
  };
}

/** Streams every unlocked note through the read-only exporter. Note text never touches disk on the way. */
export async function* readAppleNotes(fixture?: string): AsyncGenerator<SourceSave> {
  const args = ['run', '--quiet', '--with', PARSER, 'python3', '-I', EXPORTER, ...(fixture ? ['--fixture', fixture] : [])];
  const child = spawn('uv', args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
  for await (const raw of jsonLines(child.stdout)) yield noteToSave(raw);
  const code = await exited;
  if (code !== 0) throw new Error(`notes export exited with ${code}`);
}
