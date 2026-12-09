import { execFileSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isMainThread } from 'node:worker_threads';
import spawn from 'cross-spawn';

import { stripAnsi } from './ansi.js';
import { createChildEnv } from './color.js';
import { resolveLogMaxBytes, resolveLogMaxRotatedFiles } from './config.js';
import { formatCommand } from './format.js';
import { createJsonlPath } from './paths.js';
import {
  closeLogSink,
  createLogSink,
  rotateLogSink,
  writeJsonlEntry,
  writeToLogSink,
} from './rotation.js';
import type {
  LogStream,
  RunLoggedProcessOptions,
  RunLoggedProcessResult,
} from './types.js';

const signalExitCodes: Partial<Record<NodeJS.Signals, number>> = {
  SIGINT: 130,
  SIGTERM: 143,
};

function isForegroundTerminalGroup(): boolean {
  if (process.platform === 'win32') return false;

  try {
    const groups = execFileSync(
      '/bin/ps',
      ['-p', String(process.pid), '-o', 'pgid=', '-o', 'tpgid='],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500 },
    )
      .trim()
      .split(/\s+/);
    const [processGroup, terminalGroup] = groups.map(Number);
    if (
      processGroup != null &&
      Number.isInteger(processGroup) &&
      processGroup > 0 &&
      terminalGroup != null &&
      Number.isInteger(terminalGroup)
    ) {
      return processGroup === terminalGroup;
    }
  } catch {
    // The terminal device can still tell us whether forwarding is safe.
  }

  try {
    closeSync(openSync('/dev/tty', 'r'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENXIO') return false;
  }
  // A terminal may already have sent SIGINT to the child.
  return true;
}

// cross-spawn 7 only turns a Windows shell's exit into ENOENT when its
// command lookup found no file. Use the same lookup to identify that case.
const windowsCommandLookup = spawn as typeof spawn & {
  _parse(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ): { file?: string };
};

function resolveWindowsPathCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  // Node passes the first matching Windows environment key in sorted order.
  let pathKey: string | undefined;
  for (const key in env) {
    if (key.toUpperCase() === 'PATH' && (pathKey == null || key < pathKey)) {
      pathKey = key;
    }
  }
  if (pathKey == null) return undefined;
  const directories = env[pathKey]
    ?.split(';')
    .map((entry) => entry.replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (!directories?.some((directory) => !isAbsolute(directory)))
    return undefined;

  // Use absolute candidates so worker lookups use the child's cwd. Keep PATH
  // order, including absolute entries, without changing the child's environment.
  for (const directory of directories) {
    const candidate = resolve(cwd, directory, command);
    const file = windowsCommandLookup._parse(candidate, args, {
      cwd,
      env,
    }).file;
    if (file != null) return file;
  }
  return undefined;
}

export async function runLoggedProcess({
  label,
  command,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  logPath,
  jsonlPath,
  maxBytes,
  maxRotatedFiles,
  forceColor,
  terminalStdout = process.stdout,
  terminalStderr = process.stderr,
}: RunLoggedProcessOptions): Promise<RunLoggedProcessResult> {
  const resolvedLogPath = resolve(cwd, logPath);
  const resolvedJsonlPath = resolve(
    cwd,
    jsonlPath ?? createJsonlPath(resolvedLogPath),
  );
  const logMaxBytes = resolveLogMaxBytes(env, maxBytes);
  const logMaxRotatedFiles = resolveLogMaxRotatedFiles(env, maxRotatedFiles);
  const logSink = createLogSink(resolvedLogPath, logMaxRotatedFiles);
  let jsonlSink: ReturnType<typeof createLogSink>;
  try {
    jsonlSink = createLogSink(resolvedJsonlPath, logMaxRotatedFiles);
  } catch (error) {
    closeLogSink(logSink);
    throw error;
  }
  const outputBuffers: Record<LogStream, string> = {
    stderr: '',
    stdout: '',
  };
  const outputDecoders: Record<LogStream, StringDecoder> = {
    stderr: new StringDecoder('utf8'),
    stdout: new StringDecoder('utf8'),
  };
  let pendingJsonl: Record<string, unknown>[] | undefined = [];
  let awaitingWindowsLookup = false;
  let didStart = false;
  const startedAt = new Date().toISOString();

  const writePlainLog = (data: Buffer | string) => {
    for (const rotatedPath of writeToLogSink(
      logSink,
      data,
      logMaxBytes,
      logMaxRotatedFiles,
    )) {
      terminalStderr.write(`[${label}] rotated log to ${rotatedPath}\n`);
    }
  };

  const appendJsonl = (entry: Record<string, unknown>) => {
    const beforePath = jsonlSink.path;
    const beforeBytes = jsonlSink.bytesWritten;
    if (beforeBytes > 0) {
      const estimated = Buffer.byteLength(`${JSON.stringify(entry)}\n`);
      if (beforeBytes + estimated > logMaxBytes) {
        const rotatedPath = rotateLogSink(jsonlSink, logMaxRotatedFiles);
        if (rotatedPath != null) {
          terminalStderr.write(
            `[${label}] rotated jsonl log to ${rotatedPath}\n`,
          );
        }
      }
    }

    writeJsonlEntry(jsonlSink, entry, logMaxBytes, logMaxRotatedFiles);

    if (beforePath !== jsonlSink.path) {
      terminalStderr.write(`[${label}] rotated jsonl log from ${beforePath}\n`);
    }
  };

  const writeJsonl = (entry: Record<string, unknown>) => {
    const record = { timestamp: new Date().toISOString(), label, ...entry };
    if (pendingJsonl == null) appendJsonl(record);
    else pendingJsonl.push(record);
  };

  const confirmStart = () => {
    if (didStart) return;
    didStart = true;
    appendJsonl({
      timestamp: startedAt,
      label,
      event: 'start',
      command,
      args,
      cwd,
      logPath: resolvedLogPath,
      jsonlPath: resolvedJsonlPath,
      logMaxBytes,
      logMaxRotatedFiles,
    });

    const records = pendingJsonl;
    pendingJsonl = undefined;
    for (const record of records ?? []) appendJsonl(record);
  };

  const writeLifecycleLog = (
    event: 'error' | 'exit' | 'signal',
    message: string,
    extra: Record<string, unknown>,
  ) => {
    writePlainLog(`\n[${new Date().toISOString()}] ${label} ${message}\n`);
    writeJsonl({
      event,
      message,
      messagePlain: message,
      ...extra,
    });
  };

  const writeOutputJsonl = (stream: LogStream, data: Buffer) => {
    outputBuffers[stream] += outputDecoders[stream].write(data);

    const lines = outputBuffers[stream].split(/\r?\n/);
    outputBuffers[stream] = lines.pop() ?? '';

    for (const line of lines) {
      writeJsonl({
        event: 'output',
        stream,
        message: line,
        messagePlain: stripAnsi(line),
      });
    }
  };

  const flushOutputJsonl = () => {
    for (const stream of ['stdout', 'stderr'] as const) {
      outputBuffers[stream] += outputDecoders[stream].end();
      const message = outputBuffers[stream];
      if (message === '') continue;

      writeJsonl({
        event: 'output',
        stream,
        message,
        messagePlain: stripAnsi(message),
      });
      outputBuffers[stream] = '';
    }
  };

  const spawnChild = (spawnCommand: string) =>
    spawn(spawnCommand, args, {
      cwd,
      env: createChildEnv(env, terminalStdout, forceColor),
      stdio: ['inherit', 'pipe', 'pipe'],
    });

  return await new Promise<RunLoggedProcessResult>((done, reject) => {
    let child: ReturnType<typeof spawn>;
    let didFinish = false;

    const cleanup = () => {
      if (didFinish) return;
      didFinish = true;
      process.off('SIGINT', handleSigint);
      process.off('SIGTERM', handleSigterm);
      try {
        closeLogSink(logSink);
      } finally {
        closeLogSink(jsonlSink);
      }
    };

    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      exitCode: number,
    ) => {
      if (didFinish) return;
      cleanup();
      done({
        code,
        exitCode,
        jsonlPath: resolvedJsonlPath,
        logPath: resolvedLogPath,
        signal,
      });
    };

    const handleSignal = (signal: NodeJS.Signals) => {
      try {
        writeLifecycleLog('signal', `received ${signal}`, { signal });
      } catch (error) {
        terminalStderr.write(
          `[${label}] could not record ${signal}: ${String(error)}\n`,
        );
      }

      // A controlling terminal can signal the foreground group even with piped stdin.
      if (signal === 'SIGINT' && isForegroundTerminalGroup()) return;
      child.kill(signal);
    };

    const handleSigint = () => {
      handleSignal('SIGINT');
    };

    const handleSigterm = () => {
      handleSignal('SIGTERM');
    };

    const reportError = (error: unknown) => {
      const { message, name } =
        error instanceof Error ? error : new Error(String(error));
      terminalStderr.write(`${message}\n`);
      writeLifecycleLog('error', `failed: ${message}`, {
        errorName: name,
        errorMessage: message,
      });
    };

    const failToStart = (error: unknown) => {
      pendingJsonl = undefined;
      try {
        reportError(error);
      } catch (logError) {
        cleanup();
        reject(logError);
        return;
      }
      finish(null, null, 1);
    };

    try {
      writePlainLog(`[${startedAt}] ${label} started\n`);
      writePlainLog(`$ ${formatCommand(command, args)}\n`);
      writePlainLog(`log max bytes: ${logMaxBytes}\n`);
      writePlainLog(`log max rotated files: ${logMaxRotatedFiles}\n\n`);
      terminalStderr.write(
        `[${label}] writing logs to ${resolvedLogPath} and ${resolvedJsonlPath} (max ${logMaxBytes} bytes, ${logMaxRotatedFiles} rotated files)\n`,
      );
    } catch (error) {
      cleanup();
      reject(error);
      return;
    }

    let spawnCommand = command;
    try {
      const windows = process.platform === 'win32';
      if (windows && !isAbsolute(command)) {
        // cross-spawn cannot switch cwd when it looks up a command in a worker.
        // Check the child's cwd explicitly before falling back to the usual lookup.
        const fromChildCwd = resolve(cwd, command);
        if (
          /[\\/]/.test(command) ||
          windowsCommandLookup._parse(fromChildCwd, args, { cwd, env }).file !=
            null
        ) {
          spawnCommand = fromChildCwd;
        } else if (!isMainThread) {
          spawnCommand =
            resolveWindowsPathCommand(command, args, cwd, env) ?? command;
        }
      }
      if (
        windows &&
        windowsCommandLookup._parse(spawnCommand, args, { cwd, env }).file ==
          null
      ) {
        // A shell starting is not proof that the requested command started.
        awaitingWindowsLookup = true;
      }
      child = spawnChild(spawnCommand);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        cleanup();
        reject(error);
      } else {
        failToStart(error);
      }
      return;
    }

    const confirmUnambiguousStart = () => {
      if (!didFinish && !awaitingWindowsLookup) confirmStart();
    };
    child.once('spawn', confirmUnambiguousStart);

    child.stdout?.on('data', (data: Buffer) => {
      if (didFinish) return;
      confirmUnambiguousStart();
      terminalStdout.write(data);
      writePlainLog(data);
      writeOutputJsonl('stdout', data);
    });

    child.stderr?.on('data', (data: Buffer) => {
      if (didFinish) return;
      confirmUnambiguousStart();
      terminalStderr.write(data);
      writePlainLog(data);
      writeOutputJsonl('stderr', data);
    });

    child.on('error', (error) => {
      if (didFinish) return;
      const spawnError = error as NodeJS.ErrnoException;
      const failedToStart =
        child.pid == null ||
        (spawnError.code === 'ENOENT' &&
          spawnError.syscall === `spawn ${spawnCommand}`);
      // A signal or IPC error on a running child must still wait for 'close'.
      if (failedToStart) {
        failToStart(error);
      } else {
        confirmStart();
        reportError(error);
      }
    });

    child.once('exit', () => {
      if (!didFinish) confirmStart();
    });
    child.on('close', (code, signal) => {
      if (didFinish) return;
      confirmStart();
      flushOutputJsonl();
      const exitDescription =
        signal == null ? `code ${code ?? 0}` : `signal ${signal}`;
      const exitCode =
        signal == null ? (code ?? 0) : (signalExitCodes[signal] ?? 1);

      writeLifecycleLog('exit', `exited with ${exitDescription}`, {
        code,
        signal,
        exitCode,
      });
      finish(code, signal, exitCode);
    });

    // Keep handling signals until the command exits so that devlog is not
    // killed by a repeated signal while the command is shutting down.
    process.on('SIGINT', handleSigint);
    process.on('SIGTERM', handleSigterm);
  });
}
