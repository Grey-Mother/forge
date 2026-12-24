import { GitHubAppSettings, WebhookSecret, Organization } from './github.types';
import { ownerOf, toLogin, isSent } from '../../helpers/utils';
import { Common, GitHub } from '../../helpers/constants';
import { readFileSync, readdirSync, statSync } from 'fs';
import { GitHubClient } from './github.client';
import { env } from '../../helpers/env';
import { join } from 'path';

interface ConnectedApp {
  settings: GitHubAppSettings;
  client: GitHubClient;
}

// NOTE: the GitHub App of every organization forge is connected to, by the organization's login in lower case
export class GitHubApps {
  readonly defaultOrganization: string;
  private readonly apps: Map<string, ConnectedApp>;

  // NOTE: throws on a key that is not one, an organization listed twice, or a default that is not listed
  constructor(settings: GitHubAppSettings[], defaultOrganization: string) {
    const entries: [string, ConnectedApp][] = settings.map((app) => [
      toLogin(app.name),
      { settings: app, client: new GitHubClient(app) },
    ]);

    this.apps = new Map(entries);
    this.defaultOrganization = toLogin(defaultOrganization);

    if (this.apps.size < settings.length)
      throw new Error('An organization has more than one GitHub App: each takes one');

    if (!this.apps.has(this.defaultOrganization))
      throw new Error(
        `GITHUB_ORG is '${defaultOrganization}', which is not an organization forge has a GitHub App for: ${this.describe()}`,
      );
  }

  // NOTE: a folder per organization under GITHUB_APPS_DIR when that is set, else the one App of GITHUB_APP_ID for GITHUB_ORG
  static load(): GitHubApps {
    const dir: string | undefined = env.GITHUB_APPS_DIR;
    const settings: GitHubAppSettings[] = dir ? readApps(dir) : [readEnvApp()];
    const apps: GitHubApps = new GitHubApps(settings, env.GITHUB_ORG);

    return apps;
  }

  has(organization: string): boolean {
    const connected: boolean = this.apps.has(toLogin(organization));

    return connected;
  }

  // NOTE: ordered by login, so the answer never depends on how a folder was listed
  list(): Organization[] {
    const organizations: Organization[] = [...this.apps]
      .map(([login, { settings }]) => ({
        login,
        name: settings.name,
        default: login === this.defaultOrganization,
      }))
      .sort((first, second) => first.login.localeCompare(second.login));

    return organizations;
  }

  // NOTE: the organizations' logins in one text, for what forge tells a person
  describe(): string {
    const logins: string = [...this.apps.keys()].sort().join(GitHub.ORGANIZATION_SEPARATOR);

    return logins;
  }

  // NOTE: the client of the organization that owns the repository; throws for one forge has no App for
  of(repository: string): GitHubClient {
    const owner: string = ownerOf(repository);
    const app: ConnectedApp | undefined = this.apps.get(owner);

    if (!app) throw new Error(`forge has no GitHub App for the organization '${owner}'`);

    return app.client;
  }

  // NOTE: one entry per secret: an App installed on two organizations signs for both with one
  webhookSecrets(): WebhookSecret[] {
    const bySecret: Map<string, string[]> = new Map();

    for (const [login, { settings }] of this.apps) {
      const secret: string | undefined = settings.webhookSecret;

      if (secret) bySecret.set(secret, [...(bySecret.get(secret) ?? []), login]);
    }

    const secrets: WebhookSecret[] = [...bySecret].map(([secret, organizations]) => ({
      secret,
      organizations,
    }));

    return secrets;
  }
}

// NOTE: unset or empty, the App has no webhook secret and the hook takes none of its deliveries
function readEnvApp(): GitHubAppSettings {
  const webhookSecret: string | undefined = env.GITHUB_WEBHOOK_SECRET;
  const app: GitHubAppSettings = {
    name: env.GITHUB_ORG,
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    ...(webhookSecret && { webhookSecret }),
  };

  return app;
}

// NOTE: the folders only: a mounted Secret keeps its own bookkeeping next to them, under names that start with a dot
function readApps(dir: string): GitHubAppSettings[] {
  const folders: string[] = readdirSync(dir).filter((name) => isAppFolder(dir, name));
  const apps: GitHubAppSettings[] = folders.sort().map((folder) => readApp(dir, folder));

  if (!apps.length) throw new Error(`GITHUB_APPS_DIR '${dir}' has no organization's folder`);

  return apps;
}

function isAppFolder(dir: string, name: string): boolean {
  const isFolder: boolean = !name.startsWith('.') && statSync(join(dir, name)).isDirectory();

  return isFolder;
}

// NOTE: the folder is named by the login; its org file, when there, is how GitHub spells it
function readApp(dir: string, folder: string): GitHubAppSettings {
  const path: string = join(dir, folder);

  if (!GitHub.LOGIN.test(folder))
    throw new Error(`'${path}' is not named by a GitHub login: letters, digits and dashes`);

  const name: string = readOptional(path, GitHub.APP_FILES.ORG) ?? folder;

  if (toLogin(name) !== toLogin(folder))
    throw new Error(`'${path}' holds the GitHub App of '${name}', not of '${folder}'`);

  const webhookSecret: string | undefined = readOptional(path, GitHub.APP_FILES.WEBHOOK_SECRET);
  const app: GitHubAppSettings = {
    name,
    appId: readRequired(path, GitHub.APP_FILES.APP_ID),
    privateKey: readRequired(path, GitHub.APP_FILES.PRIVATE_KEY),
    ...(webhookSecret && { webhookSecret }),
  };

  return app;
}

function readRequired(path: string, file: string): string {
  const value: string | undefined = readOptional(path, file);

  if (!value) throw new Error(`'${join(path, file)}' is missing or empty`);

  return value;
}

// NOTE: trimmed, as a Secret made from a file ends with a line break; undefined when missing or empty
function readOptional(path: string, file: string): string | undefined {
  try {
    const text: string = readFileSync(join(path, file), GitHub.FILE_ENCODING).trim();
    const value: string | undefined = isSent(text) ? text : undefined;

    return value;
  } catch (err) {
    if (isMissing(err)) return undefined;

    throw err;
  }
}

function isMissing(err: unknown): boolean {
  const missing: boolean = err instanceof Error && 'code' in err && err.code === Common.ENOENT;

  return missing;
}
