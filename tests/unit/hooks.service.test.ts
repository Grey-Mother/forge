import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { HooksService } from '../../src/servers/hooks/hooks.service';
import { GitHub, Headers } from '../../src/helpers/constants';
import { logger } from '../../src/helpers/logger';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';
import { Context } from 'koa';

vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('HooksService', function () {
  const orchestrator: { mergedOnGitHub: Mock } = { mergedOnGitHub: vi.fn() };
  const service: HooksService = new HooksService(orchestrator as unknown as TicketsService);

  let context: Record<string, string>;

  // NOTE: a delivery of this event, with a body swagger already validated
  function deliveryOf(event: string, body: unknown): Context {
    const headers: Record<string, string> = {
      [Headers.X_GITHUB_EVENT]: event,
      [Headers.X_GITHUB_DELIVERY]: randomUUID(),
    };

    const ctx: Context = {
      context,
      request: { body },
      // NOTE: as the signature middleware sets it: the organizations of the App that signed the delivery
      state: { signedFor: ['grey-mother'] },
      get: (name: string): string => headers[name] ?? '',
    } as unknown as Context;

    return ctx;
  }

  function mergedPullRequest(repository: string): Record<string, unknown> {
    const body: Record<string, unknown> = {
      action: 'closed',
      pull_request: { number: 7, merged: true, merged_by: { login: 'maya' } },
      repository: { full_name: repository },
    };

    return body;
  }

  beforeEach(function () {
    vi.clearAllMocks();

    context = { request_id: randomUUID() };
  });

  it('should warn, and merge nothing, for a pull_request event it cannot read', async function () {
    const body: Record<string, unknown> = {
      action: 'closed',
      pull_request: { number: 7 },
      repository: { full_name: 'Grey-Mother/forge' },
    };

    await service.receiveGitHub(deliveryOf(GitHub.HOOK_EVENT, body));

    expect(orchestrator.mergedOnGitHub).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      {
        context,
        issues: [expect.objectContaining({ path: ['pull_request', 'merged'] })],
      },
      'Ignored an unreadable pull_request event',
    );
  });

  it("should record a merged pull request of an organization of the delivery's App, in any letters", async function () {
    const ctx: Context = deliveryOf(GitHub.HOOK_EVENT, mergedPullRequest('Grey-Mother/forge'));

    await service.receiveGitHub(ctx);

    expect(orchestrator.mergedOnGitHub).toHaveBeenCalledExactlyOnceWith(context, {
      delivery_id: ctx.get(Headers.X_GITHUB_DELIVERY),
      repository: 'Grey-Mother/forge',
      number: 7,
      merged_by: 'maya',
    });
  });

  it("should warn, and merge nothing, for a pull request of an organization the delivery's App is not for", async function () {
    await service.receiveGitHub(deliveryOf(GitHub.HOOK_EVENT, mergedPullRequest('acme/forge')));

    expect(orchestrator.mergedOnGitHub).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      { context, repo: 'acme/forge', number: 7 },
      "Ignored a merged pull request of an organization the delivery's App is not for",
    );
  });

  it('should log at info, not warn, another event', async function () {
    await service.receiveGitHub(deliveryOf('ping', { zen: 'Design for failure.' }));

    expect(orchestrator.mergedOnGitHub).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      { context, event: 'ping' },
      'Ignored a GitHub event',
    );
  });
});
