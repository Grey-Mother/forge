// NOTE: envalid's report, with its ANSI colors, when exactly one setting is wrong
function envalidReport(section: string, name: string, message: string): string {
  const rule: string = '\x1b[37m================================\x1b[0m';
  const report: string = [
    rule,
    ` \x1b[33m${section}\x1b[0m environment variables:`,
    `    \x1b[34m${name}\x1b[0m: ${message}`,
    rule,
  ].join('\n');

  return report;
}

export function missingReport(name: string): string {
  const report: string = envalidReport('Missing', name, 'undefined');

  return report;
}

export function invalidReport(name: string, message: string): string {
  const report: string = envalidReport('Invalid', name, message);

  return report;
}
