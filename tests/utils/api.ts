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
  // NOTE: their keys, so afterAll can delete the runs a deleted ticket leaves behind
  private readonly createdKeys: string[] = [];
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
    if (isCreated) this.createdKeys.push(response.data.key);

    return response;
  }

  // NOTE: the keys of the tickets created since the last call
  takeCreatedKeys(): string[] {
    const keys: string[] = this.createdKeys.splice(0);

    return keys;
  }

  /**
   * Deletes every ticket this file created. Each one published a real station.requested, and a run
   * left behind would be failed and retried by the sweep, so a stack with forge-controller would
   * start agent Jobs for it. One after the other, as the deletes of an epic and its tasks lock each
   * other's rows.
   */
  async deleteCreatedTickets(): Promise<void> {
    const headers: Record<string, string> = {
      'x-request-id': randomUUID(),
      'x-user-id': randomUUID(),
    };
    const ids: string[] = this.created.splice(0);

    for (const id of ids) {
      await this.deleteTicketById(id, headers);
    }
  }

  async listTickets(params: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get('v1/tickets', { params, headers });
  }

  async getTicketById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get(`v1/tickets/${id}`, { headers });
  }

  async updateTicket(id: string, body: any, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.patch(`v1/tickets/${id}`, body, { headers });
  }

  async deleteTicketById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.delete(`v1/tickets/${id}`, { headers });
  }

  async getPipeline(headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get('v1/pipeline', { headers });
  }

  async listOrganizations(headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get('v1/organizations', { headers });
  }

  async getBudget(headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get('v1/budget', { headers });
  }

  async getStats(headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get('v1/stats', { headers });
  }

  // NOTE: sends a new X-Request-Id, as the agent pod does, unless the test sets its own headers
  async getRunInstructions(
    id: string,
    runId: string,
    headers: any = { 'x-request-id': randomUUID() },
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/runs/${runId}/instructions`;
    const response: AxiosResponse<any> = await this.client.get(url, { headers });

    return response;
  }

  async listRuns(
    id: string,
    params: any = {},
    headers: any = { 'x-request-id': randomUUID() },
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/runs`;
    const response: AxiosResponse<any> = await this.client.get(url, { params, headers });

    return response;
  }

  // NOTE: sends a new X-Request-Id unless the test sets its own headers
  async getRun(
    id: string,
    runId: string,
    headers: any = { 'x-request-id': randomUUID() },
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/runs/${runId}`;
    const response: AxiosResponse<any> = await this.client.get(url, { headers });

    return response;
  }

  // NOTE: sends a new X-Request-Id, as the agent pod does, unless the test sets its own headers
  async reportRun(
    id: string,
    runId: string,
    body: any,
    headers: any = { 'x-request-id': randomUUID() },
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/runs/${runId}`;
    const response: AxiosResponse<any> = await this.client.patch(url, body, { headers });

    return response;
  }

  // NOTE: sends a new X-Request-Id, as the agent pod does, unless the test sets its own headers
  async sendRunEvents(
    id: string,
    runId: string,
    body: any,
    headers: any = { 'x-request-id': randomUUID() },
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/runs/${runId}/events`;
    const response: AxiosResponse<any> = await this.client.post(url, body, { headers });

    return response;
  }

  async getRunEvents(
    id: string,
    runId: string,
    params: any = {},
    headers: any = { 'x-request-id': randomUUID() },
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/runs/${runId}/events`;
    const response: AxiosResponse<any> = await this.client.get(url, { params, headers });

    return response;
  }

  // NOTE: every comment is deleted with its ticket
  async listPlanComments(
    id: string,
    params: any = {},
    headers: any = {},
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/plan-comments`;
    const response: AxiosResponse<any> = await this.client.get(url, { params, headers });

    return response;
  }

  async createPlanComment(id: string, body: any, headers: any = {}): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/plan-comments`;
    const response: AxiosResponse<any> = await this.client.post(url, body, { headers });

    return response;
  }

  async updatePlanComment(
    id: string,
    commentId: string,
    body: any,
    headers: any = {},
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/plan-comments/${commentId}`;
    const response: AxiosResponse<any> = await this.client.patch(url, body, { headers });

    return response;
  }

  async deletePlanComment(
    id: string,
    commentId: string,
    headers: any = {},
  ): Promise<AxiosResponse<any>> {
    const url: string = `v1/tickets/${id}/plan-comments/${commentId}`;
    const response: AxiosResponse<any> = await this.client.delete(url, { headers });

    return response;
  }

  async getGateById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get(`v1/gates/${id}`, { headers });
  }

  async decideGate(id: string, body: any, headers: any = {}): Promise<AxiosResponse<any>> {
    const response: AxiosResponse<any> = await this.client.patch(`v1/gates/${id}`, body, {
      headers,
    });

    if (this.isOk(response) && this.isSplit(body))
      await this.trackParts(response.data.ticket_id, headers);

    return response;
  }

  private isOk({ status }: AxiosResponse<any>): boolean {
    const isOk: boolean = status === HttpStatusCodes.OK;

    return isOk;
  }

  private isSplit({ split }: any): boolean {
    const isSplit: boolean = split === true;

    return isSplit;
  }

  // NOTE: forge made these tickets, not a test, so they are deleted with those the file created
  private async trackParts(epicId: string, headers: any): Promise<void> {
    const { data: epic }: AxiosResponse<any> = await this.getTicketById(epicId, headers);
    const { parts = [] }: any = epic;

    for (const { id, key } of parts) {
      this.created.push(id);
      this.createdKeys.push(key);
    }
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
    await this.addTicketArtifacts();
    await this.deleteCreatedTickets();
    await this.deleteCreatedArtifacts();
  }

  // NOTE: a test can attach an artifact it did not track, so the artifacts of every created ticket are deleted too
  private async addTicketArtifacts(): Promise<void> {
    const headers: Record<string, string> = {
      'x-request-id': randomUUID(),
      'x-user-id': randomUUID(),
    };

    const responses: AxiosResponse<any>[] = await Promise.all(
      this.created.map((id: string) => this.getTicketById(id, headers)),
    );

    const ids: string[] = responses.flatMap(({ data }: AxiosResponse<any>) =>
      (data.artifacts ?? []).map(({ id }: Artifact) => id),
    );
    const unique: Set<string> = new Set([...this.createdArtifacts, ...ids]);

    this.createdArtifacts.splice(0, this.createdArtifacts.length, ...unique);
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
    artifacts: { id: string }[],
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

  async updateArtifact(id: string, body: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.patch(`v1/artifacts/${id}`, body, { headers });
  }

  async deleteArtifactById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.delete(`v1/artifacts/${id}`, { headers });
  }
}

export default new API();
