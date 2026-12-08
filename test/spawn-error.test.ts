import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import spawn from 'cross-spawn';
import { expect, it, vi } from 'vitest';

import { runLoggedProcess } from '../src/process.js';
import type { JsonlLogEntry } from '../src/types.js';

const lookup = vi.hoisted(() => vi.fn<() => { file?: string }>());
vi.mock('cross-spawn', () => ({
  default: Object.assign(vi.fn(), { _parse: lookup }),
}));

it.each([
  ['spawn missing-command', null, 1, ['start', 'error']],
  ['kill', 7, 7, ['start', 'error', 'output', 'exit']],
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

  const cwd = mkdtempSync(join(tmpdir(), 'dev-server-log-spawn-error-'));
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
    child.emit(
      'error',
      Object.assign(new Error('ENOENT'), { code: 'ENOENT', syscall }),
    );
    child.stdout.write('trailing output\n');
    child.emit('close', 7, null);

    expect(await run).toMatchObject({ code, exitCode, signal: null });
    const entries = readFileSync(join(cwd, 'test.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonlLogEntry);
    expect(entries.map((entry) => entry.event)).toEqual(events);
  } finally {
    if (platform != null) Object.defineProperty(process, 'platform', platform);
  }
});

it.each([
  ['missing-command', undefined, true, null, 1, ['start', 'error']],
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
  const cwd = mkdtempSync(join(tmpdir(), 'dev-server-log-windows-lookup-'));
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
      expect(readEntries().map((entry) => entry.event)).toEqual(['start']);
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
