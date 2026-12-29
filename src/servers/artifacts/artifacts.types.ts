import { ArtifactRow } from '../../integrations/postgres/postgres.types';
import { ArtifactTicket } from '../tickets/tickets.types';
import { Artifacts } from '../../helpers/constants';
import { z } from 'zod';

export const TEXT_ARTIFACT_TYPES = ['plan', 'design', 'data', 'link'] as const;
export const ARTIFACT_TYPES = [...TEXT_ARTIFACT_TYPES, 'image'] as const;
export const IMAGE_STAGES = ['before', 'after'] as const;
export const IMAGE_SIZES = ['desktop', 'tablet', 'mobile'] as const;

// NOTE: what an image shows; two images of the same screen and size are a pair
export const artifactImageSchema = z
  .object({
    stage: z.enum(IMAGE_STAGES),
    screen: z.string(),
    size: z.enum(IMAGE_SIZES),
  })
  .strict();

export type ArtifactImage = z.infer<typeof artifactImageSchema>;

// NOTE: a link's content is its link, and an image's a base64 data URL; only an image has image
export const artifactSchema = z
  .object({
    id: z.string(),
    type: z.enum(ARTIFACT_TYPES),
    name: z.string(),
    content: z.string(),
    image: artifactImageSchema.optional(),
    user_id: z.string(),
    created: z.string(),
    modified: z.string(),
  })
  .strict();

export type Artifact = z.infer<typeof artifactSchema>;

export type ArtifactType = Artifact['type'];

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
export const createArtifactSchema = artifactSchema.pick({
  type: true,
  name: true,
  content: true,
  image: true,
});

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

export type ImageMimeType = keyof typeof Artifacts.IMAGE_FORMATS;

// NOTE: an image's data URL in its two parts, data still in base64
export interface ImageContent {
  mimeType: ImageMimeType;
  data: string;
}
