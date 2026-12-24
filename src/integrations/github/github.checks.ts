import { GitHubCheckContext, PullRequestChecks, GitHubCheckRun } from './github.types';
import { GitHubCheckSuite, ChecksStatus, FailedCheck } from './github.types';
import { GitHub } from '../../helpers/constants';
import { isEmpty } from '../../helpers/utils';

// NOTE: every check of a commit counts, required or not: any still going is pending, then any that did not pass is failed
export function toChecks(
  contexts: GitHubCheckContext[],
  suites: GitHubCheckSuite[],
): Pick<PullRequestChecks, 'status' | 'failed'> {
  const latest: GitHubCheckContext[] = latestOf(contexts);
  // NOTE: a suite still going may add checks (a job that needs another), so its listed ones are not all
  const pending: boolean = suites.some(isSuitePending) || latest.some(isPending);
  const failed: FailedCheck[] = [
    ...latest.filter((context) => !isPassed(context)).map(toFailedCheck),
    ...suites.flatMap(toFailedSuite),
  ];
  const status: ChecksStatus = toStatus(pending, failed, latest);
  const isRed: boolean = status === 'failed';
  const checks: Pick<PullRequestChecks, 'status' | 'failed'> = {
    status,
    failed: isRed ? failed : [],
  };

  return checks;
}

function toStatus(
  pending: boolean,
  failed: FailedCheck[],
  latest: GitHubCheckContext[],
): ChecksStatus {
  if (pending) return 'pending';

  if (!isEmpty(failed)) return 'failed';

  // NOTE: all skipped is as good as none: a repo may skip its checks on a draft, which the agent opens
  const status: ChecksStatus = latest.every(isSkipped) ? 'none' : 'passed';

  return status;
}

// NOTE: a check that ran again is listed twice; ids only grow, and a queued run has no start time yet
function latestOf(contexts: GitHubCheckContext[]): GitHubCheckContext[] {
  const latest: Map<string, GitHubCheckContext> = new Map();

  for (const context of contexts) {
    const key: string = keyOf(context);
    const held: GitHubCheckContext | undefined = latest.get(key);

    if (!held || orderOf(context) >= orderOf(held)) latest.set(key, context);
  }

  const kept: GitHubCheckContext[] = [...latest.values()];

  return kept;
}

// NOTE: with the event: one workflow run for a push and for a pull request are two checks, and both count.
// Two Apps, or two workflow files, may use one name
function keyOf(context: GitHubCheckContext): string {
  const parts: unknown[] = isCheckRun(context)
    ? [
        context.checkSuite.app?.slug,
        context.checkSuite.workflowRun?.workflow.databaseId,
        context.checkSuite.workflowRun?.event,
      ]
    : [];

  const key: string = JSON.stringify([context.__typename, nameOf(context), ...parts]);

  return key;
}

// NOTE: GitHub lists only the latest status of a name, so any order does for one
function orderOf(context: GitHubCheckContext): number {
  const order: number = isCheckRun(context) ? context.databaseId : 0;

  return order;
}

// NOTE: as GitHub shows it: workflow / job, or the name alone for a check no workflow ran
function nameOf(context: GitHubCheckContext): string {
  if (!isCheckRun(context)) return context.context;

  const workflow: string | undefined = context.checkSuite.workflowRun?.workflow.name;
  const name: string = workflow ? `${workflow} / ${context.name}` : context.name;

  return name;
}

function toFailedCheck(context: GitHubCheckContext): FailedCheck {
  const url: string | null = isCheckRun(context) ? context.detailsUrl : context.targetUrl;
  const failed: FailedCheck = { name: nameOf(context), ...(url && { url }) };

  return failed;
}

function isPending(context: GitHubCheckContext): boolean {
  const pending: boolean = isCheckRun(context)
    ? !isCompleted(context)
    : GitHub.PENDING_STATUSES.has(context.state);

  return pending;
}

function isSkipped(context: GitHubCheckContext): boolean {
  const skipped: boolean = isCheckRun(context) && context.conclusion === GitHub.SKIPPED;

  return skipped;
}

function isPassed(context: GitHubCheckContext): boolean {
  const result: string | null = isCheckRun(context) ? context.conclusion : context.state;
  const passed: boolean = result !== null && GitHub.PASSED_CHECKS.has(result);

  return passed;
}

// NOTE: an App with nothing to run leaves an empty suite queued for good. A workflow run has none either while it is queued
function isSuitePending(suite: GitHubCheckSuite): boolean {
  const counts: boolean = hasRuns(suite) || suite.workflowRun !== null;
  const pending: boolean = counts && !isCompleted(suite);

  return pending;
}

function hasRuns({ checkRuns }: GitHubCheckSuite): boolean {
  const some: boolean = checkRuns.totalCount > 0;

  return some;
}

// NOTE: a workflow that ended before any job (an invalid file, one that needs an approval) is in no list of checks
function toFailedSuite(suite: GitHubCheckSuite): FailedCheck[] {
  const { conclusion, workflowRun }: GitHubCheckSuite = suite;

  if (!workflowRun || hasRuns(suite) || !isCompleted(suite)) return [];

  if (conclusion !== null && GitHub.PASSED_CHECKS.has(conclusion)) return [];

  const failed: FailedCheck[] = [{ name: workflowRun.workflow.name, url: workflowRun.url }];

  return failed;
}

function isCompleted({ status }: Pick<GitHubCheckSuite, 'status'>): boolean {
  const completed: boolean = status === GitHub.CHECK_COMPLETED;

  return completed;
}

function isCheckRun(context: GitHubCheckContext): context is GitHubCheckRun {
  const checkRun: boolean = context.__typename === 'CheckRun';

  return checkRun;
}
