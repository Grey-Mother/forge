import {
  artifactSummarySchema,
  createArtifactSchema,
  CreateArtifactInput,
  ArtifactSummary,
  artifactSchema,
  Artifact,
} from '../../src/servers/artifacts/artifacts.types';
import { buildArtifact, buildImageInput } from '../utils/builders';
import { randomUUID } from 'crypto';

describe('artifactSchema', function () {
  let valid: Artifact;

  beforeEach(function () {
    valid = {
      id: randomUUID(),
      type: 'plan',
      name: 'Plan for the checkout flag removal',
      content: `# Plan ${randomUUID()}`,
      user_id: randomUUID(),
      created: '2026-12-08T10:15:00.000Z',
      modified: '2026-12-08T10:15:00.000Z',
    };
  });

  it('should accept an artifact', function () {
    const parsed: Artifact = artifactSchema.parse(valid);

    expect(parsed).toEqual(valid);
  });

  it('should accept an image with what it shows', function () {
    const image: Artifact = buildArtifact(buildImageInput());
    const parsed: Artifact = artifactSchema.parse(image);

    expect(parsed).toEqual(image);
  });

  it.each([
    { name: 'an unknown type', change: { type: 'video' } },
    { name: 'an image of null', change: { image: null } },
    {
      name: 'an unknown stage',
      change: { image: { stage: 'during', screen: 'Board', size: 'desktop' } },
    },
    {
      name: 'an unknown size',
      change: { image: { stage: 'after', screen: 'Board', size: 'watch' } },
    },
    { name: 'an image without a screen', change: { image: { stage: 'after', size: 'desktop' } } },
    {
      name: 'an image with an extra field',
      change: { image: { stage: 'after', screen: 'Board', size: 'desktop', theme: 'dark' } },
    },
    { name: 'a numeric name', change: { name: 1 } },
    { name: 'a missing content', change: { content: undefined } },
    { name: 'a url', change: { url: 'https://docs.example.com/plans/1' } },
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
      content: `https://designs.example.com/${randomUUID()}`,
    };
  });

  it('should accept the three fields', function () {
    const parsed: CreateArtifactInput = createArtifactSchema.parse(input);

    expect(parsed).toEqual(input);
  });

  it('should accept what an image shows', function () {
    const sent: CreateArtifactInput = buildImageInput();
    const parsed: CreateArtifactInput = createArtifactSchema.parse(sent);

    expect(parsed).toEqual(sent);
  });

  it.each([
    { name: 'a missing type', change: { type: undefined } },
    { name: 'a missing name', change: { name: undefined } },
    { name: 'a missing content', change: { content: undefined } },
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

describe('artifactSummarySchema', function () {
  let summary: ArtifactSummary;

  beforeEach(function () {
    summary = {
      id: randomUUID(),
      type: 'plan',
      name: 'Plan for the checkout flag removal',
      user_id: randomUUID(),
      created: '2026-12-08T10:15:00.000Z',
      modified: '2026-12-08T10:15:00.000Z',
    };
  });

  it('should accept an artifact without its content', function () {
    const parsed: ArtifactSummary = artifactSummarySchema.parse(summary);

    expect(parsed).toEqual(summary);
  });

  it('should reject an artifact with its content', function () {
    const { success }: { success: boolean } = artifactSummarySchema.safeParse({
      ...summary,
      content: '# Plan',
    });

    expect(success).toBe(false);
  });
});
