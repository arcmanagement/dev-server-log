import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import { afterEach, expect, it, vi } from 'vitest';

import { runLoggedProcess } from '../src/process.js';
import { closeLogSink, createLogSink } from '../src/rotation.js';
import type { JsonlLogEntry } from '../src/types.js';

const lookup = vi.hoisted(() => vi.fn<() => { file?: string }>(() => ({})));
vi.mock('cross-spawn', () => ({
  default: Object.assign(vi.fn(), { _parse: lookup }),
}));

vi.mock('../src/rotation.js', async (importOriginal) => {
  const rotation = await importOriginal<typeof import('../src/rotation.js')>();
  return {
    ...rotation,
    closeLogSink: vi.fn(rotation.closeLogSink),
    createLogSink: vi.fn(rotation.createLogSink),
  };
});

const directories: string[] = [];
const tempDirectory = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dev-server-log-startup-'));
  directories.push(cwd);
  return cwd;
};
afterEach(() => {
  vi.clearAllMocks();
  lookup.mockReset();
  for (const cwd of directories.splice(0))
    rmSync(cwd, { recursive: true, force: true });
});

const terminal = () =>
  new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });

const startFixture = (cwd: string) =>
  runLoggedProcess({
    command: 'fixture-command',
    cwd,
    label: 'fixture',
    logPath: 'test.log',
    terminalStderr: terminal(),
    terminalStdout: terminal(),
  });

const readEntries = (cwd: string): JsonlLogEntry[] =>
  readFileSync(join(cwd, 'test.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JsonlLogEntry);

it('exits the CLI with one error record when the command cannot start', () => {
  const cwd = tempDirectory();
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      cli,
      '--name',
      'missing',
      '--log',
      'test.log',
      '--',
      'devlog-no-such-command-fixture',
    ],
    { cwd, encoding: 'utf8', timeout: 10_000 },
  );

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.signal).toBeNull();
  expect(result.stderr).toContain('ENOENT');
  expect(result.stderr).not.toMatch(/\n\s+at |\bUnhandled\b/);
  expect(readEntries(cwd).map(({ event }) => event)).toEqual(['error']);
});

it('handles a synchronous startup error and finalizes each sink once', async () => {
  const cwd = tempDirectory();
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw new Error('startup failed');
  });

  await expect(startFixture(cwd)).resolves.toMatchObject({
    code: null,
    exitCode: 1,
    signal: null,
  });
  expect(readEntries(cwd)).toMatchObject([
    { event: 'error', errorMessage: 'startup failed' },
  ]);
  const closed = vi.mocked(closeLogSink).mock.calls.map(([sink]) => sink.path);
  expect(closed).toEqual([join(cwd, 'test.log'), join(cwd, 'test.jsonl')]);
});

it('keeps invalid caller input as a rejection and closes the initialized sinks', async () => {
  const cwd = tempDirectory();
  const invalid = new TypeError('invalid spawn argument');
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw invalid;
  });

  await expect(startFixture(cwd)).rejects.toBe(invalid);
  expect(readEntries(cwd)).toEqual([]);
  expect(closeLogSink).toHaveBeenCalledTimes(2);
});

it('closes the plain sink if the JSONL sink cannot be initialized', async () => {
  const cwd = tempDirectory();
  const failed = new Error('cannot initialize JSONL');
  const create = vi.mocked(createLogSink);
  const original = create.getMockImplementation();
  if (!original) throw new Error('Expected the real sink initializer');
  create.mockImplementationOnce(original).mockImplementationOnce(() => {
    throw failed;
  });

  await expect(startFixture(cwd)).rejects.toBe(failed);
  expect(closeLogSink).toHaveBeenCalledTimes(1);
  expect(spawn).not.toHaveBeenCalled();
});

it.each([
  ['spawn missing-command', null, 1, ['error']],
  ['kill', 7, 7, ['start', 'error', 'output', 'output', 'exit']],
] as const)('handles ENOENT from %s when the child has a pid', async (syscall, code, exitCode, events) => {
  lookup.mockReturnValue(syscall === 'kill' ? { file: 'worker.cmd' } : {});
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValue(
    child as unknown as ReturnType<typeof spawn>,
  );

  const cwd = tempDirectory();
  const terminal = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const run = runLoggedProcess({
      command: 'missing-command',
      cwd,
      label: 'spawn-error',
      logPath: 'test.log',
      terminalStderr: terminal,
      terminalStdout: terminal,
    });
    const settled = vi.fn();
    void run.then(settled);
    child.emit(
      'error',
      Object.assign(new Error('ENOENT'), { code: 'ENOENT', syscall }),
    );
    if (syscall === 'kill') {
      await Promise.resolve();
      expect(closeLogSink).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
    }
    child.stdout.write('trailing output');
    child.emit('exit', 7, null);
    child.stderr.write('trailing stderr');
    child.emit('close', 7, null);
    child.emit('close', 7, null);

    expect(await run).toMatchObject({ code, exitCode, signal: null });
    expect(settled).toHaveBeenCalledTimes(1);
    expect(closeLogSink).toHaveBeenCalledTimes(2);
    const entries = readFileSync(join(cwd, 'test.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonlLogEntry);
    expect(entries.map((entry) => entry.event)).toEqual(events);
    if (syscall === 'kill') {
      expect(entries.slice(2, 4)).toMatchObject([
        { stream: 'stdout', message: 'trailing output' },
        { stream: 'stderr', message: 'trailing stderr' },
      ]);
    }
  } finally {
    if (platform != null) Object.defineProperty(process, 'platform', platform);
  }
});

it.each([
  ['missing-command', undefined, true, null, 1, ['error']],
  [
    'worker',
    'C:/tools/worker.cmd',
    false,
    7,
    7,
    ['start', 'output', 'output', 'exit'],
  ],
] as const)('handles stderr before the outcome of a Windows command lookup for %s', async (command, file, missing, code, exitCode, events) => {
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValue(
    child as unknown as ReturnType<typeof spawn>,
  );
  lookup.mockReturnValue(file == null ? {} : { file });
  const cwd = tempDirectory();
  const terminal = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const readEntries = (): JsonlLogEntry[] =>
    readFileSync(join(cwd, 'test.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as JsonlLogEntry);
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const run = runLoggedProcess({
      command,
      cwd,
      label: 'windows-lookup',
      logPath: 'test.log',
      terminalStderr: terminal,
      terminalStdout: terminal,
    });
    child.stderr.write(
      missing ? 'cmd.exe: command not found\r\n' : 'worker stderr\r\n',
    );
    if (missing) {
      child.stdout.write('shell output\r\n');
      expect(readEntries()).toEqual([]);
      child.emit(
        'error',
        Object.assign(new Error('ENOENT'), {
          code: 'ENOENT',
          syscall: `spawn ${command}`,
        }),
      );
    } else {
      expect(readEntries()).toMatchObject([
        { event: 'start' },
        { event: 'output', stream: 'stderr', message: 'worker stderr' },
      ]);
      child.stdout.write('worker stdout\r\n');
      child.emit('exit', code, null);
    }
    child.emit('close', code ?? 1, null);
    expect(await run).toMatchObject({ code, exitCode, signal: null });
    const entries = readEntries();
    expect(entries.map((entry) => entry.event)).toEqual(events);
    if (!missing)
      expect(entries[2]).toMatchObject({
        stream: 'stdout',
        message: 'worker stdout',
      });
  } finally {
    if (platform != null) Object.defineProperty(process, 'platform', platform);
  }
});
