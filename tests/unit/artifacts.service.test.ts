import {
  CreateArtifactInput,
  UpdateArtifactInput,
  ArtifactFilters,
  ListedArtifact,
  ArtifactList,
  Artifact,
} from '../../src/servers/artifacts/artifacts.types';
import { buildArtifactSummary, buildImageContent, buildArtifact } from '../utils/builders';
import { BadRequestError, ForbiddenError, ConflictError } from '../../src/helpers/errors';
import { ArtifactsService } from '../../src/servers/artifacts/artifacts.service';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { buildImageInput, REFUSED_CONTENTS } from '../utils/builders';
import { Pagination } from '../../src/middlewares/paginate';
import { NotFoundError } from '../../src/helpers/errors';
import { Database } from '../../src/helpers/constants';
import { randomUUID } from 'crypto';
import { DatabaseError } from 'pg';
import { Mock, vi } from 'vitest';
import { Context } from 'koa';

describe('When creating an artifact', function () {
  const create: Mock = vi.fn();
  const artifactsModel: ArtifactsModel = { create } as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let input: CreateArtifactInput;
  let artifact: Artifact;
  let userId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    userId = randomUUID();
    input = { type: 'plan', name: 'Plan', content: `# Plan ${randomUUID()}` };
    artifact = { id: randomUUID(), ...input } as Artifact;
    ctx = { get: () => userId } as unknown as Context;
  });

  it('should save the artifact for the user in X-User-Id', async function () {
    create.mockResolvedValue(artifact);

    const result: Artifact = await artifactsService.createArtifact(ctx, input);

    expect(result).toEqual(artifact);
    expect(create).toHaveBeenCalledWith(input, userId);
  });

  it.each([
    { mimeType: 'image/png' as const },
    { mimeType: 'image/jpeg' as const },
    { mimeType: 'image/webp' as const },
  ])('should save an image of $mimeType', async function ({ mimeType }) {
    const image: CreateArtifactInput = buildImageInput({ content: buildImageContent(mimeType) });

    create.mockResolvedValue(artifact);

    const result: Artifact = await artifactsService.createArtifact(ctx, image);

    expect(result).toEqual(artifact);
    expect(create).toHaveBeenCalledWith(image, userId);
  });

  it.each([
    {
      name: 'an image without image',
      change: { image: undefined },
      message: 'An artifact of type image needs image: its stage, screen and size',
    },
    {
      name: 'a plan with image',
      change: { type: 'plan' as const, content: '# Plan' },
      message: 'Only an artifact of type image can have image',
    },
    ...REFUSED_CONTENTS.map(({ name, content, message }) => ({
      name,
      change: { content },
      message,
    })),
  ])('should refuse $name, and save nothing', async function ({ change, message }) {
    const expected: BadRequestError = new BadRequestError(message);
    const refused: CreateArtifactInput = buildImageInput(change);
    const result: Promise<Artifact> = artifactsService.createArtifact(ctx, refused);

    await expect(result).rejects.toEqual(expected);
    expect(create).not.toHaveBeenCalled();
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    create.mockRejectedValue(err);

    const result: Promise<Artifact> = artifactsService.createArtifact(ctx, input);

    await expect(result).rejects.toBe(err);
  });
});

describe('When updating an artifact', function () {
  const update: Mock = vi.fn();
  const findUngatedRisk: Mock = vi.fn();
  const listSummariesByIds: Mock = vi.fn();
  const model: object = { update, findUngatedRisk, listSummariesByIds };
  const artifactsModel: ArtifactsModel = model as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let input: UpdateArtifactInput;
  let artifactId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();
    listSummariesByIds.mockResolvedValue([]);

    artifactId = randomUUID();
    input = { content: `# Plan ${randomUUID()}` };
    ctx = {
      params: { id: artifactId },
      state: { user: { id: randomUUID(), email: 'maya@example.com', role: 'member' } },
    } as unknown as Context;
  });

  it('should update the artifact of the id in the path', async function () {
    const artifact: Artifact = { id: artifactId, ...input } as Artifact;

    update.mockResolvedValue(artifact);

    const result: Artifact = await artifactsService.updateArtifact(ctx, input);

    expect(result).toEqual(artifact);
    expect(update).toHaveBeenCalledWith(artifactId, input);
  });

  it('should reject with NotFoundError when no artifact has the id', async function () {
    const expected: NotFoundError = new NotFoundError(`Artifact '${artifactId}' does not exist`);

    update.mockResolvedValue(undefined);

    const result: Promise<Artifact> = artifactsService.updateArtifact(ctx, input);

    await expect(result).rejects.toEqual(expected);
  });

  it.each([
    {
      name: 'the text of a plan',
      saved: { type: 'plan' as const, name: 'Plan', content: '# Plan' },
      sent: { content: '<svg/>' },
    },
    { name: 'the name of an image', saved: buildImageInput(), sent: { name: 'Board' } },
    {
      name: 'the picture of an image',
      saved: buildImageInput(),
      sent: { content: buildImageContent('image/webp') },
    },
  ])('should change $name', async function ({ saved, sent }) {
    const artifact: Artifact = { ...buildArtifact(saved), id: artifactId };

    listSummariesByIds.mockResolvedValue([buildArtifactSummary(artifact)]);
    update.mockResolvedValue({ ...artifact, ...sent });

    const result: Artifact = await artifactsService.updateArtifact(ctx, sent);

    expect(result).toEqual({ ...artifact, ...sent });
    expect(update).toHaveBeenCalledWith(artifactId, sent);
  });

  it.each(REFUSED_CONTENTS)(
    'should refuse $name for an image, and change nothing',
    async function ({ content, message }) {
      const expected: BadRequestError = new BadRequestError(message);
      const artifact: Artifact = buildArtifact(buildImageInput());

      listSummariesByIds.mockResolvedValue([buildArtifactSummary(artifact)]);

      const result: Promise<Artifact> = artifactsService.updateArtifact(ctx, { content });

      await expect(result).rejects.toEqual(expected);
      expect(listSummariesByIds).toHaveBeenCalledWith([artifactId]);
      expect(update).not.toHaveBeenCalled();
    },
  );

  it("should refuse a member's change to an artifact of an R0 ticket, and change nothing", async function () {
    const expected: ForbiddenError = new ForbiddenError(
      'Your role, member, cannot change an artifact of a ticket with risk R0: nobody would approve the ticket before it merges',
    );

    findUngatedRisk.mockResolvedValue('R0');

    const result: Promise<Artifact> = artifactsService.updateArtifact(ctx, input);

    await expect(result).rejects.toEqual(expected);
    expect(findUngatedRisk).toHaveBeenCalledWith(artifactId);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('When listing artifacts', function () {
  const list: Mock = vi.fn();
  const artifactsModel: ArtifactsModel = { list } as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let pagination: Pagination;
  let filters: ArtifactFilters;
  let data: ListedArtifact[];
  let total: number;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    pagination = { page: 3, limit: 2, offset: 4, sort: 'asc', sortBy: 'modified' };
    filters = { type: 'plan', user_id: randomUUID() };
    ctx = { state: { pagination } } as Context;
    data = [{ id: randomUUID() } as ListedArtifact];
    total = 7;

    list.mockResolvedValue({ data, total });
  });

  it('should list with the filters and the pagination and build the metadata', async function () {
    const expected: ArtifactList = {
      metadata: { limit: pagination.limit, page: pagination.page, total },
      data,
    };

    const result: ArtifactList = await artifactsService.listArtifacts(ctx, filters);

    expect(result).toEqual(expected);
    expect(list).toHaveBeenCalledWith(filters, pagination);
  });

  it('should put metadata before data', async function () {
    const result: ArtifactList = await artifactsService.listArtifacts(ctx, filters);
    const keys: string[] = Object.keys(result);

    expect(keys).toEqual(['metadata', 'data']);
  });
});

describe('When deleting an artifact', function () {
  const deleteById: Mock = vi.fn();
  const model: object = { deleteById };
  const artifactsModel: ArtifactsModel = model as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let artifactId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    artifactId = randomUUID();
    ctx = { params: { id: artifactId } } as unknown as Context;
  });

  it('should reject with ConflictError when Postgres refuses to delete an attached artifact', async function () {
    const expected: ConflictError = new ConflictError(
      `Artifact '${artifactId}' is attached to a ticket`,
    );

    const refused: DatabaseError = Object.assign(new DatabaseError('foreign key', 0, 'error'), {
      code: Database.FOREIGN_KEY_VIOLATION,
    });

    deleteById.mockRejectedValue(refused);

    const result: Promise<void> = artifactsService.deleteArtifactById(ctx);

    await expect(result).rejects.toEqual(expected);
  });

  it('should reject with the error itself when the delete fails for another reason', async function () {
    const failure: Error = new Error('connection lost');
    deleteById.mockRejectedValue(failure);

    const result: Promise<void> = artifactsService.deleteArtifactById(ctx);

    await expect(result).rejects.toBe(failure);
  });

  it('should delete the artifact with the id in the path', async function () {
    deleteById.mockResolvedValue({ id: artifactId });

    const result: Promise<void> = artifactsService.deleteArtifactById(ctx);

    await expect(result).resolves.toBeUndefined();
    expect(deleteById).toHaveBeenCalledWith(artifactId);
  });

  it('should reject with NotFoundError when no artifact was deleted', async function () {
    const expected: NotFoundError = new NotFoundError(`Artifact '${artifactId}' does not exist`);
    deleteById.mockResolvedValue(undefined);

    const result: Promise<void> = artifactsService.deleteArtifactById(ctx);

    await expect(result).rejects.toEqual(expected);
  });
});
