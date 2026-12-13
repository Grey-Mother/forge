import { GitHub } from '../../helpers/constants';
import { z } from 'zod';

// NOTE: narrows a body swagger's GitHubEvent already validated to a merged pull request's event
export const mergedEventSchema = z
  .object({
    action: z.literal(GitHub.HOOK_ACTION),
    pull_request: z
      .object({
        number: z.number(),
        merged: z.literal(true),
        merged_by: z.object({ login: z.string() }).loose(),
      })
      .loose(),
    repository: z.object({ full_name: z.string() }).loose(),
  })
  .loose();

export type MergedEvent = z.infer<typeof mergedEventSchema>;
