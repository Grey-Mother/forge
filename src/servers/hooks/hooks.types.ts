import { z } from 'zod';

// NOTE: narrows a pull_request event's body, which swagger's GitHubEvent validated loosely
export const pullRequestEventSchema = z
  .object({
    action: z.string(),
    pull_request: z
      .object({
        number: z.number(),
        merged: z.boolean(),
        merged_by: z.object({ login: z.string() }).loose().nullable(),
      })
      .loose(),
    repository: z.object({ full_name: z.string() }).loose(),
  })
  .loose();

export type PullRequestEvent = z.infer<typeof pullRequestEventSchema>;
