import { generateKeyPairSync, createHash, createSign, randomUUID, KeyObject } from 'crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { text } from 'stream/consumers';
import { AddressInfo } from 'net';

// NOTE: what the fake says about the person who signs in
export interface FakePerson {
  sub: string;
  email: string;
  email_verified?: boolean;
  name?: string;
}

interface Grant {
  person: FakePerson;
  nonce: string;
  challenge: string;
  clientId: string;
}

// NOTE: a fake OpenID Connect provider over HTTP: whoever opens /authorize signs in as `person`
export class OidcFake {
  readonly clientId: string = 'forge-test';
  person: FakePerson = { sub: 'maya-1', email: 'maya@example.com', email_verified: true };
  // NOTE: set to sign with another nonce, as an answer replayed from another sign-in has
  nonce?: string;

  private readonly grants: Map<string, Grant> = new Map();
  private readonly keys: { privateKey: KeyObject; publicKey: KeyObject } = generateKeyPairSync(
    'rsa',
    { modulusLength: 2048 },
  );
  private server?: Server;
  private url: string = '';

  async start(port: number = 0): Promise<string> {
    const server: Server = createServer((req, res) => void this.handle(req, res));

    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, resolve));

    const { port: taken } = server.address() as AddressInfo;

    this.url = `http://localhost:${taken}`;

    return this.url;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url: URL = new URL(req.url ?? '/', this.url);

    if (url.pathname === '/authorize') return this.authorize(url, res);

    if (url.pathname === '/token') return this.token(new URLSearchParams(await text(req)), res);

    if (url.pathname === '/jwks') return this.answer(res, { keys: [this.jwk()] });

    this.answer(res, {
      issuer: this.url,
      authorization_endpoint: `${this.url}/authorize`,
      token_endpoint: `${this.url}/token`,
      jwks_uri: `${this.url}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
    });
  }

  private authorize({ searchParams: query }: URL, res: ServerResponse): void {
    const code: string = randomUUID();
    const back: URL = new URL(query.get('redirect_uri') ?? '');

    this.grants.set(code, {
      person: this.person,
      nonce: this.nonce ?? query.get('nonce') ?? '',
      challenge: query.get('code_challenge') ?? '',
      clientId: query.get('client_id') ?? '',
    });

    back.searchParams.set('code', code);
    back.searchParams.set('state', query.get('state') ?? '');
    res.writeHead(302, { location: back.href }).end();
  }

  // NOTE: a code works once, and only with the verifier of its challenge, as a real provider checks
  private token(form: URLSearchParams, res: ServerResponse): void {
    const code: string = form.get('code') ?? '';
    const grant: Grant | undefined = this.grants.get(code);
    const challenge: string = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url');

    this.grants.delete(code);

    if (!grant || grant.challenge !== challenge)
      return this.answer(res, { error: 'invalid_grant' }, 400);

    this.answer(res, {
      access_token: randomUUID(),
      token_type: 'Bearer',
      id_token: this.idToken(grant),
    });
  }

  private idToken({ person, nonce, clientId }: Grant): string {
    const now: number = Math.floor(Date.now() / 1000);
    const claims: object = {
      iss: this.url,
      aud: clientId,
      iat: now,
      exp: now + 300,
      nonce,
      ...person,
    };

    const signed: string = [{ alg: 'RS256', kid: 'fake' }, claims]
      .map((part: object) => Buffer.from(JSON.stringify(part)).toString('base64url'))
      .join('.');

    const signature: string = createSign('RSA-SHA256')
      .update(signed)
      .sign(this.keys.privateKey, 'base64url');

    return `${signed}.${signature}`;
  }

  private jwk(): object {
    const jwk: object = this.keys.publicKey.export({ format: 'jwk' });

    return { ...jwk, kid: 'fake', alg: 'RS256', use: 'sig' };
  }

  private answer(res: ServerResponse, body: object, status: number = 200): void {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }
}
