// NOTE: envalid's report, with its ANSI colors, when exactly one setting is missing
export function missingReport(name: string): string {
  const rule: string = '\x1b[37m================================\x1b[0m';
  const report: string = [
    rule,
    ' \x1b[33mMissing\x1b[0m environment variables:',
    `    \x1b[34m${name}\x1b[0m: undefined`,
    rule,
  ].join('\n');

  return report;
}
