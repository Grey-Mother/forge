import { TokensService } from '../../src/servers/tokens/tokens.service';
import { TokensModel } from '../../src/servers/tokens/tokens.model';
import { TokenOwner } from '../../src/servers/tokens/tokens.types';
import { OauthModel } from '../../src/servers/oauth/oauth.model';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';
import { Context } from 'koa';

vi.mock('../../src/helpers/env', () => ({ env: { AUTH_DISABLED: false, LOG_LEVEL: 'silent' } }));

describe('TokensService', function () {
  const model: Record<'getOwner' | 'create' | 'touch', Mock> = {
    getOwner: vi.fn(),
    create: vi.fn(),
    touch: vi.fn(),
  };

  const service: TokensService = new TokensService(
    model as unknown as TokensModel,
    {} as OauthModel,
  );

  const owner: TokenOwner = {
    id: randomUUID(),
    email: 'maya@example.com',
    name: 'Maya Levi',
    nickname: null,
    role: 'admin',
    access: 'write',
    token_id: randomUUID(),
    last_used: null,
  };

  afterEach(function () {
    vi.resetAllMocks();
  });

  it.each([
    { role: 'admin', access: 'approve', acts: 'approver' },
    { role: 'admin', access: 'write', acts: 'member' },
    { role: 'viewer', access: 'approve', acts: 'viewer' },
  ] as const)(
    'should act as a $acts for a $role with $access access',
    async function ({ role, access, acts }) {
      model.getOwner.mockResolvedValue({ ...owner, role, access });

      await expect(service.getActor('forge_x')).resolves.toEqual({
        actor: { id: owner.id, email: owner.email, name: owner.name, role: acts },
        tokenId: owner.token_id,
      });
    },
  );

  it('should still take a token when the time of its use cannot be saved', async function () {
    model.getOwner.mockResolvedValue(owner);
    model.touch.mockRejectedValue(new Error('read-only database'));

    await expect(service.getActor('forge_x')).resolves.toMatchObject({ tokenId: owner.token_id });
  });

  it('should not write again for a token used a moment ago', async function () {
    model.getOwner.mockResolvedValue({ ...owner, last_used: Date.now() });

    await service.getActor('forge_x');

    expect(model.touch).not.toHaveBeenCalled();
  });

  it('should not let a token make a token', async function () {
    const ctx = { state: { token: true, user: owner }, context: {} } as unknown as Context;
    const creating = service.create(ctx, { name: 'x', access: 'read', expires_in_days: 7 });

    await expect(creating).rejects.toThrow('Manage tokens in the UI, not with a token');

    expect(model.create).not.toHaveBeenCalled();
  });
});
