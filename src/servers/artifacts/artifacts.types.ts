import { z } from 'zod';

export const ARTIFACT_TYPES = ['plan', 'design', 'data', 'link'] as const;

// NOTE: a reference to a resource; Forge stores the url and never opens it
export const artifactSchema = z
  .object({
    id: z.string(),
    type: z.enum(ARTIFACT_TYPES),
    name: z.string(),
    url: z.string(),
    user_id: z.string(),
    created: z.string(),
    modified: z.string(),
  })
  .strict();

export type Artifact = z.infer<typeof artifactSchema>;

// NOTE: mirrors CreateArtifact in swagger.yaml, which already validated the body; parsing only narrows the type
export const createArtifactSchema = artifactSchema.pick({ type: true, name: true, url: true });

export type CreateArtifactInput = z.infer<typeof createArtifactSchema>;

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
  data: Artifact[];
}

export interface ArtifactPage {
  data: Artifact[];
  total: number;
}

export type DeletedArtifact = Pick<Artifact, 'id'>;

// NOTE: created is false when an artifact with the same url already existed
export interface CreatedArtifact {
  artifact: Artifact;
  created: boolean;
}
