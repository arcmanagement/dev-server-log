import { basename, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({
  existsSync: vi.fn(),
  readdirSync: vi.fn(),
  statSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  ...fs,
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-08T09:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  { kind: 'plain text', ext: '.log', otherExt: '.jsonl' },
  { kind: 'JSONL', ext: '.jsonl', otherExt: '.log' },
  { kind: 'extensionless', ext: '', otherExt: '.log' },
])('$kind retention', ({ ext, otherExt }) => {
  it.each([
    0, 2,
  ])('keeps only eligible archives within limit %i', async (limit) => {
    const { buildRotatedLogPath, pruneRotatedLogs } = await import(
      '../src/rotation.js'
    );
    const dir = resolve('synthetic-logs');
    const base = 'app+[test]';
    const logPath = resolve(dir, `${base}${ext}`);
    const timestamp = '2026-12-08T09-00-00-000Z';
    const name = (suffix: string, extension = ext) =>
      `${base}.${suffix}${extension}`;

    const justRotated = buildRotatedLogPath(logPath);
    const newest = buildRotatedLogPath(logPath);
    fs.existsSync.mockReturnValueOnce(true);
    const middle = buildRotatedLogPath(logPath);
    expect([justRotated, newest, middle].map((path) => basename(path))).toEqual(
      [name(timestamp), name(`${timestamp}-1`), name(`${timestamp}-2-1`)],
    );

    const protectedEntries = [
      basename(logPath),
      name(timestamp, otherExt),
      `${base}.sibling.${timestamp}${ext}`,
      `apppt.${timestamp}${ext}`,
      name('2026-02-30T09-00-00-000Z'),
      name(`${timestamp}-0`),
      name(`${timestamp}-01`),
      name(`${timestamp}-1-2-3`),
    ].map((entry) => ({ name: entry, isFile: () => true }));

    const nonRegularEntries = [
      name(`${timestamp}-7`),
      name(`${timestamp}-8`),
    ].map((entry) => ({ name: entry, isFile: () => false }));
    const ages = new Map([
      [middle, 20],
      [justRotated, 10],
      [newest, 30],
    ]);
    fs.readdirSync.mockReturnValue([
      ...protectedEntries,
      ...nonRegularEntries,
      ...Array.from(ages.keys(), (path) => ({
        name: basename(path),
        isFile: () => true,
      })),
    ]);
    // Non-candidates would be among the oldest entries if they reached sorting.
    fs.statSync.mockImplementation((path: string) => ({
      mtimeMs: ages.get(path) ?? 1,
    }));

    pruneRotatedLogs(logPath, limit, justRotated);

    expect(fs.readdirSync).toHaveBeenCalledExactlyOnceWith(dir, {
      withFileTypes: true,
    });
    expect(fs.statSync.mock.calls.map(([path]) => path)).toEqual([
      middle,
      justRotated,
      newest,
    ]);
    const unlinked = fs.unlinkSync.mock.calls.map(([path]) => path);
    expect(unlinked).toEqual(
      limit === 0 ? [newest, middle, justRotated] : [middle],
    );
  });
});
