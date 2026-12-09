import axios, { AxiosInstance, AxiosResponse } from 'axios';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

const { APP_URL, STATE_API_TOKEN } = process.env;

const agentHeaders: Record<string, string> = { Authorization: `Bearer ${STATE_API_TOKEN}` };

class API {
  private client: AxiosInstance;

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
    return this.client.post('v1/tickets', body, { headers });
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

  async getRunInput(
    id: string,
    runId: string,
    headers: any = agentHeaders,
  ): Promise<AxiosResponse<any>> {
    return this.client.get(`v1/tickets/${id}/runs/${runId}/input`, { headers });
  }

  async reportRun(
    id: string,
    runId: string,
    body: any,
    headers: any = agentHeaders,
  ): Promise<AxiosResponse<any>> {
    return this.client.patch(`v1/tickets/${id}/runs/${runId}`, body, { headers });
  }
}

export default new API();
