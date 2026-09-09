import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  computeMontageFps,
  durationArgs,
  ensureFfmpeg,
  extractFrames,
  montageArgs,
  posterArgs,
} from '../src/taste-frames.js';

const execFile = promisify(execFileCallback);
const fixture = path.join(import.meta.dirname, 'fixtures', 'tiny.mp4');

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'ft-taste-frames-'));
}

test('extractFrames: a clip produces a poster and a 3x3 montage', async () => {
  const dir = await tempDir();
  try {
    const result = await extractFrames('123-deadbeef', fixture, dir);
    assert.equal(result.status, 'ok');
    assert.equal(result.posterPath, path.join(dir, '123-deadbeef.poster.png'));
    assert.equal(result.montagePath, path.join(dir, '123-deadbeef.montage.png'));

    const poster = await execFile('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0:s=x', result.posterPath,
    ]);
    const montage = await execFile('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0:s=x', result.montagePath,
    ]);
    assert.equal(poster.stdout.trim(), '64x64');
    assert.equal(montage.stdout.trim(), '1440x1440');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractFrames: a second call skips both extractions', async () => {
  const dir = await tempDir();
  try {
    const first = await extractFrames('123-deadbeef', fixture, dir);
    assert.equal(first.status, 'ok');
    const second = await extractFrames('123-deadbeef', fixture, dir, {
      runCommand: async () => { throw new Error('cached extraction should not run'); },
    });
    assert.deepEqual(second, first);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ensureFfmpeg: reports the missing binary before creating output', async () => {
  assert.throws(
    () => ensureFfmpeg({ ffmpeg: '/definitely/missing/ffmpeg', ffprobe: 'ffprobe' }),
    /ffmpeg.*not available/i,
  );
});

test('extractFrames: a corrupt clip is a per-asset failure', async () => {
  const dir = await tempDir();
  const corrupt = path.join(dir, 'corrupt.mp4');
  try {
    await writeFile(corrupt, 'not an mp4');
    const result = await extractFrames('bad-asset', corrupt, dir);
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /failed/i);
    assert.equal(result.posterPath, path.join(dir, 'bad-asset.poster.png'));
    assert.equal(result.montagePath, path.join(dir, 'bad-asset.montage.png'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('argv mirrors taste/extract_frames.py', () => {
  assert.deepEqual(posterArgs('ffmpeg', 'in.mp4', 'poster.png'), [
    'ffmpeg', '-nostdin', '-y', '-i', 'in.mp4', '-vf', 'thumbnail', '-frames:v', '1', 'poster.png',
  ]);
  assert.deepEqual(durationArgs('ffprobe', 'in.mp4'), [
    'ffprobe', '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', 'in.mp4',
  ]);
  assert.deepEqual(montageArgs('ffmpeg', 'in.mp4', 'montage.png', 4.5), [
    'ffmpeg', '-nostdin', '-y', '-i', 'in.mp4', '-frames:v', '1',
    '-vf', 'fps=4.500000,scale=480:-1,tile=3x3', 'montage.png',
  ]);
  assert.equal(computeMontageFps(2), 4.5);
});

test('extractFrames: corrupt or missing inputs do not leave a fake PNG', async () => {
  const dir = await tempDir();
  try {
    const result = await extractFrames('missing', path.join(dir, 'missing.mp4'), dir);
    assert.equal(result.status, 'failed');
    const header = await readFile(result.posterPath).catch(() => null);
    assert.ok(!header || !header.subarray(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'binary')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
