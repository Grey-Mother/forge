// NOTE: the level's label goes out as severity, which log pipelines read, beside pino's level number
export function levelFields(label: string, number: number): object {
  const fields: object = { severity: label, level: number };

  return fields;
}
