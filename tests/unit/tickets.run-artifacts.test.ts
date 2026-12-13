import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { saveRunArtifacts } from '../../src/servers/tickets/tickets.run-artifacts';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { buildArtifact, buildArtifactInput } from '../utils/builders';
import { ConflictError } from '../../src/helpers/errors';
import { Artifacts } from '../../src/helpers/constants';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';

describe('When saving the artifacts of a run report', function () {
  const LIMIT: number = Artifacts.MAX_PER_TICKET;
  const create: Mock = vi.fn();
  const getByUrl: Mock = vi.fn();
  const artifacts: Mock = vi.fn();
  const hasArtifact: Mock = vi.fn();
  const attachArtifact: Mock = vi.fn();
  const countArtifacts: Mock = vi.fn();
  const artifactsModel: ArtifactsModel = { create, getByUrl } as unknown as ArtifactsModel;
  const model: TicketsModel = {
    artifacts,
    hasArtifact,
    attachArtifact,
    countArtifacts,
  } as unknown as TicketsModel;

  let item: CreateArtifactInput;
  let artifact: Artifact;
  let ticketId: string;

  beforeEach(function () {
    vi.resetAllMocks();

    ticketId = randomUUID();
    item = buildArtifactInput();
    artifact = buildArtifact(item);

    artifacts.mockReturnValue(artifactsModel);
    hasArtifact.mockResolvedValue(false);
    countArtifacts.mockResolvedValue(1);
  });

  it('should save a new artifact and attach it, both as the agent', async function () {
    create.mockResolvedValue(artifact);

    const saved: Artifact[] = await saveRunArtifacts(model, ticketId, [item]);

    expect(saved).toEqual([artifact]);
    expect(create).toHaveBeenCalledWith(item, Artifacts.AGENT_USER_ID);
    expect(getByUrl).not.toHaveBeenCalled();
    expect(attachArtifact).toHaveBeenCalledWith(ticketId, artifact.id, Artifacts.AGENT_USER_ID);
  });

  it('should attach the artifact that already has the url, as it is stored', async function () {
    create.mockResolvedValue(undefined);
    getByUrl.mockResolvedValue(artifact);

    const saved: Artifact[] = await saveRunArtifacts(model, ticketId, [item]);

    expect(saved).toEqual([artifact]);
    expect(getByUrl).toHaveBeenCalledWith(item.url);
    expect(attachArtifact).toHaveBeenCalledWith(ticketId, artifact.id, Artifacts.AGENT_USER_ID);
  });

  it('should return an artifact the ticket already has without a new link', async function () {
    create.mockResolvedValue(undefined);
    getByUrl.mockResolvedValue(artifact);
    hasArtifact.mockResolvedValue(true);

    const saved: Artifact[] = await saveRunArtifacts(model, ticketId, [item]);

    expect(saved).toEqual([artifact]);
    expect(hasArtifact).toHaveBeenCalledWith(ticketId, artifact.id);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should return one artifact per item, in the order of the report', async function () {
    const otherItem: CreateArtifactInput = buildArtifactInput();
    const other: Artifact = buildArtifact(otherItem);
    create.mockResolvedValueOnce(other).mockResolvedValueOnce(artifact);

    const saved: Artifact[] = await saveRunArtifacts(model, ticketId, [otherItem, item]);

    expect(saved).toEqual([other, artifact]);
    expect(attachArtifact.mock.calls).toEqual([
      [ticketId, other.id, Artifacts.AGENT_USER_ID],
      [ticketId, artifact.id, Artifacts.AGENT_USER_ID],
    ]);
  });

  it('should accept a ticket that ends at the limit', async function () {
    create.mockResolvedValue(artifact);
    countArtifacts.mockResolvedValue(LIMIT);

    const saved: Artifact[] = await saveRunArtifacts(model, ticketId, [item]);

    expect(saved).toEqual([artifact]);
    expect(countArtifacts).toHaveBeenCalledWith(ticketId);
  });

  it('should refuse a ticket that ends over the limit, with the count and the limit', async function () {
    const count: number = LIMIT + 1;
    const expected: ConflictError = new ConflictError(
      `Ticket '${ticketId}' would have ${count} artifacts; the limit is ${LIMIT}`,
    );

    create.mockResolvedValue(artifact);
    countArtifacts.mockResolvedValue(count);

    const saved: Promise<Artifact[]> = saveRunArtifacts(model, ticketId, [item]);

    await expect(saved).rejects.toEqual(expected);
  });

  it('should fail when the artifact of a taken url is gone before it is read', async function () {
    const expected: Error = new Error(
      `Artifact with url '${item.url}' was deleted during the report`,
    );

    create.mockResolvedValue(undefined);
    getByUrl.mockResolvedValue(undefined);

    const saved: Promise<Artifact[]> = saveRunArtifacts(model, ticketId, [item]);

    await expect(saved).rejects.toEqual(expected);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'no list', items: undefined },
    { name: 'an empty list', items: [] },
  ])('should read and write nothing for a report with $name', async function ({ items }) {
    const saved: Artifact[] = await saveRunArtifacts(model, ticketId, items);

    expect(saved).toEqual([]);
    expect(artifacts).not.toHaveBeenCalled();
    expect(countArtifacts).not.toHaveBeenCalled();
  });
});
