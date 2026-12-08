import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { vi } from 'vitest';
import { HTTP } from '../../src/helpers/http';

// logger pulls in env.ts, which hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/logger', () => ({ logger: { info: vi.fn() } }));

describe('HTTP retries', () => {
  let server: Server;
  let baseUrl: string;
  let failuresLeft: number;
  let hits: number;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      hits++;
      res.statusCode = failuresLeft-- > 0 ? 500 : 200;
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(() => {
    hits = 0;
  });

  it('retries 5xx until it succeeds', async () => {
    failuresLeft = 2;
    const http = new HTTP({ baseUrl, timeout: 1000, throwHttpErrors: true, retries: 3 });

    const res = await http.get('/');

    expect(res.status).toBe(200);
    expect(hits).toBe(3);
  });

  it('gives up after the retry budget', async () => {
    failuresLeft = 10;
    const http = new HTTP({ baseUrl, timeout: 1000, throwHttpErrors: true, retries: 2 });

    await expect(http.get('/')).rejects.toMatchObject({ response: { status: 500 } });
    expect(hits).toBe(3);
  });
});
