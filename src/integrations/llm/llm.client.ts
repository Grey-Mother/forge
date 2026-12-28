import { llmCapabilitiesSchema, LlmCapabilities, llmAnswerSchema } from './llm.types';
import axios, { AxiosInstance, AxiosResponse, AxiosError } from 'axios';
import { EFFORTS, Effort } from '../../servers/models/models.types';
import { LlmAnswerModel, LlmAnswer, LlmModel } from './llm.types';
import { Pipelines, Headers, Llm } from '../../helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { ZodSafeParseResult } from 'zod';
import { env } from '../../helpers/env';

// NOTE: reads the models of the LLM gateway the agents use
export class LlmClient {
  private readonly http: AxiosInstance = axios.create({ baseURL: env.LLM_BASE_URL });

  // NOTE: the Claude models, by name; one the pipeline could not name, such as the route anthropic/*, is dropped
  async listModels(): Promise<LlmModel[]> {
    const key: string | undefined = env.LLM_API_KEY;

    if (!key) throw new Error(Llm.NO_KEY);

    const headers: Record<string, string> = {
      [Headers.AUTHORIZATION]: `${Llm.AUTH_SCHEME} ${key}`,
    };

    // NOTE: bounds the whole answer; axios's own timeout starts again with every byte of a body
    const signal: AbortSignal = AbortSignal.timeout(env.LLM_TIMEOUT);
    const { data }: AxiosResponse<unknown> = await this.http.get(Llm.MODELS_PATH, {
      headers,
      signal,
    });

    const answer: ZodSafeParseResult<LlmAnswer> = llmAnswerSchema.safeParse(data);

    if (!answer.success) throw new Error(Llm.NO_LIST);

    const models: LlmModel[] = answer.data.data
      .filter(({ id }) => id.includes(Llm.MODEL_NAME) && Pipelines.MODEL.test(id))
      .map(toLlmModel)
      .toSorted((a, b) => a.id.localeCompare(b.id));

    return models;
  }
}

// NOTE: capabilities that are missing or of another shape count as not declared
function toLlmModel({ id, capabilities }: LlmAnswerModel): LlmModel {
  const declared: ZodSafeParseResult<LlmCapabilities> =
    llmCapabilitiesSchema.safeParse(capabilities);

  const model: LlmModel = { id, ...(declared.success && { efforts: toEfforts(declared.data) }) };

  return model;
}

function toEfforts({ effort: declared }: LlmCapabilities): Effort[] {
  if (!declared.supported) return [];

  const efforts: Effort[] = EFFORTS.filter((effort) => declared[effort]?.supported);

  return efforts;
}

// NOTE: a text people may read: an axios error also carries the address and the key
export function toLlmError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const failure: string = toFailure(err);

    return failure;
  }

  const error: string = err instanceof Error ? err.message : String(err);

  return error;
}

// NOTE: an answer cut off in its body also has a response, with the status of a good one
function toFailure({ response, name, code = name }: AxiosError): string {
  const unanswered: string = isTimeout(code)
    ? `did not answer in ${env.LLM_TIMEOUT} ms`
    : `could not be reached (${code})`;

  const problem: string = isRefused(response) ? `answered ${response.status}` : unanswered;
  const failure: string = `The LLM gateway ${problem}`;

  return failure;
}

function isTimeout(code: string): boolean {
  const isAborted: boolean = code === Llm.TIMEOUT_CODE;

  return isAborted;
}

function isRefused(response?: AxiosResponse): response is AxiosResponse {
  const isError: boolean =
    response !== undefined && response.status >= HttpStatusCodes.MULTIPLE_CHOICES;

  return isError;
}
