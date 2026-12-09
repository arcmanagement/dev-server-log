import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  closeLogSink,
  createLogSink,
  writeToLogSink,
} from '../src/rotation.js';

function writeChunks(chunks: (Buffer | string)[], maxBytes: number): string[] {
  const directory = mkdtempSync(join(tmpdir(), 'dev-server-log-rotation-'));
  const logPath = join(directory, 'test.log');
  try {
    const sink = createLogSink(logPath, 100);
    const rotatedPaths = chunks.flatMap((chunk) =>
      writeToLogSink(sink, chunk, maxBytes, 100),
    );
    rotatedPaths.push(...writeToLogSink(sink, null, maxBytes, 100));
    closeLogSink(sink);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return [...rotatedPaths, logPath].map((path) =>
      decoder.decode(readFileSync(path)),
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

describe('writeToLogSink', () => {
  it('rotates after the last line that fits', () => {
    expect(writeChunks(['aaaa\nbbbb\ncccc\n'], 10)).toEqual([
      'aaaa\nbbbb\n',
      'cccc\n',
    ]);
  });

  it('keeps lines that span chunks in one file', () => {
    expect(writeChunks(['aaaa\nbb', 'bb\ncccc\n'], 10)).toEqual([
      'aaaa\nbbbb\n',
      'cccc\n',
    ]);
  });

  it('rotates before a line that outgrows the remaining space across chunks', () => {
    expect(writeChunks(['aaa\nbb', 'bbb\n'], 8)).toEqual(['aaa\n', 'bbbbb\n']);
  });

  it('writes an unterminated line in one file when closing the sink', () => {
    expect(writeChunks(['aaa\nbb', 'bbb'], 8)).toEqual(['aaa\n', 'bbbbb']);
  });

  it('splits an oversized line at UTF-8 boundaries even across chunks', () => {
    const line = Buffer.from('あいうえ\n');
    expect(
      writeChunks(
        ['aaa\n', line.subarray(0, 4), line.subarray(4, 8), line.subarray(8)],
        8,
      ),
    ).toEqual(['aaa\n', 'あい', 'うえ\n']);
  });

  it('starts a line that does not fit in a new file', () => {
    expect(writeChunks(['ab\n', 'cdefghi\n'], 10)).toEqual([
      'ab\n',
      'cdefghi\n',
    ]);
  });

  it('splits only lines longer than a whole file', () => {
    expect(writeChunks(['ab\n', `${'x'.repeat(12)}\n`], 10)).toEqual([
      'ab\n',
      'x'.repeat(10),
      'xx\n',
    ]);
  });

  it('lets a single UTF-8 character exceed the smallest byte limit', () => {
    const emoji = Buffer.from('🙂');
    expect(
      writeChunks(
        [emoji.subarray(0, 1), emoji.subarray(1, 3), emoji.subarray(3), '\n'],
        1,
      ),
    ).toEqual(['🙂', '\n']);
  });

  it('frames interleaved streams before writing bytes to the log', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dev-server-log-streams-'));
    const logPath = join(directory, 'test.log');
    try {
      const sink = createLogSink(logPath, 10);
      const stdout = Buffer.from('あ\n');
      const stderr = Buffer.from('い\n');
      writeToLogSink(sink, stdout.subarray(0, 1), 64, 10, 'stdout');
      writeToLogSink(sink, stderr.subarray(0, 2), 64, 10, 'stderr');
      writeToLogSink(sink, 'signal\n', 64, 10);
      writeToLogSink(sink, stderr.subarray(2), 64, 10, 'stderr');
      expect(readFileSync(logPath)).toEqual(Buffer.from('signal\nい\n'));
      writeToLogSink(sink, stdout.subarray(1), 64, 10, 'stdout');
      writeToLogSink(sink, 'tail', 64, 10, 'stdout');
      writeToLogSink(sink, null, 64, 10, 'stdout');
      closeLogSink(sink);
      expect(readFileSync(logPath)).toEqual(
        Buffer.from('signal\nい\nあ\ntail'),
      );
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it('does not split multi-byte UTF-8 characters', () => {
    expect(writeChunks(['あいう'], 4)).toEqual(['あ', 'い', 'う']);

    const text = 'エラー: ビルドに失敗しました\n'.repeat(3);
    const files = writeChunks([text], 16);
    expect(files.join('')).toBe(text);
    for (const file of files) {
      expect(file).not.toContain('\uFFFD');
      expect(Buffer.byteLength(file)).toBeLessThanOrEqual(16);
    }
  });
});
