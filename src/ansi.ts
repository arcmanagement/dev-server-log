const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

const ANSI_ESCAPE_PATTERN = new RegExp(
  [
    // OSC ends with BEL or ST. DCS, SOS, PM and APC end only with ST.
    `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
    `${ESC}[PX^_][^${ESC}]*${ESC}\\\\`,
    // CSI sequences such as colors and cursor movement.
    `${ESC}\\[[0-?]*[ -/]*[@-~]`,
    // Other two-character escapes.
    `${ESC}[@-Z\\\\-_]`,
  ].join('|'),
  'g',
);

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, '');
}
