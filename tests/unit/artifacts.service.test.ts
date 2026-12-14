import { ArtifactFilters, ArtifactList } from '../../src/servers/artifacts/artifacts.types';
import { CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { ArtifactsService } from '../../src/servers/artifacts/artifacts.service';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { ConflictError, NotFoundError } from '../../src/helpers/errors';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import { Pagination } from '../../src/middlewares/paginate';
import { Database } from '../../src/helpers/constants';
import { DrizzleQueryError } from 'drizzle-orm';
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
    input = { type: 'plan', name: 'Plan', url: `https://docs.example.com/${randomUUID()}` };
    artifact = { id: randomUUID(), ...input } as Artifact;
    ctx = { get: () => userId } as unknown as Context;
  });

  it('should save a new url for the user in X-User-Id', async function () {
    create.mockResolvedValue(artifact);

    const result: Artifact = await artifactsService.createArtifact(ctx, input);

    expect(result).toEqual(artifact);
    expect(create).toHaveBeenCalledWith(input, userId);
  });

  it('should answer 409 when Postgres refuses a taken url', async function () {
    const expected: ConflictError = new ConflictError('An artifact with this url already exists');
    const refused: DatabaseError = Object.assign(new DatabaseError('unique', 0, 'error'), {
      code: Database.UNIQUE_VIOLATION,
    });

    create.mockRejectedValue(refused);

    const result: Promise<Artifact> = artifactsService.createArtifact(ctx, input);

    await expect(result).rejects.toEqual(expected);
  });

  it('should answer 409 when the taken url arrives wrapped in a DrizzleQueryError', async function () {
    const expected: ConflictError = new ConflictError('An artifact with this url already exists');
    const cause: DatabaseError = Object.assign(new DatabaseError('unique', 0, 'error'), {
      code: Database.UNIQUE_VIOLATION,
    });

    const refused: DrizzleQueryError = new DrizzleQueryError('insert', [], cause);

    create.mockRejectedValue(refused);

    const result: Promise<Artifact> = artifactsService.createArtifact(ctx, input);

    await expect(result).rejects.toEqual(expected);
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    create.mockRejectedValue(err);

    const result: Promise<Artifact> = artifactsService.createArtifact(ctx, input);

    await expect(result).rejects.toBe(err);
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
