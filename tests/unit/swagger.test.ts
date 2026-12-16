import { readFileSync } from 'fs';
import { join } from 'path';

describe('The swagger contract of the run routes', function () {
  const swaggerPath: string = join(__dirname, '../../src/docs/swagger.yaml');
  let swagger: string;

  // NOTE: the text of one operation, from its operationId up to its responses
  function operationOf(operationId: string): string {
    const [, rest]: string[] = swagger.split(`operationId: ${operationId}\n`);
    const [operation]: string[] = rest.split('responses:');

    return operation;
  }

  beforeAll(function () {
    swagger = readFileSync(swaggerPath, 'utf8');
  });

  it.each([{ operationId: 'getRunPrompt' }, { operationId: 'reportRun' }])(
    'should list $operationId under the tag Tickets, with the request id header',
    function ({ operationId }) {
      const operation: string = operationOf(operationId);

      expect(operation).toContain('tags:\n        - Tickets\n');
      expect(operation).toContain(`- $ref: '#/components/parameters/RequestId'\n`);
      expect(operation).not.toContain('UserId');
    },
  );

  // NOTE: the text of one schema, from its name up to the next schema
  function schemaOf(name: string): string {
    const [, rest]: string[] = swagger.split(`\n    ${name}:\n      type: object\n`);
    const [schema]: string[] = rest.split(/\n {4}[A-Za-z]+:\n/);

    return schema;
  }

  it('should answer a run prompt as a required system_prompt and optional results, never null', function () {
    const schema: string = schemaOf('RunPrompt');

    expect(schema).toContain('      required:\n        - system_prompt\n      properties:\n');
    expect(schema).toContain('        system_prompt:\n          type: string\n');
    expect(schema).toContain('        results:\n');
    expect(schema).not.toContain('nullable');
    expect(schema.trimEnd().endsWith('\n      additionalProperties: false')).toBe(true);
  });

  it('should hold no RunInstructions, PlanRunPrompt or instructions field', function () {
    expect(swagger).not.toContain('RunInstructions');
    expect(swagger).not.toContain('PlanRunPrompt');
    expect(swagger).not.toMatch(/^\s+instructions:/m);
  });

  it('should have no tag Runs', function () {
    expect(swagger).not.toMatch(/^\s*- (name: )?Runs$/m);
  });
});
