import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import spawn from 'cross-spawn';
import { expect, it, vi } from 'vitest';

import { runLoggedProcess } from '../src/process.js';
import type { JsonlLogEntry } from '../src/types.js';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

it.each([
  ['spawn missing-command', null, 1, ['start', 'error']],
  ['kill', 7, 7, ['start', 'error', 'output', 'exit']],
] as const)('handles ENOENT from %s when the child has a pid', async (syscall, code, exitCode, events) => {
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
});
