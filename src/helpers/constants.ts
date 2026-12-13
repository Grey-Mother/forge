export const Headers = {
  X_REQUEST_ID: 'x-request-id',
  IDEMPOTENCY_KEY: 'idempotency-key',
  X_USER_ID: 'x-user-id',
  CONTENT_TYPE: 'Content-Type',
};

export const Common = {
  CLUSTER: {
    LOCAL: 'local',
  },
  INBOUND_REQUEST: 'Inbound Request',
  OUTBOUND_REQUEST: 'Outbound Request',
  DEFAULT_PAGE_SIZE: 25,
  MAX_PAGE_SIZE: 50,
  EMPTY_STRING: '',
  OK: 'ok',
  FULFILLED: 'fulfilled',
  DEGRADED: 'degraded',
  HEALTHY: 'healthy',
  UNHEALTHY: 'unhealthy',
  // NOTE: the longest delay setTimeout and setInterval keep
  MAX_TIMER_DELAY: 2_147_483_647,
};

export const Database = {
  // NOTE: bounds the wait for a pool connection, as DATABASE_STATEMENT_TIMEOUT bounds every statement
  CONNECTION_TIMEOUT_MS: 5_000,
  // NOTE: bounds lock waits inside a transaction, so a stuck lock fails a request instead of hanging it
  LOCK_TIMEOUT_MS: 5_000,
  // NOTE: not in ERROR_CODES, which lists the codes a caller may retry
  FOREIGN_KEY_VIOLATION: '23503',
  ERROR_CODES: {
    LOCK_NOT_AVAILABLE: '55P03',
    QUERY_CANCELED: '57014',
  },
};

export const Kafka = {
  // NOTE: bounds a send that fails, so a broker outage cannot hold a request or the sweep for minutes
  PRODUCER_RETRY: { retries: 3, maxRetryTime: 1_000 },
};

export const Artifacts = {
  MAX_PER_TICKET: 20,
  // NOTE: the owner of what an agent's run report saves; no user has this id
  AGENT_USER_ID: '*',
};

// NOTE: why forge, not the agent, ended a run
export const RunReasons = {
  TIMEOUT: 'timeout',
  INVALID_REVIEW_OUTPUT: 'invalid review output',
} as const;

export const Runs = {
  // NOTE: the agent's error is stored up to MAX_REASON_LENGTH, and logged up to LOGGED_REASON_LENGTH
  MAX_REASON_LENGTH: 2_000,
  LOGGED_REASON_LENGTH: 200,
  // NOTE: the most overdue runs one sweep fails; the next sweep takes the rest
  SWEEP_LIMIT: 100,
  // NOTE: run reports and inputs carry whole agent output documents, so their bodies are not logged
  ROUTES: ['/v1/tickets/:id/runs/:run_id', '/v1/tickets/:id/runs/:run_id/input'],
  REPORT_BODY_LIMIT: '10mb',
};
