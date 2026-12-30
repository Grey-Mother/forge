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
    { operationId: 'getRunInstructions' },
    { operationId: 'reportRun' },
    { operationId: 'saveRunEvents' },
    { operationId: 'listRunEvents' },
    { operationId: 'getRunMcpServers' },
    { operationId: 'listPlanComments' },
  ])(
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

  it('should answer run instructions as a required context, system_prompt, task and subagents and an optional model and effort, never null', function () {
    const schema: string = schemaOf('RunInstructions');

    expect(schema).toContain(
      '      required:\n        - context\n        - task\n        - system_prompt\n        - subagents\n      properties:\n',
    );

    expect(schema).toContain('        model:\n          type: string\n');
    expect(schema).toContain(
      "        effort:\n          allOf:\n            - $ref: '#/components/schemas/Effort'\n",
    );

    expect(schema).toContain(
      "          items:\n            $ref: '#/components/schemas/RunSubagent'\n",
    );

    expect(schema).toContain('        system_prompt:\n          type: string\n');
    expect(schema).toContain('        task:\n          type: string\n');
    expect(schema).toContain(
      "        context:\n          $ref: '#/components/schemas/RunContext'\n",
    );

    expect(schema).not.toContain('nullable');
    expect(schema.trimEnd().endsWith('\n      additionalProperties: false')).toBe(true);
  });

  it('should describe a run context as an open object of a required ticket alone, without build, artifacts, pull_requests, run and review', function () {
    const schema: string = schemaOf('RunContext');
    const fields: string[] = [...schema.matchAll(/^ {8}([a-z_]+):\n/gm)].map(([, name]) => name);

    expect(schema).toContain('      required:\n        - ticket\n      properties:\n');
    expect(fields).toEqual(['ticket']);
    expect(schema).not.toContain('nullable');
    expect(schema.trimEnd().endsWith('\n      additionalProperties: true')).toBe(true);
  });

  it("should describe the context's ticket with its id, its risk as the Risk object, and its pull requests and artifacts as the PullRequest and RunArtifact schemas", function () {
    const schema: string = schemaOf('RunContext');
    const pullRequests: string = schema.slice(schema.indexOf('\n            pull_requests:\n'));
    const artifacts: string = schema.slice(schema.indexOf('\n            artifacts:\n'));

    expect(schema).toContain('required: [id, key, organization, type, tags, repositories]');
    expect(schema).toContain(
      "            risk:\n              $ref: '#/components/schemas/Risk'\n",
    );

    expect(pullRequests).toContain(
      "              items:\n                $ref: '#/components/schemas/PullRequest'\n",
    );

    expect(artifacts).toContain(
      "              items:\n                $ref: '#/components/schemas/RunArtifact'\n",
    );

    expect(schemaOf('RunArtifact')).not.toContain('content:');
  });

  it('should take and answer the pull requests of a gate as PullRequestKey, and set no minimum', function () {
    const list: string =
      "          items:\n            $ref: '#/components/schemas/PullRequestKey'\n";

    expect(schemaOf('DecideGate')).toContain(list);
    expect(schemaOf('DecideGate')).not.toContain('minItems');
    expect(schemaOf('Gate')).toContain(list);
    expect(schemaOf('PullRequestKey')).toContain(
      '      required:\n        - repository\n        - number\n',
    );
  });

  it('should hold the instructions route and no prompt route, RunPrompt, FixRunPrompt or results field', function () {
    expect(swagger).toContain('\n  /v1/tickets/{id}/runs/{run_id}/instructions:\n');
    expect(swagger).not.toContain('/prompt:');
    expect(swagger).not.toContain('RunPrompt');
    expect(swagger).not.toMatch(/^\s+results:/m);
  });

  it('should add tasks and briefs.station to the resolved pipeline as required, and keep every field it had', function () {
    const pipeline: string = schemaOf('Pipeline');
    const briefs: string = schemaOf('PipelineBriefs');

    expect(pipeline).toContain(
      '      required:\n        - version\n        - defaults\n        - briefs\n        - tasks\n        - stations\n        - gates\n        - risks\n        - config\n',
    );

    expect(briefs).toContain(
      '      required:\n        - work\n        - rework\n        - check\n        - advise\n        - station\n',
    );
  });

  it.each([
    { operationId: 'createPlanComment' },
    { operationId: 'updatePlanComment' },
    { operationId: 'deletePlanComment' },
  ])('should declare the headers of $operationId', function ({ operationId }) {
    const operation: string = operationOf(operationId);

    expect(operation).toContain(`- $ref: '#/components/parameters/RequestId'\n`);
    expect(operation).toContain(`- $ref: '#/components/parameters/UserId'\n`);
    expect(operation).toContain(`- $ref: '#/components/parameters/TicketId'\n`);
  });

  it('should take only the text in an edit of a plan comment, and never null in a comment', function () {
    const update: string = schemaOf('UpdatePlanComment');
    const fields: string[] = [...update.matchAll(/^ {8}([a-z_]+):\n/gm)].map(([, name]) => name);

    expect(fields).toEqual(['body']);
    expect(schemaOf('CreatePlanComment')).toContain('\n      additionalProperties: false');
    expect(schemaOf('CreatePlanComment')).not.toContain('        section:\n');
    expect(schemaOf('PlanCommentList')).toContain('- metadata\n        - data\n');
    expect(schemaOf('PlanComment')).not.toContain('nullable');
  });

  it('should have no tag Runs', function () {
    expect(swagger).not.toMatch(/^\s*- (name: )?Runs$/m);
  });
});
