import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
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

  it('keeps raw output and removes controls from completed and final JSONL records', async () => {
    const cwd = tempDir();
    const esc = String.fromCharCode(27);
    const st = esc + String.fromCharCode(92);
    const first = `${esc}[32m前${esc}[0m`;
    const tail = `末尾${esc}_sample${st}完了`;
    const chunks = [first.slice(0, 3), `${first.slice(3)}\n${tail}`];
    const bytes = chunks.map((chunk) => Array.from(Buffer.from(chunk)));
    const terminalStdout = new MemoryWritable();

    const result = await runLoggedProcess({
      args: [
        '-e',
        'const chunks = JSON.parse(process.argv[1]); process.stdout.write(Buffer.from(chunks[0]), () => setTimeout(() => process.stdout.write(Buffer.from(chunks[1])), 10));',
        JSON.stringify(bytes),
      ],
      command: process.execPath,
      cwd,
      label: 'captured',
      logPath: 'captured.log',
      terminalStdout,
      terminalStderr: new MemoryWritable(),
    });

    expect(result.exitCode).toBe(0);
    expect(terminalStdout.text()).toBe(`${first}\n${tail}`);
    expect(readFileSync(result.logPath, 'utf8')).toContain(`${first}\n${tail}`);
    const entries = readJsonl(result.jsonlPath);
    expect(entries.filter((entry) => entry.event === 'output')).toMatchObject([
      { stream: 'stdout', message: first, messagePlain: '前' },
      { stream: 'stdout', message: tail, messagePlain: '末尾完了' },
    ]);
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

  it('records spawn failures without writing after the logs are closed', async () => {
    const cwd = tempDir();
    const terminalStderr = new MemoryWritable();

    const result = await runLoggedProcess({
      command: 'dev-server-log-command-that-does-not-exist',
      cwd,
      label: 'missing',
      logPath: '.log/missing.log',
      terminalStderr,
      terminalStdout: new MemoryWritable(),
    });

    // Let a trailing 'close' event run; it must not write to closed files.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(result).toMatchObject({ code: null, exitCode: 1, signal: null });
    expect(terminalStderr.text()).toContain('ENOENT');

    const entries = readJsonl(join(cwd, '.log/missing.jsonl'));
    expect(entries.map((entry) => entry.event)).toEqual(['error']);
    expect(readFileSync(join(cwd, '.log/missing.log'), 'utf8')).toContain(
      'missing failed: spawn dev-server-log-command-that-does-not-exist ENOENT',
    );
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

  it('prunes only its own rotated logs, not logs whose name shares the prefix', async () => {
    const cwd = tempDir();
    const logDir = join(cwd, '.log');
    mkdirSync(logDir);
    const siblingFiles = [
      'app.api.log',
      'app.api.2026-01-01T00-00-00-000Z.log',
      'app.api.jsonl',
      'app.old.log',
    ];
    for (const file of siblingFiles) {
      writeFileSync(join(logDir, file), 'keep\n');
    }

    for (let run = 0; run < 3; run += 1) {
      await runLoggedProcess({
        args: ['-e', 'console.log("run")'],
        command: process.execPath,
        cwd,
        label: 'app',
        logPath: '.log/app.log',
        maxRotatedFiles: 1,
        terminalStderr: new MemoryWritable(),
        terminalStdout: new MemoryWritable(),
      });
    }

    const files = readdirSync(logDir);
    for (const file of siblingFiles) {
      expect(files).toContain(file);
    }
    expect(
      files.filter((file) => /^app\.\d{4}-.+Z(?:-\d+)*\.log$/.test(file)),
    ).toHaveLength(1);
    expect(
      files.filter((file) => /^app\.\d{4}-.+Z(?:-\d+)*\.jsonl$/.test(file)),
    ).toHaveLength(1);
  });

  it('keeps extensionless logs with impossible rotation names', async () => {
    const cwd = tempDir();
    const unrelatedLogs = [
      'app.2026-12-08T09-00-00-000Z-0',
      'app.2026-12-08T09-00-00-000Z-01',
      'app.2026-02-30T09-00-00-000Z',
      'app.2026-12-08T24-00-00-000Z',
    ];
    for (const file of unrelatedLogs) {
      writeFileSync(join(cwd, file), 'keep\n');
    }

    for (let run = 0; run < 3; run += 1) {
      await runLoggedProcess({
        args: ['-e', 'console.log("run")'],
        command: process.execPath,
        cwd,
        label: 'app',
        logPath: 'app',
        maxRotatedFiles: 1,
        terminalStderr: new MemoryWritable(),
        terminalStdout: new MemoryWritable(),
      });
    }

    for (const file of unrelatedLogs) {
      expect(readFileSync(join(cwd, file), 'utf8')).toBe('keep\n');
    }
    const rotations = readdirSync(cwd).filter(
      (file) =>
        /^app\.\d{4}-.+Z(?:-[1-9]\d*){0,2}$/.test(file) &&
        !unrelatedLogs.includes(file),
    );
    expect(rotations).toHaveLength(1);
  });
});
