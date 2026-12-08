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

  async createPet(body: any = {}, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.post('v1/pets', body, { headers });
  }

  async getPetById(id: string, headers: any = {}): Promise<AxiosResponse<any>> {
    return this.client.get(`v1/pets/${id}`, { headers });
  }
}

export default new API();
