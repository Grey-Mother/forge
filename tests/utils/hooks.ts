import { createHmac, randomUUID } from 'crypto';
import { PullRequestRef } from './pipeline';
import { AxiosResponse } from 'axios';
import dotenv from 'dotenv';
import API from './api';

dotenv.config({ path: `.env`, quiet: true });

// NOTE: delivers GitHub webhook events to the running forge, signed with its webhook secret

export function sign(
  body: string,
  secret: string = process.env.GITHUB_WEBHOOK_SECRET ?? '',
): string {
  const hmac: string = createHmac('sha256', secret).update(body).digest('hex');
  const signature: string = `sha256=${hmac}`;

  return signature;
}

// NOTE: a pull_request event's body, by default for a pull request that was merged
export function pullRequestEvent(
  { repo, number }: PullRequestRef,
  login: string,
  { action = 'closed', merged = true }: { action?: string; merged?: boolean } = {},
): string {
  const body: string = JSON.stringify({
    action,
    number,
    pull_request: { number, merged, merged_by: merged ? { login } : null },
    repository: { full_name: repo },
    sender: { login },
  });

  return body;
}

/**
 * Sends a delivery as GitHub does: signed, with a new X-GitHub-Delivery and no X-Request-Id.
 * `headers` adds to or overrides those; an undefined one is left out.
 */
export async function deliver(
  body: string,
  headers: Record<string, string | undefined> = {},
): Promise<AxiosResponse<any>> {
  const sent: [string, string | undefined][] = Object.entries({
    'X-GitHub-Delivery': randomUUID(),
    'X-GitHub-Event': 'pull_request',
    'X-Hub-Signature-256': sign(body),
    ...headers,
  });
  const kept: Record<string, string | undefined> = Object.fromEntries(
    sent.filter(([, value]) => value !== undefined),
  );
  const response: AxiosResponse<any> = await API.sendGitHubHook(body, kept);

  return response;
}
