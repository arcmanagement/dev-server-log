import type { Writable } from 'node:stream';

type TerminalWritable = Writable & {
  isTTY?: boolean;
  getColorDepth?: (env?: NodeJS.ProcessEnv) => number;
};

function colorLevel(depth: number): number {
  if (depth >= 24) return 3;
  if (depth >= 8) return 2;
  return 1;
}

function colorEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  if (process.platform !== 'win32') return env[name];

  // Node passes the first lexicographic spelling when Windows keys collide.
  let first: string | undefined;
  for (const key in env) {
    if (key.toUpperCase() === name && (first == null || key < first)) {
      first = key;
    }
  }
  return env[first ?? name];
}

// The child writes to pipes, so tools that detect color support from
// isTTY would disable colors. Pass the terminal's color support through
// FORCE_COLOR unless the user already decided with FORCE_COLOR/NO_COLOR.
export function createChildEnv(
  env: NodeJS.ProcessEnv,
  terminal: Writable,
  forceColor?: boolean,
): NodeJS.ProcessEnv {
  if (forceColor === false) return env;
  if (
    colorEnvValue(env, 'FORCE_COLOR') != null ||
    (colorEnvValue(env, 'NO_COLOR') ?? '') !== ''
  )
    return env;

  const { getColorDepth, isTTY } = terminal as TerminalWritable;
  const depth = isTTY === true ? (getColorDepth?.call(terminal, env) ?? 4) : 1;
  if (forceColor !== true && depth < 4) return env;

  // Match spawn's enumeration, including inherited enumerable variables.
  const childEnv = Object.create(null) as NodeJS.ProcessEnv;
  for (const key in env) {
    childEnv[key] = env[key];
  }
  childEnv.FORCE_COLOR = String(colorLevel(depth));
  return childEnv;
}
