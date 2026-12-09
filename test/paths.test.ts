import { join, resolve, win32 } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { createJsonlPath } from '../src/paths.js';

describe('createJsonlPath', () => {
  it('replaces the extension and keeps relative paths relative', () => {
    expect(createJsonlPath('.log/start-dev.log')).toBe(
      join('.log', 'start-dev.jsonl'),
    );
    expect(createJsonlPath('dev.log')).toBe('dev.jsonl');
    expect(createJsonlPath('.log/dev')).toBe(join('.log', 'dev.jsonl'));
  });

  it('keeps absolute paths absolute', () => {
    const logPath = resolve('/var/log/app/dev.log');
    expect(createJsonlPath(logPath)).toBe(resolve('/var/log/app/dev.jsonl'));
  });

  it('keeps Windows drive-relative, relative and drive-absolute paths distinct', async () => {
    vi.resetModules();
    vi.doMock('node:path', () => win32);
    try {
      const { createJsonlPath } = await import('../src/paths.js');
      expect(createJsonlPath('C:dev.log')).toBe('C:dev.jsonl');
      expect(createJsonlPath('C:logs\\dev.log')).toBe('C:logs\\dev.jsonl');
      expect(createJsonlPath('logs\\dev')).toBe('logs\\dev.jsonl');
      expect(createJsonlPath('C:\\logs\\dev.log')).toBe('C:\\logs\\dev.jsonl');
    } finally {
      vi.doUnmock('node:path');
      vi.resetModules();
    }
  });
});
