import { LoginChecks, LoginStart } from '../../servers/auth/auth.types';
import { Identity } from '../../servers/users/users.types';
import { Common, Auth } from '../../helpers/constants';
import * as openid from 'openid-client';
import { env } from '../../helpers/env';
import { z } from 'zod';

// NOTE: only an email the provider vouches for: forge matches invites on it
const claimsSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  email_verified: z.literal(true),
  name: z.string().optional(),
});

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

    const url: URL = openid.buildAuthorizationUrl(configuration, {
      redirect_uri: this.callbackUrl().href,
      scope: Auth.SCOPE,
      prompt: Auth.PROMPT,
      state: checks.state,
      nonce: checks.nonce,
      code_challenge: await openid.calculatePKCECodeChallenge(checks.verifier),
      code_challenge_method: Auth.CODE_CHALLENGE_METHOD,
    });

    const start: LoginStart = { url: url.href, checks };

    return start;
  }

  // NOTE: throws when the provider's answer does not fit the checks or its email is not verified
  async finish(search: string, { state, nonce, verifier }: LoginChecks): Promise<Identity> {
    const configuration: openid.Configuration = await this.discover();
    const url: URL = this.callbackUrl();

    url.search = search;

    const tokens = await openid.authorizationCodeGrant(configuration, url, {
      pkceCodeVerifier: verifier,
      expectedState: state,
      expectedNonce: nonce,
      idTokenExpected: true,
    });

    const { sub, email, name } = claimsSchema.parse(tokens.claims());
    const identity: Identity = {
      subject: sub,
      email: email.toLowerCase(),
      ...(name && { name }),
    };

    return identity;
  }

  // NOTE: read at the first sign-in and kept, so forge starts while the provider is down
  private async discover(): Promise<openid.Configuration> {
    if (this.configuration) return this.configuration;

    const issuer: URL = new URL(env.OIDC_ISSUER_URL);
    // NOTE: env.ts lets only a local fake be plain http
    const isInsecure: boolean = issuer.protocol !== Common.HTTPS_PROTOCOL;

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

  private callbackUrl(): URL {
    const url: URL = new URL(Auth.CALLBACK_PATH, env.PUBLIC_URL);

    return url;
  }
}
