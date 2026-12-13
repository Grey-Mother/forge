import { CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { buildArtifactInput } from './builders';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID } from 'crypto';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

const { APP_URL } = process.env;

class API {
  private client: AxiosInstance;
  // NOTE: every ticket this file created, so afterAll can delete them
  private readonly created: string[] = [];
  // NOTE: every artifact this file created, so afterAll can delete them
  private readonly createdArtifacts: string[] = [];

  constructor() {
    this.client = axios.create({
      baseURL: APP_URL,
      validateStatus: () => true,
      headers: {
        'Content-Type': 'application/json',
      },
    });
  }

  async health(headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get('health', { headers });
  }

  async metrics(headers: any = {}): Promise<AxiosResponse<string>> {
    return this.client.get('metrics', { headers, responseType: 'text' });
  }

  async createTicket(body: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    const response: AxiosResponse<any> = await this.client.post('v1/tickets', body, { headers });
    const isCreated: boolean = response.status === HttpStatusCodes.CREATED;

    if (isCreated) this.created.push(response.data.id);

    return response;
  }

  /**
   * Deletes every ticket this file created. Each one published a real station.requested, and a run
   * left behind would be failed and retried by the sweep, so a stack with forge-controller would
   * start agent Jobs for it.
   */
  async deleteCreatedTickets(): Promise<void> {
    const headers: Record<string, string> = {
      'x-request-id': randomUUID(),
      'x-user-id': randomUUID(),
    };
    const ids: string[] = this.created.splice(0);

    await Promise.all(ids.map((id: string) => this.deleteTicketById(id, headers)));
  }

  async listTickets(params: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get('v1/tickets', { params, headers });
  }

  async getTicketById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get(`v1/tickets/${id}`, { headers });
  }

  async deleteTicketById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.delete(`v1/tickets/${id}`, { headers });
  }

  async getRunInput(id: string, runId: string): Promise<AxiosResponse<any>> {
    return this.client.get(`v1/tickets/${id}/runs/${runId}/input`);
  }

  async reportRun(id: string, runId: string, body: any): Promise<AxiosResponse<any>> {
    return this.client.patch(`v1/tickets/${id}/runs/${runId}`, body);
  }

  async getGateById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get(`v1/gates/${id}`, { headers });
  }

  async decideGate(id: string, body: any, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.patch(`v1/gates/${id}`, body, { headers });
  }

  // NOTE: the raw body as sent, since its signature covers its exact bytes
  async sendGitHubHook(body: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.post('v1/hooks/github', body, { headers });
  }

  async createArtifact(body: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    const response: AxiosResponse<any> = await this.client.post('v1/artifacts', body, { headers });
    const isCreated: boolean = response.status === HttpStatusCodes.CREATED;

    if (isCreated) this.createdArtifacts.push(response.data.id);

    return response;
  }

  async deleteCreatedArtifacts(): Promise<void> {
    const headers: Record<string, string> = {
      'x-request-id': randomUUID(),
      'x-user-id': randomUUID(),
    };
    const ids: string[] = this.createdArtifacts.splice(0);

    await Promise.all(ids.map((id: string) => this.deleteArtifactById(id, headers)));
  }

  // NOTE: tickets go first: an artifact cannot be deleted while a ticket has it
  async deleteCreated(): Promise<void> {
    await this.deleteCreatedTickets();
    await this.deleteCreatedArtifacts();
  }

  // NOTE: one after the other, so their `created` times and ids follow the order of the list
  async createArtifacts(count: number, headers: any = {}): Promise<Artifact[]> {
    const artifacts: Artifact[] = [];

    for (let created: number = 0; created < count; created++) {
      const input: CreateArtifactInput = buildArtifactInput();
      const { data: artifact }: AxiosResponse<Artifact> = await this.createArtifact(input, headers);

      artifacts.push(artifact);
    }

    return artifacts;
  }

  async attachArtifact(id: string, body: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/artifacts`;
    const response: AxiosResponse<any> = await this.client.post(url, body, { headers });

    return response;
  }

  // NOTE: one after the other, so the ticket's artifacts follow the order of the list
  async attachArtifacts(
    id: string,
    artifacts: Artifact[],
    headers: any = {},
  ): Promise<AxiosResponse<any>[]> {
    const responses: AxiosResponse<any>[] = [];

    for (const { id: artifactId } of artifacts) {
      const response: AxiosResponse<any> = await this.attachArtifact(
        id,
        { id: artifactId },
        headers,
      );

      responses.push(response);
    }

    return responses;
  }

  async detachArtifact(
    id: string,
    artifactId: string,
    headers: any = {},
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/artifacts/${artifactId}`;
    const response: AxiosResponse<any> = await this.client.delete(url, { headers });

    return response;
  }

  async listArtifacts(params: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get('v1/artifacts', { params, headers });
  }

  async getArtifactById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get(`v1/artifacts/${id}`, { headers });
  }

  async deleteArtifactById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.delete(`v1/artifacts/${id}`, { headers });
  }
}

export default new API();
