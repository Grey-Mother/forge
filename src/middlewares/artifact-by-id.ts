import { ArtifactWithTickets, Artifact } from '../servers/artifacts/artifacts.types';
import { ArtifactsModel } from '../servers/artifacts/artifacts.model';
import { ArtifactTicket } from '../servers/tickets/tickets.types';
import { NotFoundError } from '../helpers/errors';
import { Middleware, Context, Next } from 'koa';

declare module 'koa' {
  interface DefaultState {
    artifact: ArtifactWithTickets;
  }
}

export default function artifactById(artifactsModel: ArtifactsModel): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    const artifactId: string = ctx.params.id;
    const artifact: Artifact | undefined = await artifactsModel.getById(artifactId);

    if (!artifact) throw new NotFoundError(`Artifact '${artifactId}' does not exist`);

    const tickets: ArtifactTicket[] = await artifactsModel.listTickets(artifactId);

    // NOTE: on the request context, so every log of the request has the artifact
    ctx.context.artifact_id = artifactId;
    ctx.state.artifact = { ...artifact, tickets };

    await next();
  };
}
