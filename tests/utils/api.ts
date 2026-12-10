import axios, { AxiosInstance, AxiosResponse } from 'axios';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

const { APP_URL } = process.env;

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

  async createArtifact(body: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.post('v1/artifacts', body, { headers });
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
