import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';

it('streams stderr for a relative Windows batch file in a worker cwd', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'devlog-windows-worker-'));
  writeFileSync(join(cwd, 'stderr-only.cmd'), '@echo off\r\n');
  // Use the actual cross-spawn Windows lookup in a worker thread. Stub only
  // the OS-child boundary so the same regression runs in non-Windows CI.
  const worker = new Worker(
    String.raw`
      const { EventEmitter } = require('node:events');
      const { readFileSync } = require('node:fs');
      const { join } = require('node:path');
      const { PassThrough, Writable } = require('node:stream');
      const { parentPort, workerData } = require('node:worker_threads');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.PATHEXT ??= '.CMD';

      const child = Object.assign(new EventEmitter(), {
        pid: 123, stdout: new PassThrough(), stderr: new PassThrough(),
      });
      require('node:child_process').spawn = () => child;
      const terminal = new Writable({ write(_chunk, _encoding, done) { done(); } });
      const entries = () => readFileSync(join(workerData.cwd, 'worker.jsonl'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line));

      import(workerData.moduleUrl).then(async ({ runLoggedProcess }) => {
        const run = runLoggedProcess({
          label: 'worker', command: './stderr-only.cmd', cwd: workerData.cwd,
          logPath: 'worker.log', terminalStderr: terminal, terminalStdout: terminal,
        });
        child.stderr.write('worker is running\r\n');
        const running = entries();
        child.emit('exit', 7, null);
        child.emit('close', 7, null);
        parentPort.postMessage({ running, complete: entries(), result: await run });
      }).catch((error) => setImmediate(() => { throw error; }));
    `,
    {
      eval: true,
      workerData: {
        cwd,
        moduleUrl: new URL('../dist/index.js', import.meta.url).href,
      },
    },
  );

  try {
    const [{ running, complete, result }] = await once(worker, 'message');
    expect(running).toMatchObject([
      { event: 'start', command: './stderr-only.cmd' },
      { event: 'output', stream: 'stderr', message: 'worker is running' },
    ]);
    expect(complete).toMatchObject([...running, { event: 'exit', code: 7 }]);
    expect(result).toMatchObject({ code: 7, exitCode: 7 });
  } finally {
    await worker.terminate();
    rmSync(cwd, { recursive: true, force: true });
  }
});
