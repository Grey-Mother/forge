import { POLL_QUEUE, Common } from './constants';
import { env } from './env';

// NOTE: without one only an AI plan can pay for a run
export function hasGateway(): boolean {
  const isSet: boolean = env.LLM_BASE_URL !== Common.EMPTY_STRING;

  return isSet;
}

// NOTE: the controller asks forge for the runs, and there is no Kafka
export function isPolled(): boolean {
  const isPoll: boolean = env.RUN_QUEUE === POLL_QUEUE;

  return isPoll;
}
