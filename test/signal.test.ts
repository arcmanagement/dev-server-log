import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import { runLoggedProcess } from '../src/process.js';

import type { JsonlLogEntry } from '../src/types.js';

const cliPath = resolve('dist/cli.js');

vi.mock(import('../src/rotation.js'), async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    writeToLogSink: vi.fn(actual.writeToLogSink),
  };
});

import { writeToLogSink } from '../src/rotation.js';

// Prints "ready", then on each forwarded signal logs it and exits 0 after
// a short graceful shutdown.
const gracefulChild = `
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log('received ' + signal);
    setTimeout(() => {
      console.log('done');
      process.exit(0);
    }, 300);
  });
}
console.log('ready');
setInterval(() => {}, 1000);
`;

type RunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  entries: JsonlLogEntry[];
};

async function runWithSignals(signals: NodeJS.Signals[]): Promise<RunResult> {
  const cwd = mkdtempSync(join(tmpdir(), 'dev-server-log-signal-'));
  const devlog = spawn(
    process.execPath,
    [
      cliPath,
      '-n',
      'signal',
      '-l',
      '.log/signal.log',
      '--',
      process.execPath,
      '-e',
      gracefulChild,
    ],
    { cwd, stdio: ['pipe', 'pipe', 'pipe'] },
  );

  await new Promise<void>((resolveReady) => {
    devlog.stdout.on('data', (data: Buffer) => {
      if (data.toString().includes('ready')) resolveReady();
    });
  });

  const exited = new Promise<Pick<RunResult, 'code' | 'signal'>>(
    (resolveExit) => {
      devlog.on('exit', (code, signal) => resolveExit({ code, signal }));
    },
  );

  for (const signal of signals) {
    devlog.kill(signal);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }

  const { code, signal } = await exited;
  const entries = readFileSync(join(cwd, '.log/signal.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as JsonlLogEntry);

  return { code, entries, signal };
}

describe.skipIf(process.platform === 'win32')('signal handling', () => {
  it('keeps running until the command exits when signalled twice', async () => {
    const { code, entries, signal } = await runWithSignals([
      'SIGTERM',
      'SIGTERM',
    ]);

    expect(signal).toBeNull();
    expect(code).toBe(0);
    expect(entries.filter((entry) => entry.event === 'signal')).toHaveLength(2);
    expect(entries).toContainEqual(
      expect.objectContaining({ event: 'output', message: 'done' }),
    );
    expect(entries.at(-1)).toMatchObject({ event: 'exit', exitCode: 0 });
  });

  it('forwards SIGINT when stdin is not a terminal', async () => {
    const { code, entries } = await runWithSignals(['SIGINT']);

    expect(code).toBe(0);
    expect(entries).toContainEqual(
      expect.objectContaining({ event: 'output', message: 'received SIGINT' }),
    );
  });

  it('still forwards and drains shutdown when recording a signal fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dev-server-log-signal-error-'));
    const signalListeners = process.listeners('SIGTERM');
    const messages: string[] = [];
    let notified = false;
    const original = vi.mocked(writeToLogSink).getMockImplementation();
    if (original == null) throw new Error('missing log sink implementation');

    vi.mocked(writeToLogSink).mockImplementation(
      (sink, data, maxBytes, retained) => {
        if (typeof data === 'string' && data.includes('received SIGTERM')) {
          throw new Error('mock signal write failure');
        }
        return original(sink, data, maxBytes, retained);
      },
    );

    try {
      const result = await runLoggedProcess({
        cwd,
        label: 'signal-error',
        command: process.execPath,
        args: ['-e', gracefulChild],
        logPath: 'test.log',
        terminalStdout: new Writable({
          write(data, _encoding, callback) {
            if (!notified && data.toString().includes('ready')) {
              notified = true;
              process.emit('SIGTERM');
            }
            callback();
          },
        }),
        terminalStderr: new Writable({
          write(data, _encoding, callback) {
            messages.push(data.toString());
            callback();
          },
        }),
      });

      expect(result.exitCode).toBe(0);
      expect(process.listeners('SIGTERM')).toEqual(signalListeners);
      expect(messages.join('')).toContain(
        'could not record SIGTERM: Error: mock signal write failure',
      );
      const entries = readFileSync(join(cwd, 'test.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as JsonlLogEntry);
      expect(entries).toContainEqual(
        expect.objectContaining({ event: 'output', message: 'done' }),
      );
      expect(entries.filter((entry) => entry.event === 'exit')).toHaveLength(1);
      expect(entries.at(-1)).toMatchObject({ event: 'exit', exitCode: 0 });
    } finally {
      vi.mocked(writeToLogSink).mockImplementation(original);
      rmSync(cwd, { force: true, recursive: true });
    }
  });
});
