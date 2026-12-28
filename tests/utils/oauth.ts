import { createHash, randomBytes, randomUUID } from 'crypto';
import { AxiosInstance, AxiosResponse } from 'axios';
import { SignInForge } from './sign-in';
import { vi } from 'vitest';

export interface AppTokens {
  access_token: string;
  refresh_token: string;
}

export interface Question {
  uid: string;
  verifier: string;
  // NOTE: what the browser has once the question is open: forge's session and the sign-in's own cookie
  headers: Record<string, string>;
}

export interface Answered {
  code: string;
  error?: string;
}

// NOTE: an AI client that signs in to forge's /mcp, and the browser of the person who allows it
export class OauthApp {
  readonly redirectUri: string = 'http://localhost:53123/callback';
  // NOTE: every code and token it got, to look for them in the log and the database
  readonly secrets: string[] = [];
  // NOTE: the requests for client documents that forge made
  readonly fetched: string[] = [];

  constructor(
    private readonly forge: SignInForge,
    readonly clientId: string = `https://claude.ai/${randomUUID()}/client.json`,
  ) {}

  // NOTE: publishes the client's document in place of its website; every other request goes out as it is
  publish(overrides: object = {}): void {
    const { fetch }: typeof globalThis = globalThis;
    const document: object = {
      client_id: this.clientId,
      client_name: 'Claude Code',
      redirect_uris: ['http://localhost/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      application_type: 'native',
      token_endpoint_auth_method: 'none',
      ...overrides,
    };

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (String(url) !== this.clientId) {
        const answer: Response = await fetch(url, init);

        return answer;
      }

      this.fetched.push(url);

      const response: Response = Response.json(document);

      return response;
    });
  }

  // NOTE: the client's website is down
  withdraw(): void {
    vi.stubGlobal('fetch', async (): Promise<Response> => {
      throw new TypeError('fetch failed');
    });
  }

  // NOTE: the address the client opens in the browser
  toAuthorize(overrides: Record<string, string> = {}): { path: string; verifier: string } {
    const verifier: string = randomBytes(32).toString('base64url');
    const query: URLSearchParams = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: 'read write approve',
      state: 'state-1',
      resource: `${this.forge.publicUrl}/mcp`,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...overrides,
    });

    return { path: `oauth/authorize?${query}`, verifier };
  }

  async visit(
    headers: Record<string, string>,
    overrides: Record<string, string> = {},
  ): Promise<AxiosResponse> {
    const { path }: { path: string } = this.toAuthorize(overrides);
    const response: AxiosResponse = await this.client.get(path, { headers });

    return response;
  }

  async open(
    headers: Record<string, string>,
    overrides: Record<string, string> = {},
  ): Promise<Question> {
    const { path, verifier }: { path: string; verifier: string } = this.toAuthorize(overrides);
    const response: AxiosResponse = await this.client.get(path, { headers });
    const { pathname }: URL = new URL(response.headers.location, this.forge.publicUrl);
    const cookie: string = this.keep(headers.cookie, response);
    const uid: string = pathname.replace('/connect/', '');

    return { uid, verifier, headers: { ...headers, cookie } };
  }

  async ask({ uid, headers }: Question): Promise<AxiosResponse> {
    const path: string = `v1/oauth/interactions/${uid}`;
    const response: AxiosResponse = await this.client.get(path, { headers });

    return response;
  }

  async answer({ uid, headers }: Question, body: object): Promise<AxiosResponse> {
    const path: string = `v1/oauth/interactions/${uid}`;
    const response: AxiosResponse = await this.client.post(path, body, { headers });

    return response;
  }

  // NOTE: follows the answer to the client's own address, and keeps the new cookies in the question, as the browser does
  async finish(question: Question, { data }: AxiosResponse): Promise<Answered> {
    const { headers }: Question = question;
    const { pathname }: URL = new URL(data.url);
    const response: AxiosResponse = await this.client.get(pathname, { headers });
    const { searchParams }: URL = new URL(response.headers.location);
    const code: string = searchParams.get('code') ?? '';
    const error: string | null = searchParams.get('error');

    headers.cookie = this.keep(headers.cookie, response);

    if (code) this.secrets.push(code);

    return { code, ...(error && { error }) };
  }

  async allow(question: Question, access: string = 'write'): Promise<Answered> {
    const answer: AxiosResponse = await this.answer(question, { decision: 'allow', access });
    const answered: Answered = await this.finish(question, answer);

    return answered;
  }

  async post(path: string, body: Record<string, string>): Promise<AxiosResponse> {
    const form: URLSearchParams = new URLSearchParams({ client_id: this.clientId, ...body });
    const response: AxiosResponse = await this.client.post(path, form);
    const { access_token, refresh_token }: Partial<AppTokens> = response.data;

    if (access_token) this.secrets.push(access_token);
    if (refresh_token) this.secrets.push(refresh_token);

    return response;
  }

  async swap(code: string, verifier: string): Promise<AxiosResponse> {
    const response: AxiosResponse = await this.post('oauth/token', {
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUri,
      code_verifier: verifier,
      resource: `${this.forge.publicUrl}/mcp`,
    });

    return response;
  }

  async renew(refresh_token: string): Promise<AxiosResponse> {
    const body: Record<string, string> = { grant_type: 'refresh_token', refresh_token };
    const response: AxiosResponse = await this.post('oauth/token', body);

    return response;
  }

  // NOTE: the whole sign-in, from the client's first request to its tokens
  async connect(headers: Record<string, string>, access: string = 'write'): Promise<AppTokens> {
    const question: Question = await this.open(headers);
    const { code }: Answered = await this.allow(question, access);
    const { data }: AxiosResponse<AppTokens> = await this.swap(code, question.verifier);

    return data;
  }

  // NOTE: as a browser does, a cookie replaces the one of the same name
  private keep(cookies: string, response: AxiosResponse): string {
    const pairs: string[][] = `${cookies}; ${this.forge.cookiesOf(response)}`
      .split('; ')
      .map((cookie) => cookie.split(/=(.*)/, 2));

    const latest: Map<string, string> = new Map(pairs.map(([name, value]) => [name, value]));
    const kept: string = [...latest].map(([name, value]) => `${name}=${value}`).join('; ');

    return kept;
  }

  private get client(): AxiosInstance {
    return this.forge.client;
  }
}
