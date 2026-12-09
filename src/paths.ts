import { join, parse, sep } from 'node:path';

export function createJsonlPath(logPath: string): string {
  const parsed = parse(logPath);
  const filename = `${parsed.name}.jsonl`;

  // Joining a bare Windows drive with a filename makes it drive-absolute.
  if (sep === '\\' && parsed.dir.length === 2 && parsed.dir.endsWith(':')) {
    return parsed.dir + filename;
  }
  return join(parsed.dir, filename);
}
