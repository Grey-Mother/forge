import axios, { InternalAxiosRequestConfig, AxiosResponse, AxiosInstance, AxiosError } from 'axios';
import { RequestContext } from '../middlewares/context';
import { setTimeout as sleep } from 'timers/promises';
import { Common } from './constants';
import { logger } from './logger';

declare module 'axios' {
  interface InternalAxiosRequestConfig {
    context?: RequestContext;
    metadata?: {
      start: number;
    };
    retryCount?: number;
  }

  interface AxiosRequestConfig {
    context?: RequestContext;
    metadata?: {
      start?: number;
    };
  }
}

export class HTTP {
  client: AxiosInstance;

  constructor({
    baseUrl,
    timeout,
    throwHttpErrors,
    retries,
  }: {
    baseUrl: string;
    timeout: number;
    throwHttpErrors?: boolean;
    retries?: number;
  }) {
    this.client = axios.create({
      baseURL: baseUrl,
      timeout,
      responseType: 'json',
      validateStatus: throwHttpErrors
        ? (status: number) => status >= 200 && status < 300
        : () => true,
    });

    if (retries) {
      // Retry 5xx responses (only thrown when throwHttpErrors is set) after 100ms, 200ms, 300ms, etc...
      this.client.interceptors.response.use(undefined, async (error: AxiosError) => {
        const config: InternalAxiosRequestConfig | undefined = error.config;
        const status: number = error.response?.status ?? 0;

        if (!config || status < 500 || (config.retryCount ?? 0) >= retries) throw error;

        config.retryCount = (config.retryCount ?? 0) + 1;
        await sleep(config.retryCount * 100);

        const response: AxiosResponse = await this.client.request(config);

        return response;
      });
    }

    this.client.interceptors.request.use((request) => this.markRequestStart(request));
    this.client.interceptors.response.use((response) => this.logAxiosResponse(response));
  }

  private markRequestStart(request: InternalAxiosRequestConfig): InternalAxiosRequestConfig {
    request.metadata = { start: Date.now() };

    return request;
  }

  private logAxiosResponse(response: AxiosResponse): AxiosResponse {
    const { status, config, data: resData } = response;
    const { context, url, method, metadata, baseURL, data: reqData, headers } = config;
    const startTime: number = Number(metadata?.start);
    const elapsed: number = Date.now() - startTime;

    const log = {
      request: {
        data: reqData,
        headers,
      },
      response: {
        status,
        data: resData,
      },
      context,
      method: method?.toUpperCase(),
      base_url: baseURL,
      url,
      elapsed,
    };

    logger.info(log, Common.OUTBOUND_REQUEST);

    return response;
  }

  get get(): AxiosInstance['get'] {
    return this.client.get;
  }

  get post(): AxiosInstance['post'] {
    return this.client.post;
  }

  get delete(): AxiosInstance['delete'] {
    return this.client.delete;
  }
}
