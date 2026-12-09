import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';

import { runLoggedProcess } from '../src/process.js';
import {
  closeLogSink,
  createLogSink,
  writeJsonlEntry,
} from '../src/rotation.js';

const fs = vi.hoisted(() => ({
  writeSync:
    vi.fn<
      (
        fd: number,
        buffer: Buffer,
        offset?: number,
        length?: number,
        position?: number | null,
      ) => number
    >(),
  closeSync: vi.fn<(fd: number) => void>(),
  ftruncateSync: vi.fn<(fd: number, length?: number) => void>(),
  openSync: vi.fn<(path: string, flags: string) => number>(),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  ...fs,
}));

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.resetAllMocks();
  fs.writeSync.mockImplementation(actual.writeSync);
  fs.closeSync.mockImplementation(actual.closeSync);
  fs.ftruncateSync.mockImplementation(actual.ftruncateSync);
  fs.openSync.mockImplementation(actual.openSync);
});

it('uses actual UTF-8 bytes for exact fit and rotates only between records', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'devlog-bytes-')), 'test.jsonl');
  const entry = { message: '日本語' };
  const line = `${JSON.stringify(entry)}\n`;
  const bytes = Buffer.byteLength(line);
  const sink = createLogSink(path, 5);

  try {
    expect(writeJsonlEntry(sink, entry, bytes * 2, 5)).toBeUndefined();
    expect(writeJsonlEntry(sink, entry, bytes * 2, 5)).toBeUndefined();
    expect(sink.bytesWritten).toBe(bytes * 2);
    const archive = writeJsonlEntry(sink, entry, bytes * 2, 5);
    expect(archive).toBeDefined();
    expect(readFileSync(archive ?? '', 'utf8')).toBe(line.repeat(2));

    const oversized = { message: '小'.repeat(bytes) };
    const oversizedLine = `${JSON.stringify(oversized)}\n`;
    expect(writeJsonlEntry(sink, oversized, bytes * 2, 5)).toBeDefined();
    expect(readFileSync(path, 'utf8')).toBe(oversizedLine);
    expect(sink.bytesWritten).toBe(Buffer.byteLength(oversizedLine));
  } finally {
    closeLogSink(sink);
  }
});

it('continues short writes within the same JSONL record and counts only written bytes', () => {
  const sink = { path: 'synthetic.jsonl', fileDescriptor: 42, bytesWritten: 0 };
  const entry = { message: '文字' };
  const buffer = Buffer.from(`${JSON.stringify(entry)}\n`);
  fs.writeSync.mockReturnValueOnce(3).mockReturnValueOnce(buffer.length - 3);

  expect(writeJsonlEntry(sink, entry, buffer.length, 0)).toBeUndefined();
  expect(fs.writeSync.mock.calls).toEqual([
    [42, buffer, 0, buffer.length, 0],
    [42, buffer, 3, buffer.length - 3, 3],
  ]);
  expect(sink.bytesWritten).toBe(buffer.length);
});

it('discards a partial JSONL record when a write makes no progress', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const cwd = mkdtempSync(join(tmpdir(), 'devlog-no-progress-'));
  const path = join(cwd, 'test.jsonl');
  const sink = createLogSink(path, 0);
  const first = { message: 'first' };
  const last = { message: 'last' };
  try {
    writeJsonlEntry(sink, first, 100, 0);
    const completeBytes = sink.bytesWritten;
    fs.writeSync
      .mockImplementationOnce((fd, buffer, offset, _length, position) =>
        actual.writeSync(fd, buffer, offset, 3, position),
      )
      .mockReturnValueOnce(0);
    expect(() => writeJsonlEntry(sink, { message: '文字' }, 100, 0)).toThrow(
      'JSONL write made no progress',
    );
    expect(sink.bytesWritten).toBe(completeBytes);
    expect(readFileSync(path, 'utf8')).toBe(`${JSON.stringify(first)}\n`);
    writeJsonlEntry(sink, last, 100, 0);
    expect(readFileSync(path, 'utf8')).toBe(
      `${JSON.stringify(first)}\n${JSON.stringify(last)}\n`,
    );
  } finally {
    closeLogSink(sink);
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('reports the archive even when the append that triggered rotation fails', () => {
  const path = join(
    mkdtempSync(join(tmpdir(), 'devlog-rotate-')),
    'test.jsonl',
  );
  const sink = createLogSink(path, 2);
  const notify = vi.fn<(path: string) => void>();
  try {
    writeJsonlEntry(sink, { message: 'first' }, 1, 2, notify);
    fs.writeSync.mockImplementationOnce(() => {
      throw new Error('simulated JSONL write error');
    });
    expect(() =>
      writeJsonlEntry(sink, { message: 'second' }, 1, 2, notify),
    ).toThrow('simulated JSONL write error');
    expect(notify).toHaveBeenCalledTimes(1);
    const archivedPath = notify.mock.calls[0]?.[0];
    expect(archivedPath).toBeDefined();
    expect(readFileSync(archivedPath ?? '', 'utf8')).toBe(
      '{"message":"first"}\n',
    );
    expect(readFileSync(path, 'utf8')).toBe('');
    expect(sink.bytesWritten).toBe(0);
  } finally {
    closeLogSink(sink);
  }
});

it('reports a JSONL I/O failure and closes both sinks once', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  fs.writeSync.mockImplementation((fd, buffer, offset, length, position) => {
    if (buffer.includes(Buffer.from('"event":"output"'))) {
      throw new Error('simulated JSONL write error');
    }
    return actual.writeSync(fd, buffer, offset, length, position);
  });
  let stderr = '';
  const result = await runLoggedProcess({
    label: 'test',
    command: process.execPath,
    args: ['-e', 'console.log("sample")'],
    cwd: mkdtempSync(join(tmpdir(), 'devlog-write-error-')),
    logPath: 'test.log',
    terminalStdout: new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
    terminalStderr: new Writable({
      write(chunk, _encoding, done) {
        stderr += chunk.toString();
        done();
      },
    }),
  });

  expect(result.exitCode).toBe(1);
  expect(stderr).toContain('simulated JSONL write error');
  expect(fs.closeSync).toHaveBeenCalledTimes(2);
  expect(new Set(fs.closeSync.mock.calls.flat()).size).toBe(2);
});

it.skipIf(process.platform === 'win32').each([
  { case: 'discarding the partial record succeeds', rollbackFails: false },
  { case: 'discarding the partial record fails', rollbackFails: true },
])('preserves the child exit when $case', async ({ rollbackFails }) => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const cwd = mkdtempSync(join(tmpdir(), 'devlog-signal-write-error-'));
  const existing = process.listeners('SIGTERM');
  if (rollbackFails) {
    fs.ftruncateSync.mockImplementationOnce(() => {
      throw new Error('simulated EIO during JSONL truncation');
    });
  }
  let signalWrites = 0;
  fs.writeSync.mockImplementation((fd, buffer, offset, length, position) => {
    if (buffer.includes(Buffer.from('"event":"signal"'))) {
      if (++signalWrites === 1)
        return actual.writeSync(fd, buffer, offset, 10, position);
      throw new Error('simulated ENOSPC during signal record');
    }
    return actual.writeSync(fd, buffer, offset, length, position);
  });
  let stdout = '';
  let stderr = '';
  let onReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    onReady = resolve;
  });
  const child = runLoggedProcess({
    label: 'test',
    command: process.execPath,
    args: [
      '-e',
      'const timer = setInterval(() => {}, 50); ' +
        'process.once("SIGTERM", () => { clearInterval(timer); process.stdout.write("tail"); }); ' +
        'process.stdout.write("ready\\n"); ' +
        'setTimeout(() => process.exit(9), 3500).unref();',
    ],
    cwd,
    logPath: 'test.log',
    terminalStdout: new Writable({
      write(chunk, _encoding, done) {
        stdout += chunk.toString();
        onReady();
        done();
      },
    }),
    terminalStderr: new Writable({
      write(chunk, _encoding, done) {
        stderr += chunk.toString();
        done();
      },
    }),
  });
  try {
    await Promise.race([ready, child]);
    const signal = process
      .listeners('SIGTERM')
      .find((listener) => !existing.includes(listener));
    expect(signal).toBeDefined();
    signal?.('SIGTERM');
    expect(await child).toMatchObject({ code: 0, exitCode: 0, signal: null });
    expect(signalWrites).toBe(2);
    expect(stdout).toBe('ready\ntail');
    const plain = readFileSync(join(cwd, 'test.log'), 'utf8');
    expect(plain).toContain('tail');
    expect(plain).toContain('exited with code 0');
    expect(fs.closeSync).toHaveBeenCalledTimes(2);
    expect(new Set(fs.closeSync.mock.calls.flat()).size).toBe(2);
    const jsonl = readFileSync(join(cwd, 'test.jsonl'), 'utf8');
    if (rollbackFails) {
      expect(stderr).toContain(
        'could not record SIGTERM: AggregateError: Could not restore JSONL record boundary',
      );
      expect(jsonl).not.toContain('"message":"tail"');
      expect(jsonl).not.toContain('"event":"exit"');
    } else {
      expect(stderr).toContain(
        'could not record SIGTERM: Error: simulated ENOSPC',
      );
      expect(
        jsonl
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ).toMatchObject([
        { event: 'start' },
        { event: 'output', message: 'ready' },
        { event: 'output', message: 'tail' },
        { event: 'exit', exitCode: 0 },
      ]);
    }
  } finally {
    await child;
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('notifies after rename and closes only live descriptors if reopening fails', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  let jsonlOpens = 0;
  fs.openSync.mockImplementation((path, flags) => {
    if (path.endsWith('.jsonl') && ++jsonlOpens === 2) {
      throw new Error('simulated ENOSPC while reopening JSONL');
    }
    return actual.openSync(path, flags);
  });
  const cwd = mkdtempSync(join(tmpdir(), 'devlog-reopen-error-'));
  let stderr = '';
  const result = await runLoggedProcess({
    label: 'test',
    command: process.execPath,
    args: [
      '-e',
      'console.log("first"); console.log("second"); console.log("third");',
    ],
    cwd,
    logPath: 'test.log',
    maxBytes: 512,
    terminalStdout: new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
    terminalStderr: new Writable({
      write(chunk, _encoding, done) {
        stderr += chunk.toString();
        done();
      },
    }),
  });

  expect(result.exitCode).toBe(1);
  expect(jsonlOpens).toBe(2);
  const archives = readdirSync(cwd).filter((name) => name.endsWith('.jsonl'));
  expect(archives).toHaveLength(1);
  const notices = stderr
    .split('\n')
    .filter((line) => line.includes('rotated jsonl log to '));
  expect(notices).toEqual(
    archives.map((name) => `[test] rotated jsonl log to ${join(cwd, name)}`),
  );
  expect(stderr).toContain('simulated ENOSPC');
  expect(fs.closeSync).toHaveBeenCalledTimes(2);
  expect(new Set(fs.closeSync.mock.calls.flat()).size).toBe(2);
});
