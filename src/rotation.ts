import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, parse, resolve } from 'node:path';

export type LogSink = {
  path: string;
  fileDescriptor: number;
  bytesWritten: number;
  pending: Map<string, { chunks: Buffer[]; bytes: number }>;
};

let rotatedLogSequence = 0;

export function buildRotatedLogPath(logPath: string): string {
  const parsed = parse(logPath);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const sequence = rotatedLogSequence;
  rotatedLogSequence += 1;

  const suffix = sequence === 0 ? timestamp : `${timestamp}-${sequence}`;
  let rotatedPath = resolve(
    parsed.dir,
    `${parsed.name}.${suffix}${parsed.ext}`,
  );
  let collision = 1;

  while (existsSync(rotatedPath)) {
    rotatedPath = resolve(
      parsed.dir,
      `${parsed.name}.${suffix}-${collision}${parsed.ext}`,
    );
    collision += 1;
  }

  return rotatedPath;
}

export function pruneRotatedLogs(
  logPath: string,
  maxRotatedFiles: number,
  protectedPath?: string,
): void {
  const parsed = parse(logPath);
  const rotatedPrefix = `${parsed.name}.`;
  const protectedLogPath =
    protectedPath == null ? undefined : resolve(protectedPath);
  const rotatedLogs = readdirSync(parsed.dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => resolve(parsed.dir, entry.name))
    .filter((path) => {
      const candidate = parse(path);
      return (
        candidate.ext === parsed.ext && candidate.base.startsWith(rotatedPrefix)
      );
    })
    .map((path) => ({
      path,
      mtimeMs: statSync(path).mtimeMs,
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const keptPaths = new Set<string>();
  if (protectedLogPath != null && maxRotatedFiles > 0) {
    keptPaths.add(protectedLogPath);
  }

  for (const rotatedLog of rotatedLogs) {
    if (keptPaths.size >= maxRotatedFiles) break;
    keptPaths.add(rotatedLog.path);
  }

  for (const rotatedLog of rotatedLogs) {
    if (keptPaths.has(rotatedLog.path)) continue;
    unlinkSync(rotatedLog.path);
  }
}

export function createLogSink(
  logPath: string,
  maxRotatedFiles: number,
): LogSink {
  mkdirSync(dirname(logPath), { recursive: true });

  if (existsSync(logPath) && statSync(logPath).size > 0) {
    const rotatedPath = buildRotatedLogPath(logPath);
    renameSync(logPath, rotatedPath);
    pruneRotatedLogs(logPath, maxRotatedFiles, rotatedPath);
  }

  return {
    path: logPath,
    fileDescriptor: openSync(logPath, 'w'),
    bytesWritten: 0,
    pending: new Map(),
  };
}

export function closeLogSink(
  sink: LogSink,
  maxBytes: number,
  maxRotatedFiles: number,
): string[] {
  try {
    return writeToLogSink(sink, null, maxBytes, maxRotatedFiles);
  } finally {
    closeSync(sink.fileDescriptor);
  }
}

export function rotateLogSink(
  sink: LogSink,
  maxRotatedFiles: number,
): string | undefined {
  if (sink.bytesWritten === 0) return undefined;

  closeSync(sink.fileDescriptor);
  const rotatedPath = buildRotatedLogPath(sink.path);
  renameSync(sink.path, rotatedPath);
  pruneRotatedLogs(sink.path, maxRotatedFiles, rotatedPath);

  sink.fileDescriptor = openSync(sink.path, 'w');
  sink.bytesWritten = 0;

  return rotatedPath;
}

function utf8Width(byte: number): number {
  if (byte >= 0xc2 && byte <= 0xdf) return 2;
  if (byte >= 0xe0 && byte <= 0xef) return 3;
  if (byte >= 0xf0 && byte <= 0xf4) return 4;
  return 1;
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function completeUtf8End(buffer: Buffer): number {
  let start = buffer.length - 1;
  while (
    start > 0 &&
    buffer.length - start < 4 &&
    isContinuation(buffer[start] ?? 0)
  ) {
    start -= 1;
  }
  return utf8Width(buffer[start] ?? 0) > buffer.length - start
    ? start
    : buffer.length;
}

function findUtf8Boundary(buffer: Buffer, offset: number, limit: number) {
  let end = limit;
  while (end > offset && isContinuation(buffer[end] ?? 0)) end -= 1;
  // A character can exceed the file limit by at most three bytes.
  return end > offset ? end : offset + utf8Width(buffer[offset] ?? 0);
}

export function writeToLogSink(
  sink: LogSink,
  data: Buffer | string | null,
  maxBytes: number,
  maxRotatedFiles: number,
  stream = 'lifecycle',
): string[] {
  const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '');
  const pending = sink.pending.get(stream);
  const totalBytes = (pending?.bytes ?? 0) + chunk.length;
  if (totalBytes === 0) return [];

  // Keep the uncommitted prefix separate for each stream.
  if (data != null && totalBytes <= maxBytes && !chunk.includes(0x0a)) {
    const chunks = pending?.chunks ?? [];
    chunks.push(chunk);
    sink.pending.set(stream, { chunks, bytes: totalBytes });
    return [];
  }

  const buffer =
    pending == null
      ? chunk
      : Buffer.concat([...pending.chunks, chunk], totalBytes);
  sink.pending.delete(stream);

  const endOfData = data == null ? buffer.length : completeUtf8End(buffer);
  const completeEnd =
    data == null ? endOfData : buffer.lastIndexOf(0x0a, endOfData - 1) + 1;
  const rotatedPaths: string[] = [];
  const rotate = () => {
    const rotatedPath = rotateLogSink(sink, maxRotatedFiles);
    if (rotatedPath != null) rotatedPaths.push(rotatedPath);
  };
  let offset = 0;

  while (offset < endOfData) {
    const remainingBytes = endOfData - offset;
    if (offset >= completeEnd && remainingBytes <= maxBytes) break;

    const availableBytes = maxBytes - sink.bytesWritten;
    if (remainingBytes <= availableBytes) {
      writeSync(sink.fileDescriptor, buffer.subarray(offset, completeEnd));
      sink.bytesWritten += completeEnd - offset;
      offset = completeEnd;
      break;
    }

    if (availableBytes <= 0) {
      rotate();
      continue;
    }

    // Prefer rotating right after the last line that fits.
    let end = buffer.lastIndexOf(0x0a, offset + availableBytes - 1) + 1;
    if (end <= offset) {
      // The next line does not fit: start it in a new file, and only split
      // it when it is longer than a whole file.
      if (sink.bytesWritten > 0) {
        rotate();
        continue;
      }
      end = Math.min(
        endOfData,
        findUtf8Boundary(buffer, offset, offset + availableBytes),
      );
    }

    writeSync(sink.fileDescriptor, buffer.subarray(offset, end));
    sink.bytesWritten += end - offset;
    offset = end;
  }

  if (offset < buffer.length) {
    const tail = Buffer.from(buffer.subarray(offset));
    sink.pending.set(stream, { chunks: [tail], bytes: tail.length });
  }

  return rotatedPaths;
}

export function writeJsonlEntry(
  sink: LogSink,
  entry: Record<string, unknown>,
  maxBytes: number,
  maxRotatedFiles: number,
): string | undefined {
  const buffer = Buffer.from(`${JSON.stringify(entry)}\n`);

  if (sink.bytesWritten > 0 && sink.bytesWritten + buffer.length > maxBytes) {
    rotateLogSink(sink, maxRotatedFiles);
  }

  writeSync(sink.fileDescriptor, buffer);
  sink.bytesWritten += buffer.length;

  return sink.path;
}
