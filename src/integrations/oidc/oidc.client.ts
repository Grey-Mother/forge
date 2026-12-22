import { LoginChecks, LoginStart } from '../../servers/auth/auth.types';
import { isDisplayName, isHttps } from '../../helpers/utils';
import { claimsSchema, Claims, Tokens } from './oidc.types';
import { Identity } from '../../servers/users/users.types';
import { Common, Auth } from '../../helpers/constants';
import * as openid from 'openid-client';
import { env } from '../../helpers/env';

// NOTE: signs people in with any OpenID Connect provider: authorization code flow with PKCE
export class OidcClient {
  private configuration?: openid.Configuration;

  async start(): Promise<LoginStart> {
    const configuration: openid.Configuration = await this.discover();
    const checks: LoginChecks = {
      state: openid.randomState(),
      nonce: openid.randomNonce(),
      verifier: openid.randomPKCECodeVerifier(),
    };

    const { href: redirect_uri }: URL = this.callbackUrl();
    const challenge: string = await openid.calculatePKCECodeChallenge(checks.verifier);
    const url: URL = openid.buildAuthorizationUrl(configuration, {
      redirect_uri,
      scope: Auth.SCOPE,
      prompt: Auth.PROMPT,
      state: checks.state,
      nonce: checks.nonce,
      code_challenge: challenge,
      code_challenge_method: Auth.CODE_CHALLENGE_METHOD,
    });

    const start: LoginStart = { url: url.href, checks };

    return start;
  }

  // NOTE: throws when the provider's answer does not fit the checks or its email is not verified
  async finish(search: string, { state, nonce, verifier }: LoginChecks): Promise<Identity> {
    const configuration: openid.Configuration = await this.discover();
    const url: URL = this.callbackUrl(search);

    const tokens: Tokens = await openid.authorizationCodeGrant(configuration, url, {
      pkceCodeVerifier: verifier,
      expectedState: state,
      expectedNonce: nonce,
      idTokenExpected: true,
    });

    const claims: openid.IDToken | undefined = tokens.claims();
    const { sub, email, name }: Claims = claimsSchema.parse(claims);
    const identity: Identity = {
      subject: sub,
      email: email.toLowerCase(),
      // NOTE: some providers let people edit it, so it is held to the rule of a nickname
      ...(name && isDisplayName(name) && { name }),
    };

    return identity;
  }

  // NOTE: read at the first sign-in and kept, so forge starts while the provider is down
  private async discover(): Promise<openid.Configuration> {
    if (this.configuration) return this.configuration;

    const issuer: URL = new URL(env.OIDC_ISSUER_URL);
    // NOTE: env.ts lets only a local fake be plain http
    const isInsecure: boolean = !isHttps(issuer.protocol);

    this.configuration = await openid.discovery(
      issuer,
      env.OIDC_CLIENT_ID,
      env.OIDC_CLIENT_SECRET,
      undefined,
      {
        timeout: env.HTTP_TIMEOUT / Auth.MS_PER_SECOND,
        ...(isInsecure && { execute: [openid.allowInsecureRequests] }),
      },
    );

    return this.configuration;
  }

  private callbackUrl(search: string = Common.EMPTY_STRING): URL {
    const url: URL = new URL(`${Auth.CALLBACK_PATH}${search}`, env.PUBLIC_URL);

    return url;
  }
}
