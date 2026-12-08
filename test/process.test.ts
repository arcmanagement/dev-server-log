import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { runLoggedProcess } from '../src/process.js';
import type { JsonlLogEntry } from '../src/types.js';

class MemoryWritable extends Writable {
  chunks: Buffer[] = [];

  _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: () => void,
  ): void {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    callback();
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dev-server-log-'));
}

function readJsonl(path: string): JsonlLogEntry[] {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JsonlLogEntry);
}

describe('runLoggedProcess', () => {
  it('tees stdout and stderr to terminal, plain log, and JSONL', async () => {
    const cwd = tempDir();
    const terminalStdout = new MemoryWritable();
    const terminalStderr = new MemoryWritable();

    const result = await runLoggedProcess({
      args: [
        '-e',
        'console.log("\\u001B[31mhello\\u001B[39m"); console.error("failed");',
      ],
      command: process.execPath,
      cwd,
      label: 'test',
      logPath: '.log/test.log',
      terminalStderr,
      terminalStdout,
    });

    expect(result.exitCode).toBe(0);
    expect(terminalStdout.text()).toContain('\u001B[31mhello\u001B[39m');
    expect(terminalStderr.text()).toContain('failed');

    const plainLog = readFileSync(join(cwd, '.log/test.log'), 'utf8');
    expect(plainLog).toContain('hello');
    expect(plainLog).toContain('failed');

    const entries = readJsonl(join(cwd, '.log/test.jsonl'));
    expect(entries.some((entry) => entry.event === 'start')).toBe(true);
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'output',
        message: '\u001B[31mhello\u001B[39m',
        messagePlain: 'hello',
        stream: 'stdout',
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'output',
        message: 'failed',
        messagePlain: 'failed',
        stream: 'stderr',
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ event: 'exit', exitCode: 0 }),
    );
  });

  it.each([
    0, 8,
  ])('reports each append rotation, including at close, with retention %i', async (limit) => {
    const cwd = tempDir();
    const stderr = new MemoryWritable();
    const result = await runLoggedProcess({
      args: [
        '-e',
        'process.stdout.write("行" + String.fromCharCode(10) + "末尾")',
      ],
      command: process.execPath,
      cwd,
      label: 'test',
      logPath: 'records.log',
      maxBytes: 32,
      maxRotatedFiles: limit,
      terminalStderr: stderr,
      terminalStdout: new MemoryWritable(),
    });

    expect(result.exitCode).toBe(0);
    const noticePrefix = '[test] rotated jsonl log to ';
    const notices = stderr
      .text()
      .split('\n')
      .filter((line) => line.startsWith(noticePrefix))
      .map((line) => line.slice(noticePrefix.length));
    expect(notices).toHaveLength(3);
    expect(new Set(notices).size).toBe(3);
    const archives = readdirSync(cwd)
      .filter(
        (name) =>
          name.startsWith('records.') &&
          name.endsWith('.jsonl') &&
          name !== 'records.jsonl',
      )
      .map((name) => join(cwd, name));
    expect(readJsonl(result.jsonlPath)).toMatchObject([
      { event: 'exit', exitCode: 0 },
    ]);
    if (limit === 0) {
      expect(archives).toEqual([]);
    } else {
      expect([...notices].sort()).toEqual(archives.sort());
      expect(notices.flatMap((path) => readJsonl(path))).toMatchObject([
        { event: 'start' },
        { event: 'output', message: '行' },
        { event: 'output', message: '末尾' },
      ]);
    }
  });

  it('does not report a JSONL rotation for a startup backup', async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, 'records.jsonl'), '{"previous":true}\n');
    const stderr = new MemoryWritable();
    const result = await runLoggedProcess({
      args: ['-e', 'process.stdout.write("small")'],
      command: process.execPath,
      cwd,
      label: 'test',
      logPath: 'records.log',
      maxBytes: 4096,
      terminalStderr: stderr,
      terminalStdout: new MemoryWritable(),
    });
    expect(result.exitCode).toBe(0);
    expect(stderr.text()).not.toContain('rotated jsonl log');
    expect(
      readdirSync(cwd).filter((name) => name.endsWith('.jsonl')),
    ).toHaveLength(2);
    expect(readJsonl(result.jsonlPath).map((entry) => entry.event)).toEqual([
      'start',
      'output',
      'exit',
    ]);
  });

  it('returns the child exit code', async () => {
    const cwd = tempDir();

    const result = await runLoggedProcess({
      args: ['-e', 'process.exit(7)'],
      command: process.execPath,
      cwd,
      label: 'exit-code',
      logPath: '.log/exit-code.log',
      terminalStderr: new MemoryWritable(),
      terminalStdout: new MemoryWritable(),
    });

    expect(result.exitCode).toBe(7);
  });

  it('rotates plain text and JSONL logs without splitting JSON lines', async () => {
    const cwd = tempDir();
    const terminalStderr = new MemoryWritable();

    const result = await runLoggedProcess({
      args: [
        '-e',
        'for (let i = 0; i < 12; i += 1) console.log("line-" + i + "-xxxxxxxxxx")',
      ],
      command: process.execPath,
      cwd,
      label: 'rotate',
      logPath: '.log/rotate.log',
      maxBytes: 120,
      maxRotatedFiles: 2,
      terminalStderr,
      terminalStdout: new MemoryWritable(),
    });

    expect(result.exitCode).toBe(0);
    expect(terminalStderr.text()).toMatch(
      /\[rotate\] rotated jsonl log to .+rotate\..+\.jsonl\n/,
    );
    const files = readdirSync(join(cwd, '.log'));
    const rotatedPlain = files.filter((file) => /^rotate\..+\.log$/.test(file));
    const rotatedJsonl = files.filter((file) =>
      /^rotate\..+\.jsonl$/.test(file),
    );
    expect(rotatedPlain.length).toBeLessThanOrEqual(2);
    expect(rotatedJsonl.length).toBeLessThanOrEqual(2);
    expect(rotatedPlain.length).toBeGreaterThan(0);
    expect(rotatedJsonl.length).toBeGreaterThan(0);

    for (const file of files.filter((name) => name.endsWith('.jsonl'))) {
      const contents = readFileSync(join(cwd, '.log', file), 'utf8');
      for (const line of contents.trim().split('\n').filter(Boolean)) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    }
  });
});
