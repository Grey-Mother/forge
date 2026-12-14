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

  it.each([
    { operationId: 'getRunPrompt' },
    { operationId: 'getRunPromptDeprecated' },
    { operationId: 'reportRun' },
  ])(
    'should list $operationId under the tag Tickets, with the request id header',
    function ({ operationId }) {
      const operation: string = operationOf(operationId);

      expect(operation).toContain('tags:\n        - Tickets\n');
      expect(operation).toContain(`- $ref: '#/components/parameters/RequestId'\n`);
      expect(operation).not.toContain('UserId');
    },
  );

  it('should have no tag Runs', function () {
    expect(swagger).not.toMatch(/^\s*- (name: )?Runs$/m);
  });
});
