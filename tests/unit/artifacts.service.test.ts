import { ArtifactFilters, ArtifactList } from '../../src/servers/artifacts/artifacts.types';
import { Artifact, CreatedArtifact } from '../../src/servers/artifacts/artifacts.types';
import { CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { ArtifactsService } from '../../src/servers/artifacts/artifacts.service';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { Pagination } from '../../src/middlewares/paginate';
import { NotFoundError } from '../../src/helpers/errors';
import { randomUUID } from 'crypto';
import { Context } from 'koa';
import { vi } from 'vitest';

describe('When creating an artifact', function () {
  const create = vi.fn();
  const getByUrl = vi.fn();
  const artifactsModel = { create, getByUrl } as unknown as ArtifactsModel;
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

    expect(await artifactsService.createArtifact(ctx, input)).toEqual(expected);

    expect(create).toHaveBeenCalledWith(input, userId);
    expect(getByUrl).not.toHaveBeenCalled();
  });

  it('should return the saved artifact of a url that is taken and say it was not created', async function () {
    const expected: CreatedArtifact = { artifact, created: false };
    create.mockResolvedValue(undefined);
    getByUrl.mockResolvedValue(artifact);

    expect(await artifactsService.createArtifact(ctx, input)).toEqual(expected);

    expect(getByUrl).toHaveBeenCalledWith(input.url);
  });

  it('should fail when the artifact of a taken url is gone before it is read', async function () {
    create.mockResolvedValue(undefined);
    getByUrl.mockResolvedValue(undefined);

    await expect(artifactsService.createArtifact(ctx, input)).rejects.toEqual(
      new Error(`Artifact with url '${input.url}' was deleted during create`),
    );
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    create.mockRejectedValue(err);

    await expect(artifactsService.createArtifact(ctx, input)).rejects.toBe(err);
  });
});

describe('When getting an artifact', function () {
  const getById = vi.fn();
  const artifactsModel = { getById } as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let artifactId: string;

  beforeEach(function () {
    vi.resetAllMocks();

    artifactId = randomUUID();
  });

  it('should return the artifact', async function () {
    const artifact = { id: artifactId } as Artifact;
    getById.mockResolvedValue(artifact);

    expect(await artifactsService.getArtifactById(artifactId)).toBe(artifact);

    expect(getById).toHaveBeenCalledWith(artifactId);
  });

  it('should reject with NotFoundError when the artifact does not exist', async function () {
    getById.mockResolvedValue(undefined);

    await expect(artifactsService.getArtifactById(artifactId)).rejects.toEqual(
      new NotFoundError(`Artifact '${artifactId}' does not exist`),
    );
  });
});

describe('When listing artifacts', function () {
  const list = vi.fn();
  const artifactsModel = { list } as unknown as ArtifactsModel;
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

    expect(await artifactsService.listArtifacts(ctx, filters)).toEqual(expected);

    expect(list).toHaveBeenCalledWith(filters, pagination);
  });

  it('should put metadata before data', async function () {
    expect(Object.keys(await artifactsService.listArtifacts(ctx, filters))).toEqual([
      'metadata',
      'data',
    ]);
  });
});

describe('When deleting an artifact', function () {
  const deleteById = vi.fn();
  const artifactsModel = { deleteById } as unknown as ArtifactsModel;
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  let artifactId: string;

  beforeEach(function () {
    vi.resetAllMocks();

    artifactId = randomUUID();
  });

  it('should delete the artifact', async function () {
    deleteById.mockResolvedValue({ id: artifactId });

    await expect(artifactsService.deleteArtifactById(artifactId)).resolves.toBeUndefined();

    expect(deleteById).toHaveBeenCalledWith(artifactId);
  });

  it('should reject with NotFoundError when no artifact was deleted', async function () {
    deleteById.mockResolvedValue(undefined);

    await expect(artifactsService.deleteArtifactById(artifactId)).rejects.toEqual(
      new NotFoundError(`Artifact '${artifactId}' does not exist`),
    );
  });
});
