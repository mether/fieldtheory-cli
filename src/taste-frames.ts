import { execFile as execFileCallback } from 'node:child_process';
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { bookmarkFramesDir } from './paths.js';

const execFile = promisify(execFileCallback);

export const MONTAGE_FRAMES = 9;
export const MONTAGE_COLS = 3;
export const FRAME_WIDTH = 480;
export const EXTRACTION_TIMEOUT_MS = 120_000;
export const PNG_SIGNATURE = Buffer.from('\x89PNG\r\n\x1a\n', 'binary');
export const MIN_PNG_BYTES = 256;

export interface FrameExtractionResult {
  posterPath: string;
  montagePath: string;
  status: 'ok' | 'failed';
  error?: string;
}

export interface FrameExtractionOptions {
  ffmpeg?: string;
  ffprobe?: string;
  lookupBinary?: (binary: string) => string | undefined;
  runCommand?: CommandRunner;
}

export interface CommandOutput {
  stdout: string;
  stderr: string;
  code: number | string | null;
}

export type CommandRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<CommandOutput>;

export interface FfmpegBinaries {
  ffmpeg: string;
  ffprobe: string;
}

function defaultBinary(name: 'ffmpeg' | 'ffprobe'): string {
  return process.env[name === 'ffmpeg' ? 'FFMPEG_BIN' : 'FFPROBE_BIN'] ?? name;
}

function findOnPath(binary: string): string | undefined {
  if (binary.includes(path.sep)) {
    try {
      fs.accessSync(binary, fs.constants.X_OK);
      return binary;
    } catch {
      return undefined;
    }
  }

  const pathValue = process.env.PATH ?? '';
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep looking. A missing executable in one PATH entry is normal.
    }
  }
  return undefined;
}

/** Check both command-line prerequisites before touching any output files. */
export function ensureFfmpeg(options: FrameExtractionOptions = {}): FfmpegBinaries {
  const ffmpeg = options.ffmpeg ?? defaultBinary('ffmpeg');
  const ffprobe = options.ffprobe ?? defaultBinary('ffprobe');
  const lookup = options.lookupBinary ?? findOnPath;

  if (!lookup(ffmpeg)) {
    throw new Error(`Frame extraction prerequisite missing: ${ffmpeg} is not available on PATH.`);
  }
  if (!lookup(ffprobe)) {
    throw new Error(`Frame extraction prerequisite missing: ${ffprobe} is not available on PATH.`);
  }
  return { ffmpeg, ffprobe };
}

export function posterArgs(ffmpeg: string, mp4Path: string, outputPath: string): string[] {
  return [
    ffmpeg, '-nostdin', '-y',
    '-i', mp4Path,
    '-vf', 'thumbnail',
    '-frames:v', '1',
    outputPath,
  ];
}

export function durationArgs(ffprobe: string, mp4Path: string): string[] {
  return [
    ffprobe, '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    mp4Path,
  ];
}

export function computeMontageFps(duration: number | null | undefined, frames = MONTAGE_FRAMES): number {
  return duration && duration > 0 ? frames / duration : 1;
}

export function montageArgs(
  ffmpeg: string,
  mp4Path: string,
  outputPath: string,
  fps: number,
  cols = MONTAGE_COLS,
  frames = MONTAGE_FRAMES,
  frameWidth = FRAME_WIDTH,
): string[] {
  const rows = Math.ceil(frames / cols);
  const filter = `fps=${fps.toFixed(6)},scale=${frameWidth}:-1,tile=${cols}x${rows}`;
  return [
    ffmpeg, '-nostdin', '-y',
    '-i', mp4Path,
    '-frames:v', '1',
    '-vf', filter,
    outputPath,
  ];
}

export function parseFraction(value: string | undefined): number {
  const text = (value ?? '').trim();
  if (!text || text.toUpperCase() === 'N/A') return 0;
  try {
    if (text.includes('/')) {
      const [numerator, denominator] = text.split('/', 2).map(Number);
      return denominator ? numerator / denominator : 0;
    }
    return Number(text) || 0;
  } catch {
    return 0;
  }
}

function isOkPng(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < MIN_PNG_BYTES) return false;
    const handle = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(PNG_SIGNATURE.length);
      fs.readSync(handle, header, 0, header.length, 0);
      return header.equals(PNG_SIGNATURE);
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return false;
  }
}

async function runCommand(command: string, args: string[], timeoutMs: number): Promise<CommandOutput> {
  try {
    const result = await execFile(command, args, { encoding: 'utf8', timeout: timeoutMs });
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? failure.message ?? '',
      code: failure.code ?? 1,
    };
  }
}

function commandFailed(result: CommandOutput): boolean {
  return result.code !== 0;
}

async function extractOne(
  command: CommandRunner,
  binary: string,
  args: string[],
): Promise<CommandOutput> {
  return command(binary, args.slice(1), EXTRACTION_TIMEOUT_MS);
}

/**
 * Extract the representative poster and fixed 3x3 frame-strip montage for a
 * video asset. Existing valid outputs are reused; a failed clip is reported in
 * the result so one bad asset cannot stop the caller's worklist.
 */
export async function extractFrames(
  assetKey: string,
  mp4Path: string,
  outputDir = bookmarkFramesDir(),
  options: FrameExtractionOptions = {},
): Promise<FrameExtractionResult> {
  const binaries = ensureFfmpeg(options);
  const posterPath = path.join(outputDir, `${assetKey}.poster.png`);
  const montagePath = path.join(outputDir, `${assetKey}.montage.png`);
  const posterCached = isOkPng(posterPath);
  const montageCached = isOkPng(montagePath);

  if (posterCached && montageCached) {
    return { posterPath, montagePath, status: 'ok' };
  }

  const command = options.runCommand ?? runCommand;
  const errors: string[] = [];
  let posterOk = posterCached;
  let montageOk = montageCached;

  try {
    await mkdir(outputDir, { recursive: true });

    if (!posterOk) {
      const args = posterArgs(binaries.ffmpeg, mp4Path, posterPath);
      const result = await extractOne(command, binaries.ffmpeg, args);
      posterOk = !commandFailed(result) && isOkPng(posterPath);
      if (!posterOk) errors.push(`poster extraction failed${result.stderr ? `: ${result.stderr.trim()}` : ''}`);
    }

    if (!montageOk) {
      const probe = await extractOne(command, binaries.ffprobe, durationArgs(binaries.ffprobe, mp4Path));
      const duration = commandFailed(probe) ? 0 : parseFraction(probe.stdout);
      const args = montageArgs(
        binaries.ffmpeg,
        mp4Path,
        montagePath,
        computeMontageFps(duration),
      );
      const result = await extractOne(command, binaries.ffmpeg, args);
      montageOk = !commandFailed(result) && isOkPng(montagePath);
      if (!montageOk) {
        const detail = result.stderr.trim() || (commandFailed(probe) ? probe.stderr.trim() : '');
        errors.push(`montage extraction failed${detail ? `: ${detail}` : ''}`);
      }
    }
  } catch (error) {
    // The prerequisite check above intentionally remains outside this catch.
    // Runtime failures (including a corrupt clip) are per-asset failures.
    errors.push(error instanceof Error ? error.message : String(error));
  }

  return {
    posterPath,
    montagePath,
    status: posterOk && montageOk ? 'ok' : 'failed',
    ...(errors.length ? { error: errors.join('; ') } : {}),
  };
}
