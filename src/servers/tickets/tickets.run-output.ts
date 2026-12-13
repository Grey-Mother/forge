import {
  REVIEW_VERDICT_RANKS,
  MISSING_REVIEW_VERDICT,
  ReportedPullRequest,
  STATION_AGENT_TYPES,
  reviewOutputSchema,
  PullRequestReview,
  codeOutputSchema,
  riskOutputSchema,
  PipelineTicket,
  riskSentSchema,
  ReviewVerdict,
  CheckedReport,
  ReviewOutput,
  CodeOutput,
  RiskOutput,
  RunReport,
  RiskSent,
  Risk,
  Run,
} from './tickets.types';
import { CodeOutputProblems, RunReasons, Runs } from '../../helpers/constants';
import { PullRequestRow } from '../../integrations/postgres/postgres.types';
import { isAgentStation } from './tickets.transition';
import { ZodError, ZodSafeParseResult } from 'zod';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { isEmpty } from '../../helpers/utils';

// NOTE: what forge reads from the run's output, and the risk it may report
export async function checkReport(
  model: TicketsModel,
  ticket: PipelineTicket,
  run: Run,
  reported: RunReport,
  log: object,
): Promise<CheckedReport> {
  const checked: CheckedReport = await checkOutput(model, ticket, run, reported, log);
  const risk: Risk | undefined = readRisk(run, checked.report, log);
  const withRisk: CheckedReport = { ...checked, ...(risk && { risk }) };

  return withRisk;
}

/**
 * A succeeded code run must list pull requests it may take and a succeeded review run carry
 * verdicts. One that does not is recorded as failed with its output kept, so the normal retry
 * rules apply and the cause stays on the run.
 */
async function checkOutput(
  model: TicketsModel,
  ticket: PipelineTicket,
  run: Run,
  report: RunReport,
  log: object,
): Promise<CheckedReport> {
  if (!isSucceeded(report)) return { report };

  switch (run.name) {
    case 'build': {
      const checked: CheckedReport = await checkCode(model, ticket, report, log);

      return checked;
    }
    case 'review': {
      const checked: CheckedReport = await checkReview(model, ticket, report, log);

      return checked;
    }
    case 'intake':
    case 'plan':
    case 'deploy':
      return { report };
    default: {
      const unhandled: never = run.name;

      return unhandled;
    }
  }
}

async function checkCode(
  model: TicketsModel,
  ticket: PipelineTicket,
  report: RunReport,
  log: object,
): Promise<CheckedReport> {
  const parsed: ZodSafeParseResult<CodeOutput> = codeOutputSchema.safeParse(report.output);
  const pullRequests: ReportedPullRequest[] = parsed.success
    ? parsed.data.result.pull_requests
    : [];

  const problem: string | undefined = await findCodeProblem(model, ticket, pullRequests);

  if (!problem) return { report, pullRequests };

  logger.warn({ ...log, problem }, 'A succeeded code run reported pull requests it cannot take');

  const failed: CheckedReport = { report: toFailed(report, RunReasons.INVALID_CODE_OUTPUT) };

  return failed;
}

// NOTE: one verdict per pull request of the run: one the review left out counts as changes requested
async function checkReview(
  model: TicketsModel,
  ticket: PipelineTicket,
  report: RunReport,
  log: object,
): Promise<CheckedReport> {
  const parsed: ZodSafeParseResult<ReviewOutput> = reviewOutputSchema.safeParse(report.output);
  const reviews: PullRequestReview[] = parsed.success ? parsed.data.result.reviews : [];

  if (isEmpty(reviews)) {
    logger.warn(log, 'A succeeded review run has no verdicts; recording it as failed');

    const failed: CheckedReport = {
      report: toFailed(report, RunReasons.INVALID_REVIEW_OUTPUT),
    };

    return failed;
  }

  const pulls: PullRequestRow[] = await model.listPullRequests(ticket.id);
  const verdicts: ReviewVerdict[] = pulls.map((pull) => verdictOf(reviews, pull, log));
  const checked: CheckedReport = { report, verdicts };

  return checked;
}

function verdictOf(reviews: PullRequestReview[], pull: PullRequestRow, log: object): ReviewVerdict {
  const given: ReviewVerdict[] = reviews
    .filter((review) => isOf(review, pull))
    .map(({ verdict }) => verdict);

  if (isEmpty(given)) {
    logger.info(
      { ...log, repo: pull.repo, number: pull.number },
      'The review left out a pull request of the run; counted as changes requested',
    );

    return MISSING_REVIEW_VERDICT;
  }

  const worst: ReviewVerdict = given.reduce((kept, verdict) =>
    isWorse(verdict, kept) ? verdict : kept,
  );

  return worst;
}

function isWorse(verdict: ReviewVerdict, than: ReviewVerdict): boolean {
  const worse: boolean = REVIEW_VERDICT_RANKS[verdict] > REVIEW_VERDICT_RANKS[than];

  return worse;
}

function isOf({ repo, number }: PullRequestReview, pull: PullRequestRow): boolean {
  const same: boolean = repo.toLowerCase() === pull.repo && number === pull.number;

  return same;
}

// NOTE: why a code run's pull requests cannot be taken, or undefined when they can
async function findCodeProblem(
  model: TicketsModel,
  ticket: PipelineTicket,
  pulls: ReportedPullRequest[],
): Promise<string | undefined> {
  const listed: string | undefined = findListProblem(ticket, pulls);

  if (listed) return listed;

  const held: PullRequestRow[] = await model.listHeldByLiveTickets(ticket.id, pulls);

  if (!isEmpty(held)) return CodeOutputProblems.HELD_BY_LIVE_TICKET;

  return undefined;
}

// NOTE: at least one, each in one of the ticket's repositories, none twice; repos case-insensitive
function findListProblem(ticket: PipelineTicket, pulls: ReportedPullRequest[]): string | undefined {
  const repositories: Set<string> = new Set(ticket.repositories.map((r) => r.toLowerCase()));
  const keys: Set<string> = new Set(
    pulls.map(({ repo, number }) => `${repo.toLowerCase()}#${number}`),
  );

  if (isEmpty(pulls)) return CodeOutputProblems.NO_PULL_REQUESTS;

  if (!pulls.every(({ repo }) => repositories.has(repo.toLowerCase())))
    return CodeOutputProblems.OUTSIDE_REPOSITORIES;

  if (keys.size < pulls.length) return CodeOutputProblems.DUPLICATE;

  return undefined;
}

// NOTE: optional: a missing or invalid risk is ignored and never fails the run
function readRisk(run: Run, report: RunReport, log: object): Risk | undefined {
  if (!isSucceeded(report) || !isAgentStation(run.name)) return undefined;

  const parsed: ZodSafeParseResult<RiskOutput> = riskOutputSchema.safeParse(report.output);

  if (!parsed.success) {
    warnInvalidRisk(report, parsed.error, log);

    return undefined;
  }

  const reported: RiskOutput['result']['risk'] = parsed.data.result.risk;
  const reason: string = `raised by the ${STATION_AGENT_TYPES[run.name]} agent: ${reported.reason}`;
  const risk: Risk = { level: reported.level, reason: reason.slice(0, Runs.MAX_REASON_LENGTH) };

  return risk;
}

// NOTE: logged only when result.risk was sent, so the agent's output can be fixed
function warnInvalidRisk(report: RunReport, error: ZodError, log: object): void {
  const sent: ZodSafeParseResult<RiskSent> = riskSentSchema.safeParse(report.output);

  if (!sent.success || isMissing(sent.data.result.risk)) return;

  logger.warn(
    { ...log, issues: error.issues },
    'Ignored a risk the run reported that is not valid',
  );
}

function isMissing(value: unknown): boolean {
  const missing: boolean = value === undefined;

  return missing;
}

function toFailed(report: RunReport, reason: string): RunReport {
  const failed: RunReport = { ...report, status: 'failed', reason };

  return failed;
}

function isSucceeded(report: RunReport): boolean {
  const succeeded: boolean = report.status === 'succeeded';

  return succeeded;
}
