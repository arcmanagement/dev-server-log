import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';

it.each([
  { command: './stderr-only.cmd', directory: '.', searchPath: undefined },
  { command: 'stderr-only.cmd', directory: '.', searchPath: undefined },
  { command: 'stderr-only.cmd', directory: 'bin', searchPath: 'missing;"bin"' },
])('streams $command from $directory in a Windows worker cwd', async ({
  command,
  directory,
  searchPath,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), 'devlog-windows-worker-'));
  mkdirSync(join(cwd, directory), { recursive: true });
  writeFileSync(join(cwd, directory, 'stderr-only.cmd'), '@echo off\r\n');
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
        .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));

      import(workerData.moduleUrl).then(async ({ runLoggedProcess }) => {
        const run = runLoggedProcess({
          label: 'worker', command: workerData.command, cwd: workerData.cwd,
          env: workerData.searchPath === undefined
            ? process.env : Object.create({ Path: workerData.searchPath }),
          logPath: 'worker.log', terminalStderr: terminal, terminalStdout: terminal,
        });
        child.stderr.write('worker is running\r\n');
        child.stdout.write('still running\r\n');
        const running = entries();
        child.stdout.write('tail');
        child.emit('exit', 7, null);
        child.emit('close', 7, null);
        parentPort.postMessage({ running, complete: entries(), result: await run });
      }).catch((error) => setImmediate(() => { throw error; }));
    `,
    {
      eval: true,
      workerData: {
        cwd,
        command,
        searchPath,
        moduleUrl: new URL('../dist/index.js', import.meta.url).href,
      },
    },
  );

  try {
    const [{ running, complete, result }] = await once(worker, 'message');
    expect(running).toMatchObject([
      { event: 'start', command },
      { event: 'output', stream: 'stderr', message: 'worker is running' },
      { event: 'output', stream: 'stdout', message: 'still running' },
    ]);
    expect(complete).toMatchObject([
      ...running,
      { event: 'output', stream: 'stdout', message: 'tail' },
      { event: 'exit', code: 7 },
    ]);
    expect(result).toMatchObject({ code: 7, exitCode: 7 });
  } finally {
    await worker.terminate();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'win32')(
  'runs a relative batch file in a worker with a separate cwd on Windows',
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'devlog-windows-native-'));
    writeFileSync(
      join(cwd, 'worker fixture.cmd'),
      '@echo off\r\n1>&2 echo worker stderr\r\nexit /b 7\r\n',
    );
    const worker = new Worker(
      `
        const { Writable } = require('node:stream');
        const { parentPort, workerData } = require('node:worker_threads');
        const terminal = new Writable({ write(_chunk, _encoding, done) { done(); } });
        import(workerData.moduleUrl).then(async ({ runLoggedProcess }) => {
          const result = await runLoggedProcess({
            label: 'worker', command: 'worker fixture.cmd', cwd: workerData.cwd,
            logPath: 'native.log', terminalStderr: terminal, terminalStdout: terminal,
          });
          parentPort.postMessage(result);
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
      const [result] = await once(worker, 'message');
      expect(result).toMatchObject({ code: 7, exitCode: 7 });
      const records: unknown = readFileSync(join(cwd, 'native.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records).toMatchObject([
        { event: 'start', command: 'worker fixture.cmd' },
        { event: 'output', stream: 'stderr', message: 'worker stderr' },
        { event: 'exit', code: 7 },
      ]);
    } finally {
      await worker.terminate();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform === 'win32')(
  'writes live JSONL for a batch file found through a relative Windows worker PATH',
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'devlog-windows-relative-path-'));
    const command = 'relative-path-worker.cmd';
    const searchPath = `bin;${join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')}`;
    mkdirSync(join(cwd, 'bin'));
    writeFileSync(
      join(cwd, 'bin', command),
      '@echo off\r\n"%DEVLOG_NODE%" "%DEVLOG_FIXTURE%"\r\nexit /b %errorlevel%\r\n',
    );
    writeFileSync(
      join(cwd, 'fixture.cjs'),
      `const { existsSync } = require('node:fs');
process.stderr.write('worker stderr\\n');
process.stdout.write('worker stdout\\n');
process.stdout.write('PATH=' + process.env.Path + '\\n');
const deadline = Date.now() + 10000;
const timer = setInterval(() => {
  if (existsSync('finish')) {
    clearInterval(timer);
    process.stdout.write('tail');
    process.exitCode = 1;
  } else if (Date.now() >= deadline) {
    clearInterval(timer);
    process.exitCode = 99;
  }
}, 20);
`,
    );
    const worker = new Worker(
      `
        const { Writable } = require('node:stream');
        const { parentPort, workerData } = require('node:worker_threads');
        const terminal = new Writable({ write(_chunk, _encoding, done) { done(); } });
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
        env.Path = workerData.searchPath;
        env.DEVLOG_NODE = process.execPath;
        env.DEVLOG_FIXTURE = require('node:path').join(workerData.cwd, 'fixture.cjs');
        import(workerData.moduleUrl).then(async ({ runLoggedProcess }) => {
          const result = await runLoggedProcess({
            label: 'worker', command: workerData.command, cwd: workerData.cwd, env,
            logPath: 'native.log', terminalStderr: terminal, terminalStdout: terminal,
          });
          parentPort.postMessage(result);
        }).catch((error) => setImmediate(() => { throw error; }));
      `,
      {
        eval: true,
        workerData: {
          command,
          cwd,
          searchPath,
          moduleUrl: new URL('../dist/index.js', import.meta.url).href,
        },
      },
    );
    const result = once(worker, 'message');
    const readRecords = () =>
      readFileSync(join(cwd, 'native.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));

    try {
      const running = await Promise.race([
        vi.waitFor(
          () => {
            const records = readRecords();
            expect(records).toHaveLength(4);
            expect(records[0]).toMatchObject({ event: 'start', command });
            expect(records.slice(1)).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  event: 'output',
                  stream: 'stderr',
                  message: 'worker stderr',
                }),
                expect.objectContaining({
                  event: 'output',
                  stream: 'stdout',
                  message: 'worker stdout',
                }),
                expect.objectContaining({
                  event: 'output',
                  stream: 'stdout',
                  message: `PATH=${searchPath}`,
                }),
              ]),
            );
            return records;
          },
          { timeout: 5000 },
        ),
        result.then(([completed]) => {
          throw new Error(
            `Worker finished before the live log could be checked: ${JSON.stringify(completed)}\n${readFileSync(join(cwd, 'native.log'), 'utf8')}`,
          );
        }),
      ]);
      writeFileSync(join(cwd, 'finish'), '');
      expect((await result)[0]).toMatchObject({ code: 1, exitCode: 1 });
      expect(readRecords()).toMatchObject([
        ...running,
        { event: 'output', stream: 'stdout', message: 'tail' },
        { event: 'exit', code: 1 },
      ]);
    } finally {
      writeFileSync(join(cwd, 'finish'), '');
      await worker.terminate();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  15000,
);
