import { KoaContextWithOIDC, AdapterFactory, ResourceServer } from 'oidc-provider';
import Provider, { Configuration, Adapter, errors, JWK } from 'oidc-provider';
import { RefreshToken, Grant } from '../../servers/oauth/oauth.types';
import { generateKeyPairSync, createHmac, KeyObject } from 'crypto';
import { Headers, Oauth, Auth, Mcp } from '../../helpers/constants';
import { TOKEN_ACCESS } from '../../servers/tokens/tokens.types';
import { OauthModel } from '../../servers/oauth/oauth.model';
import { UsersModel } from '../../servers/users/users.model';
import { User } from '../../servers/users/users.types';
import { toLoggable } from '../../helpers/errors';
import HttpStatusCodes from 'http-status-codes';
import { toName } from '../../helpers/cookies';
import { isObject } from '../../helpers/utils';
import { logger } from '../../helpers/logger';
import { env } from '../../helpers/env';
import { EventEmitter } from 'events';

// NOTE: forge as the sign-in server of its own /mcp; what a client sees of it is the MCP authorization standard
export function createOauthProvider(oauthModel: OauthModel, usersModel: UsersModel): Provider {
  const failedUrl: string = toFailedUrl();
  const provider: Provider = new Provider(env.PUBLIC_URL, {
    ...toProtocol(),
    adapter: toAdapter(oauthModel),
    features: toFeatures(oauthModel),
    fetch: guardedFetch,
    findAccount: async (_ctx, id) => {
      const user: User | undefined = await usersModel.getById(id);

      if (!isActive(user)) return undefined;

      return { accountId: id, claims: () => ({ sub: id }) };
    },
  });

  // NOTE: it builds its addresses from these headers; behind a proxy they would be forge's internal one
  provider.proxy = true;
  provider.use(async ({ req }, next) => {
    const { host, protocol }: URL = new URL(env.PUBLIC_URL);

    req.headers[Headers.X_FORWARDED_HOST] = host;
    req.headers[Headers.X_FORWARDED_PROTO] = protocol.slice(0, -1);

    await next();
  });

  provider.use(async (ctx, next) => {
    await next();

    if (isUnreachable(ctx.body)) {
      ctx.status = HttpStatusCodes.SERVICE_UNAVAILABLE;
      ctx.body = { ...Object(ctx.body), error: Oauth.TEMPORARILY_UNAVAILABLE };
    }

    if (isSentAway(ctx)) ctx.redirect(failedUrl);
  });

  logProblems(provider);

  return provider;
}

function isActive(user?: User): boolean {
  const isAllowed: boolean = user?.status === 'active';

  return isAllowed;
}

// NOTE: the library calls this invalid_client, at which a client forgets its connection and asks the person again
export function isUnreachable(refusal: unknown): boolean {
  if (!isObject(refusal) || !('error_description' in refusal)) return false;

  const isDown: boolean = refusal.error_description === Oauth.UNREACHABLE;

  return isDown;
}

// NOTE: or any site could borrow forge's address for a link to itself, as anyone may publish an app
function isSentAway({ oidc, response }: Partial<KoaContextWithOIDC>): boolean {
  if (!response || !isAuthorization(oidc)) return false;

  // NOTE: without a client the library already stopped at forge's own page
  if (!oidc?.client) return false;

  const { hostname }: URL = new URL(oidc.client.clientId);
  const isKnown: boolean = isKnownHost(hostname);
  // NOTE: koa gives undefined when there is none, whatever its type says
  const location: string | undefined = response.get(Headers.LOCATION);
  const isAsking: boolean = Boolean(location?.startsWith(`${Oauth.CONSENT_PATH}/`));
  const isAway: boolean = !isKnown && !isAsking;

  return isAway;
}

function isAuthorization(oidc?: KoaContextWithOIDC['oidc']): boolean {
  const isFirstPage: boolean = oidc?.route === Oauth.AUTHORIZE_ROUTE;

  return isFirstPage;
}

export function isKnownHost(host: string): boolean {
  const isKnown: boolean = Oauth.KNOWN_HOSTS.includes(host);

  return isKnown;
}

export function toFailedUrl(): string {
  const url: string = `${env.PUBLIC_URL}${Oauth.FAILED_PATH}`;

  return url;
}

function toProtocol(): Configuration {
  const failedUrl: string = toFailedUrl();
  const protocol: Configuration = {
    scopes: [],
    jwks: { keys: [createSigningKey()] },
    pkce: { required: () => true },
    responseTypes: [...Oauth.RESPONSE_TYPES],
    rotateRefreshToken: true,
    // NOTE: the default keeps the connection when a client gives up only its access token
    revokeGrantPolicy: () => true,
    issueRefreshToken: async () => true,
    // NOTE: the default ends every token with the library's own short session
    expiresWithSession: async () => false,
    loadExistingGrant: findAnsweredGrant,
    interactions: { url: (_ctx, { uid }) => `${Oauth.CONSENT_PATH}/${uid}` },
    // NOTE: only in a browser; why goes to the log
    renderError: (ctx) => ctx.redirect(failedUrl),
    // NOTE: endless by default, and anyone can have forge read the keys of an app that signs with its own
    fetchResponseBodyLimits: { jwks_uri: Oauth.MAX_KEYS_BYTES },
    // NOTE: or an app's document could have forge call any address, for anyone; only pairwise subjects need it
    sectorIdentifierUriValidate: () => false,
    cookies: toCookies(),
    routes: {
      authorization: Oauth.AUTHORIZE_PATH,
      token: Oauth.TOKEN_PATH,
      revocation: Oauth.REVOKE_PATH,
      jwks: Oauth.JWKS_PATH,
    },
    ttl: Oauth.TTL,
  };

  return protocol;
}

function toCookies(): Configuration['cookies'] {
  const key: string = createCookieKey();
  const interaction: string = toName(Oauth.INTERACTION_COOKIE);
  const cookies: Configuration['cookies'] = {
    keys: [key],
    // NOTE: for the whole site, as the page and the API that answers it have different paths
    short: { path: '/' },
    // NOTE: not the resume cookie: the library narrows its path, and browsers then refuse the __Host- prefix
    names: { interaction },
  };

  return cookies;
}

// NOTE: only the connection of this very answer, so a person is asked every time
async function findAnsweredGrant({ oidc }: KoaContextWithOIDC): Promise<Grant | undefined> {
  const id: string | undefined = oidc.result?.consent?.grantId;

  if (!id) return undefined;

  const grant: Grant | undefined = await oidc.provider.Grant.find(id);

  return grant;
}

function toFeatures(oauthModel: OauthModel): Configuration['features'] {
  const features: Configuration['features'] = {
    devInteractions: { enabled: false },
    userinfo: { enabled: false },
    rpInitiatedLogout: { enabled: false },
    revocation: { enabled: true },
    // NOTE: on by default, and forge neither serves the first nor checks the second
    pushedAuthorizationRequests: { enabled: false },
    dPoP: { enabled: false },
    clientIdMetadataDocument: {
      enabled: true,
      ack: Oauth.CLIENT_DOCUMENT_DRAFT,
      allowFetch: async (ctx, clientId) => {
        if (isSignedIn(ctx)) return true;

        const isKnown: boolean = await oauthModel.isConnected(clientId);

        return isKnown;
      },
    },
    resourceIndicators: {
      defaultResource: () => toMcpUrl(),
      getResourceServerInfo: (_ctx, resource) => toResourceServer(resource),
    },
  };

  return features;
}

function toResourceServer(resource: string): ResourceServer {
  if (resource !== toMcpUrl()) throw new errors.InvalidTarget();

  const server: ResourceServer = {
    scope: TOKEN_ACCESS.join(' '),
  };

  return server;
}

export function toMcpUrl(): string {
  const url: string = `${env.PUBLIC_URL}${Mcp.PATH}`;

  return url;
}

// NOTE: OauthService lets only a signed-in person reach the first page, and there is no request when it asks itself
function isSignedIn(ctx?: KoaContextWithOIDC): boolean {
  const isPerson: boolean = !ctx || ctx.path.startsWith(Oauth.AUTHORIZE_PATH);

  return isPerson;
}

function toAdapter(oauthModel: OauthModel): AdapterFactory {
  const factory: AdapterFactory = (kind: string): Adapter => ({
    upsert: async (id, payload, ttl = 0) =>
      isUnused(kind) ? undefined : oauthModel.save(kind, id, payload, ttl),
    find: async (id) => (isUnused(kind) ? undefined : oauthModel.find(kind, id)),
    consume: (id) => oauthModel.consume(kind, id),
    destroy: async (id) => (isUnused(kind) ? undefined : oauthModel.delete(kind, id)),
    revokeByGrantId: (id) => oauthModel.deleteOfConnection(kind, id),
    // NOTE: asked only for the library's own sessions and for devices, which forge does not use
    findByUid: async () => undefined,
    findByUserCode: async () => undefined,
  });

  return factory;
}

// NOTE: only forge's session says who a person is now, and an app is known by its document, never by a record
function isUnused(kind: string): boolean {
  const isNeverStored: boolean = Oauth.UNUSED_KINDS.includes(kind);

  return isNeverStored;
}

// NOTE: the library's dispatcher refuses addresses inside our network; without one it only warns and calls them
const guardedFetch: NonNullable<Configuration['fetch']> = async (url, options) => {
  if (!options || !('dispatcher' in options))
    throw new Error('No guard against addresses inside our network');

  const response: Response = await fetch(url, options);

  return response;
};

// NOTE: derived, so every pod reads the cookies of the others and there is no other secret to keep
function createCookieKey(): string {
  const key: string = createHmac(Auth.HASH_ALGORITHM, env.OIDC_CLIENT_SECRET)
    .update(Oauth.COOKIE_KEY)
    .digest(Auth.TOKEN_ENCODING);

  return key;
}

// NOTE: the library insists on one, though forge's tokens are never signed
function createSigningKey(): JWK {
  const { privateKey }: { privateKey: KeyObject } = generateKeyPairSync('rsa', {
    modulusLength: Oauth.RSA_BITS,
  });

  const key: JWK = privateKey.export({ format: 'jwk' });

  return key;
}

function logProblems(provider: Provider): void {
  provider.on('authorization.error', logRefusal);
  provider.on('grant.error', logRefusal);
  provider.on('revocation.error', logRefusal);
  provider.on('server_error', logFailure);
  provider.on('grant.revoked', (ctx, connectionId) => {
    const details: object = { ...toTrace(ctx), token_id: connectionId };

    logger.info(details, 'Ended the connection of an app');
  });

  // NOTE: what the library fails at outside its routes; without a listener Koa prints it, with the query's values
  const emitter: EventEmitter = provider;

  emitter.on('error', (err: unknown, ctx: KoaContextWithOIDC) => logFailure(ctx, err));
}

function logFailure(ctx: KoaContextWithOIDC, err: unknown): void {
  const details: object = { ...toTrace(ctx), err: toLoggable(err) };

  logger.error(details, 'The sign-in of a client failed');
}

function logRefusal(ctx: KoaContextWithOIDC, err: errors.OIDCProviderError): void {
  const details: object = { ...toTrace(ctx), ...toRefusal(err) };

  logger.warn(details, 'Refused the sign-in of a client');
}

// NOTE: whose sign-in it was, as the request's log has no body: a renewal token used twice may be a stolen one
function toTrace({ oidc, response }: KoaContextWithOIDC): object {
  const requestId: string = response.get(Headers.X_REQUEST_ID);
  const connection: object = toConnection(oidc);
  const trace: object = {
    context: { [Headers.X_REQUEST_ID]: requestId },
    client_id: oidc?.params?.client_id,
    ...connection,
  };

  return trace;
}

function toConnection(oidc?: KoaContextWithOIDC['oidc']): object {
  const renewal: RefreshToken | undefined = oidc?.entities.RefreshToken;
  const grant: Grant | undefined = oidc?.entities.Grant;
  const connection: object = renewal
    ? { token_id: renewal.grantId, user_id: renewal.accountId }
    : { token_id: grant?.jti, user_id: grant?.accountId };

  return connection;
}

// NOTE: fetch hides why it failed, such as DNS or a refused address, one cause deeper than the library reads
export function toRefusal(err: errors.OIDCProviderError): object {
  const { error, error_description, error_detail, cause }: errors.OIDCProviderError = err;
  const inner: unknown = cause instanceof Error ? cause.cause : undefined;
  const reason: NodeJS.ErrnoException | undefined = inner instanceof Error ? inner : undefined;
  const refusal: object = {
    error,
    error_description,
    error_detail,
    reason: reason?.message,
    // NOTE: the message is empty when every address of a host refused
    reason_code: reason?.code,
  };

  return refusal;
}
