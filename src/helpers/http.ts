import axios, { InternalAxiosRequestConfig, AxiosResponse, AxiosInstance, AxiosError } from 'axios';
import { RequestContext } from '../middlewares/context';
import { setTimeout as sleep } from 'timers/promises';
import HttpStatusCodes from 'http-status-codes';
import { isServerError } from './utils';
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
      validateStatus: throwHttpErrors ? (status: number) => this.isSuccess(status) : () => true,
    });

    if (retries) {
      // NOTE: a 5xx is only thrown with throwHttpErrors; each retry waits RETRY_DELAY_MS longer
      this.client.interceptors.response.use(undefined, async (error: AxiosError) => {
        const config: InternalAxiosRequestConfig | undefined = error.config;
        const status: number = error.response?.status ?? 0;

        if (!config || !isServerError(status) || (config.retryCount ?? 0) >= retries) throw error;

        config.retryCount = (config.retryCount ?? 0) + 1;
        const delay: number = config.retryCount * Common.RETRY_DELAY_MS;

        await sleep(delay);

        const response: AxiosResponse = await this.client.request(config);

        return response;
      });
    }

    this.client.interceptors.request.use((request) => this.markRequestStart(request));
    this.client.interceptors.response.use((response) => this.logAxiosResponse(response));
  }

  private isSuccess(status: number): boolean {
    const isSuccess: boolean =
      status >= HttpStatusCodes.OK && status < HttpStatusCodes.MULTIPLE_CHOICES;

    return isSuccess;
  }

  private markRequestStart(request: InternalAxiosRequestConfig): InternalAxiosRequestConfig {
    request.metadata = { start: Date.now() };

    return request;
  }

  private logAxiosResponse(response: AxiosResponse): AxiosResponse {
    const { status, config, data: resData }: AxiosResponse = response;
    const { context, url, method, metadata }: InternalAxiosRequestConfig = config;
    const { baseURL, data: reqData, headers }: InternalAxiosRequestConfig = config;
    const startTime: number = Number(metadata?.start);
    const elapsed: number = Date.now() - startTime;

    const log: Record<string, unknown> = {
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
