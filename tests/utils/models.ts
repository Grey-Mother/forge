import { ModelsService } from '../../src/servers/models/models.service';
import { EFFORTS, Effort } from '../../src/servers/models/models.types';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { ModelsModel } from '../../src/servers/models/models.model';
import { LlmClient } from '../../src/integrations/llm/llm.client';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import Koa from 'koa';

// NOTE: what a request got, whole
export interface Answer {
  status: number;
  body: unknown;
}

// NOTE: with no gateway and no database, for a test that neither lists models nor saves a setting
export function buildModelsService(pipeline: Pipeline): ModelsService {
  const service: ModelsService = new ModelsService({} as ModelsModel, {} as LlmClient, pipeline);

  return service;
}

// NOTE: an LLM gateway on localhost: it answers what a test sets, and counts what it was asked
export class LlmGatewayFake {
  readonly key: string = 'sk-llm-test';
  status: number = 200;
  body: unknown = { data: [] };
  // NOTE: takes the request and never answers it
  isSilent: boolean = false;
  // NOTE: drops the connection, as a gateway that is down
  isDown: boolean = false;
  // NOTE: sends the start of an answer, then drops the connection or, when silent too, leaves it open
  isCutOff: boolean = false;
  requests: { url?: string; authorization?: string }[] = [];

  private server?: Server;

  // NOTE: answers its address, for LLM_BASE_URL
  async start(): Promise<string> {
    const server: Server = createServer((req, res): void => {
      this.requests.push({ url: req.url, authorization: req.headers.authorization });

      if (this.isDown) req.socket.destroy();

      if (this.isCutOff) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"data": [', () => this.isSilent || req.socket.destroy());
      }

      if (this.isDown || this.isSilent || this.isCutOff) return;

      res.writeHead(this.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(this.body));
    });

    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const { port }: AddressInfo = server.address() as AddressInfo;
    const url: string = `http://127.0.0.1:${port}/v1`;

    return url;
  }

  // NOTE: as LiteLLM answers it: names, and no effort levels
  list(...ids: string[]): void {
    this.body = { object: 'list', data: ids.map((id) => ({ id, object: 'model' })) };
  }

  // NOTE: one model with its levels, as Anthropic's Models API declares them
  declare(id: string, efforts: Effort[]): void {
    const levels: [Effort, object][] = EFFORTS.map((effort) => [
      effort,
      { supported: efforts.includes(effort) },
    ]);

    const effort: object = { supported: true, ...Object.fromEntries(levels) };

    this.body = { data: [{ id, capabilities: { effort } }] };
  }

  reset(): void {
    this.status = 200;
    this.isSilent = false;
    this.isDown = false;
    this.isCutOff = false;
    this.requests = [];
    this.list();
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }
}

// NOTE: an app on a port of its own, with the calls these tests make to it
export class ServedForge {
  private readonly client: AxiosInstance = axios.create({ validateStatus: () => true });
  private server?: Server;

  async start(app: Koa): Promise<void> {
    const server: Server = createServer((req, res) => void app.callback()(req, res));

    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const { port }: AddressInfo = server.address() as AddressInfo;

    this.client.defaults.baseURL = `http://127.0.0.1:${port}`;
  }

  async get(url: string, headers: Record<string, string>): Promise<Answer> {
    const { status, data: body }: AxiosResponse = await this.client.get(url, { headers });
    const answer: Answer = { status, body };

    return answer;
  }

  async saveSettings(
    name: string,
    input: unknown,
    headers: Record<string, string>,
  ): Promise<Answer> {
    const url: string = `v1/pipeline/agents/${name}/settings`;
    const { status, data: body }: AxiosResponse = await this.client.put(url, input, { headers });
    const answer: Answer = { status, body };

    return answer;
  }

  // NOTE: so no other test file, nor the running app, runs on what a test saved
  async clearSettings(pipeline: Pipeline, headers: Record<string, string>): Promise<void> {
    const names: string[] = pipeline.stations
      .flatMap(({ work, checks = [], advisors = [] }) => [work, ...checks, ...advisors])
      .map(({ name }) => name);

    for (const name of names) await this.saveSettings(name, { model: null, effort: null }, headers);
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }
}
