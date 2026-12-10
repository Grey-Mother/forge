import { Artifact, artifactSchema } from '../../src/servers/artifacts/artifacts.types';
import { createArtifactSchema } from '../../src/servers/artifacts/artifacts.types';
import { CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { randomUUID } from 'crypto';

describe('artifactSchema', function () {
  let valid: Artifact;

  beforeEach(function () {
    valid = {
      id: randomUUID(),
      type: 'plan',
      name: 'Plan for the checkout flag removal',
      url: `https://docs.example.com/plans/${randomUUID()}`,
      user_id: randomUUID(),
      created: '2026-12-08T10:15:00.000Z',
      modified: '2026-12-08T10:15:00.000Z',
    };
  });

  it('should accept an artifact', function () {
    const parsed: Artifact = artifactSchema.parse(valid);

    expect(parsed).toEqual(valid);
  });

  it.each([
    { name: 'an unknown type', change: { type: 'video' } },
    { name: 'a numeric name', change: { name: 1 } },
    { name: 'a missing url', change: { url: undefined } },
    { name: 'an epoch timestamp', change: { created: 1716206400000 } },
    { name: 'an unknown field', change: { ticket_id: randomUUID() } },
  ])('should reject $name', function ({ change }) {
    const { success }: { success: boolean } = artifactSchema.safeParse({ ...valid, ...change });

    expect(success).toBe(false);
  });
});

describe('createArtifactSchema', function () {
  let input: CreateArtifactInput;

  beforeEach(function () {
    input = {
      type: 'design',
      name: 'Checkout page design',
      url: `s3://designs/${randomUUID()}.fig`,
    };
  });

  it('should accept the three fields', function () {
    const parsed: CreateArtifactInput = createArtifactSchema.parse(input);

    expect(parsed).toEqual(input);
  });

  it.each([
    { name: 'a missing type', change: { type: undefined } },
    { name: 'a missing name', change: { name: undefined } },
    { name: 'a missing url', change: { url: undefined } },
    { name: 'a user_id', change: { user_id: randomUUID() } },
    { name: 'an id', change: { id: randomUUID() } },
  ])('should reject $name', function ({ change }) {
    const { success }: { success: boolean } = createArtifactSchema.safeParse({
      ...input,
      ...change,
    });

    expect(success).toBe(false);
  });
});
