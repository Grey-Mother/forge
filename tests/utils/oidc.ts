import { generateKeyPairSync, createHash, createSign, randomUUID, KeyObject } from 'crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import HttpStatusCodes from 'http-status-codes';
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

const MS_PER_SECOND: number = 1_000;
const TOKEN_TTL_S: number = 300;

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

  async start(): Promise<string> {
    const server: Server = createServer((req, res) => void this.handle(req, res));

    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, resolve));

    const { port } = server.address() as AddressInfo;

    this.url = `http://localhost:${port}`;

    return this.url;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url: URL = new URL(req.url ?? '/', this.url);

    if (this.isPath(url, '/authorize')) {
      this.authorize(url, res);

      return;
    }

    if (this.isPath(url, '/token')) {
      const body: string = await text(req);
      const form: URLSearchParams = new URLSearchParams(body);

      this.token(form, res);

      return;
    }

    if (this.isPath(url, '/jwks')) {
      const jwk: object = this.jwk();

      this.answer(res, { keys: [jwk] });

      return;
    }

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

  private isPath({ pathname }: URL, path: string): boolean {
    const isSame: boolean = pathname === path;

    return isSame;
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
    res.writeHead(HttpStatusCodes.MOVED_TEMPORARILY, { location: back.href }).end();
  }

  // NOTE: a code works once, and only with the verifier of its challenge, as a real provider checks
  private token(form: URLSearchParams, res: ServerResponse): void {
    const code: string = form.get('code') ?? '';
    const grant: Grant | undefined = this.grants.get(code);
    const challenge: string = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url');

    this.grants.delete(code);

    if (!grant || grant.challenge !== challenge) {
      this.answer(res, { error: 'invalid_grant' }, HttpStatusCodes.BAD_REQUEST);

      return;
    }

    const id_token: string = this.idToken(grant);

    this.answer(res, { access_token: randomUUID(), token_type: 'Bearer', id_token });
  }

  private idToken({ person, nonce, clientId }: Grant): string {
    const now: number = Math.floor(Date.now() / MS_PER_SECOND);
    const claims: object = {
      iss: this.url,
      aud: clientId,
      iat: now,
      exp: now + TOKEN_TTL_S,
      nonce,
      ...person,
    };

    const signed: string = [{ alg: 'RS256', kid: 'fake' }, claims]
      .map((part: object) => Buffer.from(JSON.stringify(part)).toString('base64url'))
      .join('.');

    const signature: string = createSign('RSA-SHA256')
      .update(signed)
      .sign(this.keys.privateKey, 'base64url');

    const token: string = `${signed}.${signature}`;

    return token;
  }

  private jwk(): object {
    const key: object = this.keys.publicKey.export({ format: 'jwk' });
    const jwk: object = { ...key, kid: 'fake', alg: 'RS256', use: 'sig' };

    return jwk;
  }

  private answer(res: ServerResponse, body: object, status: number = HttpStatusCodes.OK): void {
    const json: string = JSON.stringify(body);

    res.writeHead(status, { 'content-type': 'application/json' }).end(json);
  }
}
