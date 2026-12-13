import { ArtifactFilters, ArtifactList } from '../../src/servers/artifacts/artifacts.types';
import { Artifact, CreatedArtifact } from '../../src/servers/artifacts/artifacts.types';
import { CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { ArtifactsService } from '../../src/servers/artifacts/artifacts.service';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { ConflictError, NotFoundError } from '../../src/helpers/errors';
import { Pagination } from '../../src/middlewares/paginate';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';
import { Context } from 'koa';

describe('When creating an artifact', function () {
  const create: Mock = vi.fn();
  const getByUrl: Mock = vi.fn();
  const artifactsModel: ArtifactsModel = { create, getByUrl } as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let input: CreateArtifactInput;
  let artifact: Artifact;
  let userId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    userId = randomUUID();
    input = { type: 'plan', name: 'Plan', url: `https://docs.example.com/${randomUUID()}` };
    artifact = { id: randomUUID(), ...input } as Artifact;
    ctx = { get: () => userId } as unknown as Context;
  });

  it('should save a new url for the user in X-User-Id and say it was created', async function () {
    const expected: CreatedArtifact = { artifact, created: true };
    create.mockResolvedValue(artifact);

    const result: CreatedArtifact = await artifactsService.createArtifact(ctx, input);

    expect(result).toEqual(expected);
    expect(create).toHaveBeenCalledWith(input, userId);
    expect(getByUrl).not.toHaveBeenCalled();
  });

  it('should return the saved artifact of a taken url and say it was not created', async function () {
    const expected: CreatedArtifact = { artifact, created: false };
    create.mockResolvedValue(undefined);
    getByUrl.mockResolvedValue(artifact);

    const result: CreatedArtifact = await artifactsService.createArtifact(ctx, input);

    expect(result).toEqual(expected);
    expect(getByUrl).toHaveBeenCalledWith(input.url);
  });

  it('should fail when the artifact of a taken url is gone before it is read', async function () {
    const expected: Error = new Error(`Artifact with url '${input.url}' was deleted during create`);
    create.mockResolvedValue(undefined);
    getByUrl.mockResolvedValue(undefined);

    const result: Promise<CreatedArtifact> = artifactsService.createArtifact(ctx, input);

    await expect(result).rejects.toEqual(expected);
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    create.mockRejectedValue(err);

    const result: Promise<CreatedArtifact> = artifactsService.createArtifact(ctx, input);

    await expect(result).rejects.toBe(err);
  });
});

describe('When getting an artifact', function () {
  const getById: Mock = vi.fn();
  const artifactsModel: ArtifactsModel = { getById } as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let artifactId: string;
  let artifact: Artifact;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    artifactId = randomUUID();
    artifact = { id: artifactId } as Artifact;
    ctx = { params: { id: artifactId } } as unknown as Context;
  });

  it('should return the artifact with the id in the path', async function () {
    getById.mockResolvedValue(artifact);

    const result: Artifact = await artifactsService.getArtifactById(ctx);

    expect(result).toBe(artifact);
    expect(getById).toHaveBeenCalledWith(artifactId);
  });

  it('should reject with NotFoundError when the artifact does not exist', async function () {
    const expected: NotFoundError = new NotFoundError(`Artifact '${artifactId}' does not exist`);
    getById.mockResolvedValue(undefined);

    const result: Promise<Artifact> = artifactsService.getArtifactById(ctx);

    await expect(result).rejects.toEqual(expected);
  });
});

describe('When listing artifacts', function () {
  const list: Mock = vi.fn();
  const artifactsModel: ArtifactsModel = { list } as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let pagination: Pagination;
  let filters: ArtifactFilters;
  let data: Artifact[];
  let total: number;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    pagination = { page: 3, limit: 2, offset: 4, sort: 'asc', sortBy: 'modified' };
    filters = { type: 'plan', user_id: randomUUID() };
    ctx = { state: { pagination } } as Context;
    data = [{ id: randomUUID() } as Artifact];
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
  const isAttached: Mock = vi.fn();
  const model: object = { deleteById, isAttached };
  const artifactsModel: ArtifactsModel = model as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let artifactId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    artifactId = randomUUID();
    ctx = { params: { id: artifactId } } as unknown as Context;

    isAttached.mockResolvedValue(false);
  });

  it('should reject with ConflictError and delete nothing while a ticket has the artifact', async function () {
    const expected: ConflictError = new ConflictError(
      `Artifact '${artifactId}' is attached to a ticket`,
    );

    isAttached.mockResolvedValue(true);

    const result: Promise<void> = artifactsService.deleteArtifactById(ctx);

    await expect(result).rejects.toEqual(expected);
    expect(isAttached).toHaveBeenCalledWith(artifactId);
    expect(deleteById).not.toHaveBeenCalled();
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
