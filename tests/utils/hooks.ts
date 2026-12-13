import { GitHub, Headers } from '../../src/helpers/constants';
import { createHmac, randomUUID } from 'crypto';
import { PullRequestRef } from './pipeline';
import { AxiosResponse } from 'axios';
import dotenv from 'dotenv';
import API from './api';
import DB from './db';

dotenv.config({ path: `.env`, quiet: true });

// NOTE: delivers GitHub webhook events to the running forge, signed with its webhook secret

// NOTE: every X-GitHub-Delivery sent, so afterAll deletes the rows forge saved for them
const deliveryIds: Set<string> = new Set();

export function sign(
  body: string,
  secret: string = process.env.GITHUB_WEBHOOK_SECRET ?? '',
): string {
  const hmac: string = createHmac('sha256', secret).update(body).digest('hex');
  const signature: string = `${GitHub.SIGNATURE_PREFIX}${hmac}`;

  return signature;
}

// NOTE: a pull_request event's body, by default for a pull request `login` merged
export function pullRequestEvent(
  { repo, number }: PullRequestRef,
  login: string | null,
  { action = 'closed', merged = true }: { action?: string; merged?: boolean } = {},
): string {
  const mergedBy: { login: string } | null = merged && login ? { login } : null;
  const body: string = JSON.stringify({
    action,
    number,
    pull_request: { number, merged, merged_by: mergedBy },
    repository: { full_name: repo },
    sender: { login: login ?? 'web-flow' },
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
): Promise<AxiosResponse<unknown>> {
  const sent: [string, string | undefined][] = Object.entries({
    [Headers.X_GITHUB_DELIVERY]: randomUUID(),
    [Headers.X_GITHUB_EVENT]: GitHub.HOOK_EVENT,
    [Headers.X_HUB_SIGNATURE_256]: sign(body),
    ...headers,
  });

  const kept: Record<string, string> = Object.fromEntries(
    sent.filter((header): header is [string, string] => header[1] !== undefined),
  );

  const deliveryId: string | undefined = kept[Headers.X_GITHUB_DELIVERY];

  if (deliveryId) deliveryIds.add(deliveryId);

  const response: AxiosResponse<unknown> = await API.sendGitHubHook(body, kept);

  return response;
}

// NOTE: through the database: no API deletes a delivery
export async function deleteDeliveries(): Promise<void> {
  await DB.deleteDeliveries([...deliveryIds]);

  deliveryIds.clear();
}
