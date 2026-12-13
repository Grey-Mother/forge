import { Artifact, CreateArtifactInput } from '../artifacts/artifacts.types';
import { ArtifactsModel } from '../artifacts/artifacts.model';
import { ConflictError } from '../../helpers/errors';
import { Artifacts } from '../../helpers/constants';
import { TicketsModel } from './tickets.model';

// NOTE: only inside the transaction that records the report: going over the limit throws and rolls it all back
export async function saveRunArtifacts(
  model: TicketsModel,
  ticketId: string,
  items: CreateArtifactInput[] = [],
): Promise<Artifact[]> {
  const saved: Artifact[] = [];

  if (!items.length) return saved;

  const artifactsModel: ArtifactsModel = model.artifacts();

  // NOTE: sequential on purpose: the rows are written on the transaction's one connection
  for (const item of items) {
    const artifact: Artifact = await saveOne(model, artifactsModel, ticketId, item);

    saved.push(artifact);
  }

  await assertWithinLimit(model, ticketId);

  return saved;
}

async function saveOne(
  model: TicketsModel,
  artifactsModel: ArtifactsModel,
  ticketId: string,
  item: CreateArtifactInput,
): Promise<Artifact> {
  const artifact: Artifact = await createOrGet(artifactsModel, item);
  const attached: boolean = await model.hasArtifact(ticketId, artifact.id);

  if (!attached) await model.attachArtifact(ticketId, artifact.id, Artifacts.AGENT_USER_ID);

  return artifact;
}

// NOTE: insert first, so the unique constraint settles parallel saves of one url
async function createOrGet(
  artifactsModel: ArtifactsModel,
  item: CreateArtifactInput,
): Promise<Artifact> {
  const created: Artifact | undefined = await artifactsModel.create(item, Artifacts.AGENT_USER_ID);

  if (created) return created;

  const existing: Artifact | undefined = await artifactsModel.getByUrl(item.url);

  if (!existing) throw new Error(`Artifact with url '${item.url}' was deleted during the report`);

  return existing;
}

// NOTE: counted after the links are written, so an artifact the ticket had is counted one time
async function assertWithinLimit(model: TicketsModel, ticketId: string): Promise<void> {
  const count: number = await model.countArtifacts(ticketId);
  const isOver: boolean = isOverLimit(count);

  if (isOver) {
    throw new ConflictError(
      `Ticket '${ticketId}' would have ${count} artifacts; the limit is ${Artifacts.MAX_PER_TICKET}`,
    );
  }
}

function isOverLimit(count: number): boolean {
  return count > Artifacts.MAX_PER_TICKET;
}
