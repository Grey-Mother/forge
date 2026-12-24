import { GitHubCheckContext, PullRequestChecks, GitHubCheckRun } from './github.types';
import { GitHubWorkflowRun, GitHubCheckSuite } from './github.types';
import { ChecksStatus, FailedCheck } from './github.types';
import { GitHub } from '../../helpers/constants';
import { isEmpty } from '../../helpers/utils';

// NOTE: every check of a commit counts, required or not: any still going is pending, then any that did not pass is failed
export function toChecks(
  contexts: GitHubCheckContext[],
  suites: GitHubCheckSuite[],
): Pick<PullRequestChecks, 'status' | 'failed'> {
  const current: GitHubCheckContext[] = contexts.filter((context) => !isReplaced(context, suites));
  const latest: GitHubCheckContext[] = latestOf(current);
  // NOTE: a suite still going may add checks (a job that needs another), so its listed ones are not all
  const pending: boolean = suites.some(isSuitePending) || latest.some(isPending);
  const failed: FailedCheck[] = [
    ...latest.filter((context) => !isPassed(context)).map(toFailedCheck),
    ...suites.filter((suite) => !isReplacedSuite(suite, suites)).flatMap(toFailedSuite),
  ];
  const status: ChecksStatus = toStatus(pending, failed, latest);
  const isRed: boolean = status === 'failed';
  const checks: Pick<PullRequestChecks, 'status' | 'failed'> = {
    status,
    failed: isRed ? failed.slice(0, GitHub.MAX_FAILED_CHECKS) : [],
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

// NOTE: a check may be in several workflow runs of a commit: the newest that did not skip it counts, so a later
// run that skips it (a label was added) hides no failure
function latestOf(contexts: GitHubCheckContext[]): GitHubCheckContext[] {
  const groups: Map<string, GitHubCheckContext[]> = Map.groupBy(contexts, keyOf);
  const latest: GitHubCheckContext[] = [...groups.values()].flatMap((group) => {
    const ran: GitHubCheckContext[] = group.filter((context) => !isSkipped(context));
    const candidates: GitHubCheckContext[] = isEmpty(ran) ? group : ran;
    const newest: number = Math.max(...candidates.map(orderOf));
    // NOTE: all of them: two jobs of one run may share a name, and each counts
    const kept: GitHubCheckContext[] = candidates.filter((context) => orderOf(context) === newest);

    return kept;
  });

  return latest;
}

// NOTE: a run cancelled for a newer one of its workflow stays cancelled for good; the newer one counts, unless it skipped
function isReplaced(context: GitHubCheckContext, suites: GitHubCheckSuite[]): boolean {
  const replaced: boolean =
    isCheckRun(context) &&
    context.conclusion === GitHub.CANCELLED &&
    hasNewerRun(context.checkSuite.workflowRun, suites);

  return replaced;
}

function isReplacedSuite(suite: GitHubCheckSuite, suites: GitHubCheckSuite[]): boolean {
  const replaced: boolean =
    suite.conclusion === GitHub.CANCELLED && hasNewerRun(suite.workflowRun, suites);

  return replaced;
}

function hasNewerRun(run: GitHubWorkflowRun | null, suites: GitHubCheckSuite[]): boolean {
  if (!run) return false;

  const newer: boolean = suites.some(
    ({ workflowRun: other, conclusion }) =>
      other !== null &&
      other.workflow.databaseId === run.workflow.databaseId &&
      other.event === run.event &&
      other.databaseId > run.databaseId &&
      conclusion !== GitHub.SKIPPED,
  );

  return newer;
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

// NOTE: by the workflow run, or by the check itself for another App. GitHub lists only the latest status of a name
function orderOf(context: GitHubCheckContext): number {
  if (!isCheckRun(context)) return 0;

  const order: number = context.checkSuite.workflowRun?.databaseId ?? context.databaseId;

  return order;
}

// NOTE: as GitHub shows it: workflow / job, or the name alone for a check no workflow ran
function nameOf(context: GitHubCheckContext): string {
  if (!isCheckRun(context)) return context.context;

  const workflow: string | undefined = context.checkSuite.workflowRun?.workflow.name;
  const name: string = workflow ? `${workflow} / ${context.name}` : context.name;

  return name;
}

// NOTE: the repository's CI names it, and it goes into the agent's task: one line, of a limited length
function toName(name: string): string {
  const line: string = name.replace(/\s+/g, ' ').slice(0, GitHub.MAX_CHECK_NAME);

  return line;
}

function toFailedCheck(context: GitHubCheckContext): FailedCheck {
  const url: string | null = isCheckRun(context) ? context.detailsUrl : context.targetUrl;
  const failed: FailedCheck = { name: toName(nameOf(context)), ...(url && { url }) };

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

  const failed: FailedCheck[] = [{ name: toName(workflowRun.workflow.name), url: workflowRun.url }];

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
