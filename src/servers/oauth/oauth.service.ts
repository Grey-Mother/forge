import { isUnreachable, toFailedUrl, isKnownHost } from '../../integrations/oauth/oauth.provider';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../helpers/errors';
import { ACCESS_ROLES, TOKEN_ACCESS, TokenAccess } from '../tokens/tokens.types';
import { OauthClient, AnswerInput, Interaction, NextStep } from './oauth.types';
import { toRefusal, toMcpUrl } from '../../integrations/oauth/oauth.provider';
import { ResourceMetadata, Details, Client, Grant } from './oauth.types';
import { isDisplayName, isEmpty, isSent } from '../../helpers/utils';
import { Common, Oauth, Auth, Mcp } from '../../helpers/constants';
import type { InteractionResults } from 'oidc-provider';
import { ConflictError } from '../../helpers/errors';
import { ROLES, Actor } from '../users/users.types';
import { AuthService } from '../auth/auth.service';
import { readCookie } from '../../helpers/cookies';
import Provider, { errors } from 'oidc-provider';
import { logger } from '../../helpers/logger';
import { OauthModel } from './oauth.model';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';
import { Context } from 'koa';

// NOTE: the sign-in of AI clients: the library speaks the protocol, and forge says who the person is and what they allow
export class OauthService {
  constructor(
    private readonly provider: Provider,
    private readonly oauthModel: OauthModel,
    private readonly authService: AuthService,
  ) {}

  getMetadata(): ResourceMetadata {
    const metadata: ResourceMetadata = {
      resource: toMcpUrl(),
      resource_name: Mcp.NAME,
      authorization_servers: [env.PUBLIC_URL],
      scopes_supported: TOKEN_ACCESS,
      bearer_methods_supported: Oauth.BEARER_METHODS,
    };

    return metadata;
  }

  // NOTE: a signed-out person waits in forge-ui, which comes back here with the same question once they signed in
  async authorize(ctx: Context): Promise<string | undefined> {
    const person: Actor | undefined = await this.getPerson(ctx);

    if (!person) {
      const url: string = `${env.PUBLIC_URL}${Oauth.CONSENT_PATH}${ctx.search}`;

      return url;
    }

    const asked: TokenAccess[] = this.oauthModel.toAccessList(ctx.query.scope);

    // NOTE: the library refuses a sign-in that asks for more than a person can allow, such as openid, or for nothing
    ctx.query = { ...ctx.query, scope: isEmpty(asked) ? 'read' : asked.join(' ') };

    await this.serve(ctx);

    return undefined;
  }

  // NOTE: or someone could have another person allow their sign-in, and finish it in their own browser
  async resume(ctx: Context): Promise<string | undefined> {
    const person: Actor | undefined = await this.getPerson(ctx);
    const cookie: string = this.provider.cookieName('resume');
    // NOTE: by the cookie, as the library does: it never compares it with the uid of the address
    const uid: string = ctx.cookies.get(cookie) ?? Common.EMPTY_STRING;
    const interaction: Details | undefined = await this.provider.Interaction.find(uid);
    const answeredBy: string | undefined = interaction?.result?.login?.accountId;

    if (!person || (answeredBy && answeredBy !== person.id)) {
      const url: string = toFailedUrl();

      logger.warn(
        { context: ctx.context, user_id: person?.id, answered_by: answeredBy },
        'Refused to finish a sign-in in the browser of someone who did not answer it',
      );

      return url;
    }

    await this.serve(ctx);

    return undefined;
  }

  async serve(ctx: Context): Promise<void> {
    ctx.respond = false;

    await this.provider.callback()(ctx.req, ctx.res);
  }

  async getInteraction(ctx: Context): Promise<Interaction> {
    const { params }: Details = await this.getDetails(ctx);
    const client: OauthClient = await this.getClient(ctx, params);
    const access: TokenAccess[] = this.getOffered(ctx, params);

    return { client, access };
  }

  async answer(ctx: Context, { decision, access }: AnswerInput): Promise<NextStep> {
    const { params }: Details = await this.getDetails(ctx);
    const decided: InteractionResults = this.isAllow(decision)
      ? await this.allow(ctx, params, access)
      : { error: Oauth.ACCESS_DENIED };

    // NOTE: also of a refusal, so resume lets nobody else finish it
    const login: InteractionResults['login'] = { accountId: ctx.state.user.id, remember: false };
    const result: InteractionResults = { ...decided, login };

    const url: string = await this.provider.interactionResult(ctx.req, ctx.res, result);

    return { url };
  }

  private isAllow(decision: AnswerInput['decision']): boolean {
    const isAllowed: boolean = decision === 'allow';

    return isAllowed;
  }

  private async getPerson(ctx: Context): Promise<Actor | undefined> {
    const session: string = readCookie(ctx, Auth.SESSION_COOKIE);

    if (!isSent(session)) return undefined;

    const person: Actor | undefined = await this.authService.getActor(session);

    return person;
  }

  private async allow(
    ctx: Context,
    params: Details['params'],
    access?: TokenAccess,
  ): Promise<InteractionResults> {
    const offered: TokenAccess[] = this.getOffered(ctx, params);

    if (!access || !offered.includes(access))
      throw new BadRequestError(`Choose one of the offered: ${offered.join(', ')}`);

    const { name }: OauthClient = await this.getClient(ctx, params);
    const accountId: string = ctx.state.user.id;
    const last: number = TOKEN_ACCESS.indexOf(access) + 1;
    const mcp: string = toMcpUrl();
    const allowed: string = TOKEN_ACCESS.slice(0, last).join(' ');
    const refused: string = TOKEN_ACCESS.slice(last).join(' ');
    const grant: Grant = new this.provider.Grant({ accountId, clientId: String(params.client_id) });
    const grantId: string = randomUUID();

    // NOTE: a UUID, as the ID of any token in forge's API
    grant.jti = grantId;
    grant.addResourceScope(mcp, allowed);
    // NOTE: what the person did not allow is answered too, or the library would ask again
    grant.rejectResourceScope(mcp, refused);

    await grant.save();
    await this.oauthModel.setName(grantId, name);

    logger.info({ context: ctx.context, token_id: grantId, access }, 'Connected an app');

    return { consent: { grantId } };
  }

  // NOTE: the library finds it by its own cookie, so nobody answers the sign-in of another browser
  private async getDetails(ctx: Context): Promise<Details> {
    // NOTE: or a leaked token could make itself a connection that outlives its revoke
    if (ctx.state.token) throw new ForbiddenError('Allow apps in the UI, not with a token');

    const details: Details | undefined = await this.findDetails(ctx);

    if (!details || details.uid !== ctx.params.uid)
      throw new NotFoundError('This sign-in is over: start again in your AI client');

    return details;
  }

  private async findDetails(ctx: Context): Promise<Details | undefined> {
    try {
      const details: Details = await this.provider.interactionDetails(ctx.req, ctx.res);

      return details;
    } catch (err: unknown) {
      if (err instanceof errors.SessionNotFound) return undefined;

      throw err;
    }
  }

  private async getClient(ctx: Context, params: Details['params']): Promise<OauthClient> {
    const { client_id, redirect_uri }: Details['params'] = params;
    const clientId: string = String(client_id);
    const { hostname: host }: URL = new URL(clientId);
    const redirect: string = String(redirect_uri);
    const redirect_host: string = this.toRedirectHost(redirect);
    const found: Client | undefined = await this.findClient(ctx, clientId);
    const name: string = found?.clientName ?? Common.EMPTY_STRING;
    const client: OauthClient = {
      name: this.isShowable(name) ? name : host,
      host,
      known: isKnownHost(host),
      redirect_host,
    };

    return client;
  }

  private isShowable(name: string): boolean {
    const isFit: boolean = name.length <= Oauth.MAX_NAME_LENGTH && isDisplayName(name);

    return isFit;
  }

  // NOTE: any app can own an address like myapp://claude.ai, so only its scheme says who gets the answer
  private toRedirectHost(redirect: string): string {
    const { protocol, hostname }: URL = new URL(redirect);
    const host: string = Oauth.WEB_PROTOCOLS.includes(protocol) ? hostname : protocol;

    return host;
  }

  private async findClient(ctx: Context, clientId: string): Promise<Client | undefined> {
    try {
      const client: Client | undefined = await this.provider.Client.find(clientId);

      return client;
    } catch (err: unknown) {
      if (!(err instanceof errors.InvalidClient) || !isUnreachable(err)) throw err;

      const details: object = { context: ctx.context, client_id: clientId, ...toRefusal(err) };

      logger.warn(details, 'Could not read the document of an app');

      throw new ConflictError('The website of this app does not answer: try again in a minute');
    }
  }

  // NOTE: up to what the client asked for and the person's role
  private getOffered(ctx: Context, { scope }: Details['params']): TokenAccess[] {
    const asked: TokenAccess[] = this.oauthModel.toAccessList(scope);
    const offered: TokenAccess[] = asked.filter((access) => this.isPermitted(ctx, access));

    return offered;
  }

  private isPermitted(ctx: Context, access: TokenAccess): boolean {
    const { role }: Actor = ctx.state.user;
    const isAllowed: boolean = ROLES.indexOf(role) >= ROLES.indexOf(ACCESS_ROLES[access]);

    return isAllowed;
  }
}
