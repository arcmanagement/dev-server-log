import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { createChildEnv } from '../src/color.js';
import type { JsonlLogEntry } from '../src/types.js';

function terminal(options: { isTTY?: boolean; colorDepth?: number }): Writable {
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  return Object.assign(
    stream,
    { isTTY: options.isTTY },
    options.colorDepth == null
      ? {}
      : { getColorDepth: () => options.colorDepth },
  );
}

const inheritedEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !['FORCE_COLOR', 'NO_COLOR'].includes(key.toUpperCase()),
  ),
);
const childArgs = [
  '-e',
  'const settings = [process.env.FORCE_COLOR ?? null, process.env.NO_COLOR ?? null]; const esc = String.fromCharCode(27); process.stdout.write(esc + "[32m" + JSON.stringify(settings) + esc + "[0m" + String.fromCharCode(10));',
];
const libraryUrl = new URL('../dist/index.js', import.meta.url).href;

function expectCapturedColor(
  path: string,
  settings: readonly (string | null)[],
) {
  const entries = readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as JsonlLogEntry)
    .filter((entry) => entry.event === 'output' && entry.stream === 'stdout');
  const messagePlain = JSON.stringify(settings);
  expect(entries).toMatchObject([
    { messagePlain, message: `\x1b[32m${messagePlain}\x1b[0m` },
  ]);
}

const colorCases = [
  {
    name: 'uses terminal stdout with piped stderr',
    stdoutTTY: true,
    stderrTTY: false,
    auto: true,
    overrides: {},
    settings: ['2', null],
  },
  {
    name: 'keeps piped stdout unforced with terminal stderr',
    stdoutTTY: false,
    stderrTTY: true,
    auto: true,
    overrides: {},
    settings: [null, null],
  },
  {
    name: 'allows opting out on a color terminal',
    stdoutTTY: true,
    stderrTTY: true,
    auto: false,
    overrides: {},
    settings: [null, null],
  },
  {
    name: 'preserves both user values when opting out',
    stdoutTTY: true,
    stderrTTY: true,
    auto: false,
    overrides: { FORCE_COLOR: '0', NO_COLOR: '1' },
    settings: ['0', '1'],
  },
] as const;

describe('createChildEnv', () => {
  it('passes the terminal color level through FORCE_COLOR', () => {
    expect(
      createChildEnv({}, terminal({ isTTY: true, colorDepth: 4 })).FORCE_COLOR,
    ).toBe('1');
    expect(
      createChildEnv({}, terminal({ isTTY: true, colorDepth: 8 })).FORCE_COLOR,
    ).toBe('2');
    expect(
      createChildEnv({}, terminal({ isTTY: true, colorDepth: 24 })).FORCE_COLOR,
    ).toBe('3');
    expect(createChildEnv({}, terminal({ isTTY: true })).FORCE_COLOR).toBe('1');
  });

  it('does not force colors when the terminal cannot show them', () => {
    expect(createChildEnv({}, terminal({})).FORCE_COLOR).toBeUndefined();
    expect(
      createChildEnv({}, terminal({ isTTY: true, colorDepth: 1 })).FORCE_COLOR,
    ).toBeUndefined();
  });

  it('respects FORCE_COLOR and NO_COLOR from the environment', () => {
    const tty = terminal({ isTTY: true, colorDepth: 24 });
    expect(createChildEnv({ FORCE_COLOR: '0' }, tty).FORCE_COLOR).toBe('0');
    expect(createChildEnv({ NO_COLOR: '1' }, tty).FORCE_COLOR).toBeUndefined();
    expect(createChildEnv({ NO_COLOR: '' }, tty).FORCE_COLOR).toBe('3');
    const explicit = { FORCE_COLOR: '0', NO_COLOR: '1' };
    expect(createChildEnv(explicit, tty)).toBe(explicit);
  });

  it('respects lowercase color variables on Windows', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (platform == null) throw new Error('Missing process.platform');

    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const tty = terminal({ isTTY: true, colorDepth: 24 });
      const forced = { force_color: '0' };
      const disabled = { no_color: '1' };
      expect(createChildEnv(forced, tty)).toBe(forced);
      expect(createChildEnv(disabled, tty)).toBe(disabled);
      expect(createChildEnv({ no_color: '' }, tty).FORCE_COLOR).toBe('3');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('lets false opt out and uses auto-detection for true', () => {
    const tty = terminal({ isTTY: true, colorDepth: 24 });
    expect(createChildEnv({}, tty, false).FORCE_COLOR).toBeUndefined();
    expect(createChildEnv({}, tty, true).FORCE_COLOR).toBe('3');
    expect(createChildEnv({}, terminal({}), true).FORCE_COLOR).toBeUndefined();
    expect(
      createChildEnv({}, terminal({ isTTY: true, colorDepth: 1 }), true)
        .FORCE_COLOR,
    ).toBeUndefined();
  });

  it('does not mutate the given env', () => {
    const env = {};
    createChildEnv(env, terminal({ isTTY: true }));
    expect(env).toEqual({});
  });
});

describe('public library colors', () => {
  it('passes inherited environment values along with detected color', async () => {
    const { runLoggedProcess } = (await import(
      libraryUrl
    )) as typeof import('../src/index.js');
    let output = '';
    const terminalStdout = Object.assign(
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          output += chunk.toString();
          callback();
        },
      }),
      { getColorDepth: () => 8, isTTY: true },
    );
    const env: NodeJS.ProcessEnv = Object.assign(
      Object.create({ DEVLOG_INHERITED_TEST: 'kept' }),
      inheritedEnv,
    );

    await runLoggedProcess({
      args: [
        '-e',
        'console.log("FORCE_COLOR=" + process.env.FORCE_COLOR); console.log(process.env.DEVLOG_INHERITED_TEST);',
      ],
      command: process.execPath,
      cwd: mkdtempSync(join(tmpdir(), 'dev-server-log-color-')),
      env,
      label: 'color',
      logPath: '.log/color.log',
      terminalStderr: terminal({}),
      terminalStdout,
    });

    expect(output).toContain('FORCE_COLOR=2');
    expect(output).toContain('kept');
  });

  it.each(colorCases)('$name', async ({
    stdoutTTY,
    stderrTTY,
    auto,
    overrides,
    settings,
  }) => {
    const { runLoggedProcess } = (await import(
      libraryUrl
    )) as typeof import('../src/index.js');
    const result = await runLoggedProcess({
      args: childArgs,
      command: process.execPath,
      cwd: mkdtempSync(join(tmpdir(), 'dev-server-log-color-')),
      env: { ...inheritedEnv, ...overrides },
      label: 'color',
      logPath: 'color.log',
      forceColor: auto,
      terminalStdout: terminal({ isTTY: stdoutTTY, colorDepth: 8 }),
      terminalStderr: terminal({ isTTY: stderrTTY, colorDepth: 24 }),
    });

    expect(result.exitCode).toBe(0);
    expectCapturedColor(result.jsonlPath, settings);
  });
});

describe('built CLI colors', () => {
  it.each(colorCases)('$name', ({
    stdoutTTY,
    stderrTTY,
    auto,
    overrides,
    settings,
  }) => {
    // Give the CLI controlled terminal metadata while both OS streams stay piped.
    const terminalMetadata = `
      Object.assign(process.stdout, { isTTY: ${stdoutTTY}, getColorDepth: () => 8 });
      Object.assign(process.stderr, { isTTY: ${stderrTTY}, getColorDepth: () => 24 });
    `;
    const cwd = mkdtempSync(join(tmpdir(), 'dev-server-log-color-cli-'));
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(terminalMetadata)}`,
        cli,
        '--name',
        'color',
        '--log',
        'color.log',
        ...(auto ? [] : ['--no-force-color']),
        '--',
        process.execPath,
        ...childArgs,
      ],
      {
        cwd,
        env: { ...inheritedEnv, ...overrides },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expectCapturedColor(join(cwd, 'color.jsonl'), settings);
  });
});
