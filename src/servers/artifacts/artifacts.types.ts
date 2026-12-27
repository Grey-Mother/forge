import { ArtifactRow } from '../../integrations/postgres/postgres.types';
import { ArtifactTicket } from '../tickets/tickets.types';
import { z } from 'zod';

export const ARTIFACT_TYPES = ['plan', 'design', 'data', 'link'] as const;

// NOTE: a link's content is its link
export const artifactSchema = z
  .object({
    id: z.string(),
    type: z.enum(ARTIFACT_TYPES),
    name: z.string(),
    content: z.string(),
    user_id: z.string(),
    created: z.string(),
    modified: z.string(),
  })
  .strict();

export type Artifact = z.infer<typeof artifactSchema>;

// NOTE: an artifact with the tickets that have it, as GET /v1/artifacts/:id returns it
export interface ArtifactWithTickets extends Artifact {
  tickets: ArtifactTicket[];
}

// NOTE: an artifact without its content, which can be large, as the list and a ticket show it
export const artifactSummarySchema = artifactSchema.omit({ content: true });

export type ArtifactSummary = z.infer<typeof artifactSummarySchema>;

// NOTE: an artifact with the tickets that have it, as GET /v1/artifacts lists it
export interface ListedArtifact extends ArtifactSummary {
  tickets: ArtifactTicket[];
}

// NOTE: mirrors CreateArtifact in swagger.yaml, which already validated the body; parsing only narrows the type
export const createArtifactSchema = artifactSchema.pick({ type: true, name: true, content: true });

export type CreateArtifactInput = z.infer<typeof createArtifactSchema>;

// NOTE: mirrors UpdateArtifact in swagger.yaml, which already validated the body; parsing only narrows the type
export const updateArtifactSchema = artifactSchema.pick({ name: true, content: true }).partial();

export type UpdateArtifactInput = z.infer<typeof updateArtifactSchema>;

// NOTE: only narrows the type; swagger validated the filters, paginate reads page, limit and sort
export const artifactFiltersSchema = z.object({
  type: z.enum(ARTIFACT_TYPES).optional(),
  user_id: z.string().optional(),
});

export type ArtifactFilters = z.infer<typeof artifactFiltersSchema>;

export interface ArtifactList {
  metadata: {
    limit: number;
    page: number;
    total: number;
  };
  data: ListedArtifact[];
}

export interface ArtifactPage {
  data: ListedArtifact[];
  total: number;
}

export type DeletedArtifact = Pick<Artifact, 'id'>;

export type ArtifactSummaryRow = Omit<ArtifactRow, 'content'>;

// NOTE: an artifact row, without its content, with the count of every row its query matched
export interface CountedArtifact {
  artifact: ArtifactSummaryRow;
  total: number;
}
