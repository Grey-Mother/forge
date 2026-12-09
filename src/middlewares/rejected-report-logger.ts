import { InputValidationError } from 'openapi-validator-middleware';
import { Context, Middleware, Next } from 'koa';
import { logger } from '../helpers/logger';

/**
 * Logs a run report that the OpenAPI contract rejects (an unknown status or verdict, say), so a
 * 400 the pod treats as final still leaves a trace with its ticket and run.
 */
export function rejectedReportLogger(): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    try {
      await next();
    } catch (err) {
      if (err instanceof InputValidationError) {
        const { id: ticket_id, run_id } = ctx.params;

        logger.warn({ err, context: ctx.context, ticket_id, run_id }, 'Rejected a run report');
      }

      throw err;
    }
  };
}
