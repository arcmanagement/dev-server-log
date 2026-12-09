# dev-server-log

AI-shareable dev server logging CLI.

`dev-server-log` wraps a dev server command and writes the same output to:

- the terminal
- a stable plain text log file
- a stable JSONL log file for agents and scripts

This makes `tail -F` and `jq` useful while the command is still running.

## Install

```sh
pnpm add -D dev-server-log
```

Supported Node.js versions are listed in [the package's `engines` field](package.json).

## Usage

Wrap any command after `--`.

```sh
devlog --name start-dev --log .log/start-dev.log -- pnpm start:dev
devlog --name storybook --log .log/storybook.log -- storybook dev --port 6006 --no-open
```

`--jsonl` is optional. When omitted, it is derived from the plain log path.

```text
.log/start-dev.log   -> .log/start-dev.jsonl
.log/storybook.log   -> .log/storybook.jsonl
```

## Colors and TTY

The command receives pipes for stdout and stderr. When the wrapper's stdout
is a color-capable TTY, `devlog` sets `FORCE_COLOR` for the command based on
the terminal's color depth (4 → 1, 8 → 2, 24 → 3). A TTY without depth
information defaults to level 1. JSONL keeps colors in `message` and
provides a color-free `messagePlain`.

- Detection uses the wrapper's stdout (`terminalStdout` in the library API)
  for both child streams. Redirecting only stderr keeps detection active.
  Redirecting stdout disables it even when stderr is a terminal.
- Any existing `FORCE_COLOR` value, including `0`, is passed through. A
  non-empty `NO_COLOR` also prevents automatic injection. Both variables
  are preserved when supplied together. An empty `NO_COLOR` allows detection.
- `--no-force-color` and the library's `forceColor: false` disable automatic
  injection and preserve existing environment settings. In the library,
  `forceColor: true` uses the same detection as omitting the option. Set
  `FORCE_COLOR` explicitly to force color when stdout is redirected.

The wrapper does not give the command a PTY. Keyboard shortcuts that depend
on one, such as Vite's `press h + enter`, are unavailable.

## package.json examples

```json
{
  "scripts": {
    "dev": "devlog --name dev --log .log/dev.log -- vite dev",
    "storybook": "devlog --name storybook --log .log/storybook.log -- storybook dev --port 6006 --no-open"
  }
}
```

For a NestJS app:

```json
{
  "scripts": {
    "start:dev": "devlog --name start-dev --log .log/start-dev.log -- nest start --watch"
  }
}
```

## Stopping a command

In a POSIX controlling terminal, Ctrl+C sends SIGINT directly to the foreground
process group. devlog skips forwarding SIGINT in that group, including when
stdin is redirected. Supervisors that signal only devlog should use SIGTERM
in this mode. Without a controlling terminal, devlog forwards parent-only
SIGINT and SIGTERM. If the terminal foreground group cannot be read and
devlog cannot confirm the absence of a controlling terminal, it skips forwarding
SIGINT. Windows keeps the existing signal forwarding behavior. devlog waits
for the command's streams to close before
finishing, even if it receives repeated signals.

## Reading logs

Humans can follow the plain text log:

```sh
tail -F .log/start-dev.log
```

The plain text log keeps the command's output as is, including ANSI color
codes, so `tail -F` shows it in color. Use `less -R` to page through it, or
search `messagePlain` in the JSONL log when you need text without colors.

Agents and scripts can query JSONL:

```sh
jq 'select(.event == "output" and (.messagePlain | test("error|failed"; "i")))' .log/start-dev.jsonl
jq 'select(.event == "output" and .stream == "stderr")' .log/storybook.jsonl
```

Output entries keep both the original ANSI-colored message and a searchable plain message.

```json
{
  "timestamp": "2026-06-02T12:00:00.000Z",
  "label": "start-dev",
  "event": "output",
  "stream": "stderr",
  "message": "\u001b[31mfailed\u001b[39m",
  "messagePlain": "failed"
}
```

## Rotation

Defaults:

- max size: `10MB`
- rotated files kept: `2`

Configure with CLI options:

```sh
devlog --name dev --log .log/dev.log --max-bytes 20MB --max-rotated-files 4 -- pnpm dev
```

Or environment variables:

```sh
DEV_SERVER_LOG_MAX_BYTES=20MB DEV_SERVER_LOG_MAX_ROTATED_FILES=4 pnpm dev
```

Plain logs keep each fitting line in one file. The terminal still receives
output immediately. In the file, a partial line can wait for its newline, the
rotation threshold, or process exit. stdout and stderr are framed separately
and written as lines or oversized segments become ready. On close, pending
stdout then stderr is written before the exit record.

Set the byte limit to a positive safe integer. An oversized plain line splits
at UTF-8 character boundaries. If one character is wider than the configured
limit, that character may exceed the budget by up to three bytes.

JSONL rotates only between entries, so JSON lines are not split.

## Library API

```ts
import { runLoggedProcess } from 'dev-server-log'

const result = await runLoggedProcess({
  label: 'start-dev',
  command: 'pnpm',
  args: ['start:dev'],
  logPath: '.log/start-dev.log',
})

process.exitCode = result.exitCode
```

`createJsonlPath(logPath)` preserves relative and absolute paths, including
drive-relative paths on Windows. Resolve its result against your chosen base
directory if you need an absolute path. `runLoggedProcess` resolves its log
paths against the supplied `cwd`.

The public `normalizeForwardedArgs` export was removed. Pass only the child
command's arguments through the library's `args` option, leaving out the leading
CLI separator `--`. `runLoggedProcess` passes those arguments to the child unchanged.

## Publishing

Publishing is handled by GitHub Actions on `v*` tags.

Publishing uses npm Trusted Publishing from the `publish.yml` GitHub Actions workflow.
