import { generateKeyPairSync, KeyObject } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { GitHubApps } from '../../src/integrations/github/github.apps';
import { GitHubClient } from '../../src/integrations/github/github.client';
import { tmpdir } from 'os';
import { join } from 'path';
import { vi } from 'vitest';

const env: Record<string, string | number | undefined> = vi.hoisted(() => ({
  GITHUB_API_URL: 'https://api.github.com',
  HTTP_TIMEOUT: 5_000,
  GITHUB_ORG: 'Grey-Mother',
  GITHUB_APP_ID: '1234',
  GITHUB_APP_PRIVATE_KEY: '',
  GITHUB_WEBHOOK_SECRET: undefined,
  GITHUB_APPS_DIR: undefined,
}));

// NOTE: env.ts hard-exits when a var is missing (no .env in CI)
vi.mock('../../src/helpers/env', () => ({ env }));

describe('GitHubApps', function () {
  let privateKey: string;

  // NOTE: a folder as the chart mounts it: one folder per organization, each with its Secret's keys as files
  function appsDir(apps: Record<string, Record<string, string>>): string {
    const dir: string = mkdtempSync(join(tmpdir(), 'github-apps-'));

    Object.entries(apps).forEach(([folder, files]): void => {
      mkdirSync(join(dir, folder));
      Object.entries(files).forEach(([file, content]): void => {
        writeFileSync(join(dir, folder, file), content);
      });
    });

    return dir;
  }

  function files(overrides: Record<string, string> = {}): Record<string, string> {
    const app: Record<string, string> = {
      'app-id': '1234\n',
      'private-key.pem': privateKey,
      ...overrides,
    };

    return app;
  }

  beforeAll(function () {
    const { privateKey: key }: Record<'privateKey', KeyObject> = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });

    privateKey = key.export({ type: 'pkcs8', format: 'pem' }).toString();
  });

  beforeEach(function () {
    env.GITHUB_ORG = 'Grey-Mother';
    env.GITHUB_APP_PRIVATE_KEY = privateKey;
    env.GITHUB_WEBHOOK_SECRET = undefined;
    env.GITHUB_APPS_DIR = undefined;
  });

  describe('When GITHUB_APPS_DIR is not set', function () {
    it('should be connected to GITHUB_ORG alone, with the one App of the settings', function () {
      env.GITHUB_WEBHOOK_SECRET = 'a-webhook-secret';

      const apps: GitHubApps = GitHubApps.load();

      expect(apps.defaultOrganization).toBe('grey-mother');
      expect(apps.list()).toEqual([{ login: 'grey-mother', name: 'Grey-Mother', default: true }]);
      expect(apps.webhookSecrets()).toEqual([
        { secret: 'a-webhook-secret', organizations: ['grey-mother'] },
      ]);
    });

    it('should have no webhook secret while GITHUB_WEBHOOK_SECRET is unset', function () {
      expect(GitHubApps.load().webhookSecrets()).toEqual([]);
    });

    it('should not start with a private key that is not one', function () {
      env.GITHUB_APP_PRIVATE_KEY = 'not-a-key';

      expect(() => GitHubApps.load()).toThrow();
    });
  });

  describe('When GITHUB_APPS_DIR is set', function () {
    it('should be connected to the organization of every folder, ordered by login', function () {
      env.GITHUB_ORG = 'grey-mother';
      env.GITHUB_APPS_DIR = appsDir({
        'second-org': files({ 'app-id': '5678', 'webhook-secret': 'the-second-secret\n' }),
        'grey-mother': files({ org: 'Grey-Mother\n', 'webhook-secret': 'a-webhook-secret' }),
      });

      const apps: GitHubApps = GitHubApps.load();

      expect(apps.list()).toEqual([
        { login: 'grey-mother', name: 'Grey-Mother', default: true },
        { login: 'second-org', name: 'second-org', default: false },
      ]);
      expect(apps.describe()).toBe('grey-mother, second-org');
      expect(apps.webhookSecrets()).toEqual([
        { secret: 'a-webhook-secret', organizations: ['grey-mother'] },
        { secret: 'the-second-secret', organizations: ['second-org'] },
      ]);
    });

    it('should not read the one App of the settings', function () {
      env.GITHUB_APP_PRIVATE_KEY = '';
      env.GITHUB_ORG = 'second-org';
      env.GITHUB_APPS_DIR = appsDir({ 'second-org': files() });

      expect(GitHubApps.load().list()).toEqual([
        { login: 'second-org', name: 'second-org', default: true },
      ]);
    });

    it('should list both organizations under one secret when they share an App', function () {
      const shared: Record<string, string> = files({ 'webhook-secret': 'a-webhook-secret' });

      env.GITHUB_ORG = 'grey-mother';
      env.GITHUB_APPS_DIR = appsDir({ 'grey-mother': shared, 'second-org': shared });

      expect(GitHubApps.load().webhookSecrets()).toEqual([
        { secret: 'a-webhook-secret', organizations: ['grey-mother', 'second-org'] },
      ]);
    });

    it('should skip what a mounted Secret keeps next to the folders', function () {
      const dir: string = appsDir({ 'grey-mother': files(), '..data': {} });

      writeFileSync(join(dir, 'README'), 'not a folder');
      env.GITHUB_APPS_DIR = dir;

      expect(GitHubApps.load().list()).toHaveLength(1);
    });

    it.each([
      {
        name: 'a folder without its private key',
        apps: (): Record<string, Record<string, string>> => ({
          'grey-mother': { 'app-id': '1234' },
        }),
        message: 'private-key.pem',
      },
      {
        name: 'a folder with an empty app-id',
        apps: (): Record<string, Record<string, string>> => ({
          'grey-mother': files({ 'app-id': '\n' }),
        }),
        message: 'app-id',
      },
      {
        name: 'a private key that is not one',
        apps: (): Record<string, Record<string, string>> => ({
          'grey-mother': files({ 'private-key.pem': 'not-a-key' }),
        }),
        message: '',
      },
      {
        name: 'a folder that holds the App of another organization',
        apps: (): Record<string, Record<string, string>> => ({
          'grey-mother': files({ org: 'second-org' }),
        }),
        message: "holds the GitHub App of 'second-org', not of 'grey-mother'",
      },
      {
        name: 'a folder whose name is not a login',
        apps: (): Record<string, Record<string, string>> => ({
          'grey-mother': files(),
          grey_mother: files(),
        }),
        message: 'is not named by a GitHub login',
      },
      {
        name: 'no folder at all',
        apps: (): Record<string, Record<string, string>> => ({}),
        message: "has no organization's folder",
      },
      {
        name: 'a default organization that has no folder',
        apps: (): Record<string, Record<string, string>> => ({ 'second-org': files() }),
        message:
          "GITHUB_ORG is 'Grey-Mother', which is not an organization forge has a GitHub App for: second-org",
      },
    ])('should not start with $name', function ({ apps, message }) {
      env.GITHUB_APPS_DIR = appsDir(apps());

      expect(() => GitHubApps.load()).toThrow(message);
    });

    it('should not start when the folder itself is missing', function () {
      env.GITHUB_APPS_DIR = join(tmpdir(), 'no-such-github-apps');

      expect(() => GitHubApps.load()).toThrow();
    });
  });

  describe('When finding the App of a repository', function () {
    let apps: GitHubApps;

    beforeEach(function () {
      apps = new GitHubApps(
        [
          { name: 'Grey-Mother', appId: '1234', privateKey },
          { name: 'second-org', appId: '5678', privateKey },
        ],
        'grey-mother',
      );
    });

    it("should give each organization its own client, whatever the letters of the repository's owner", function () {
      const first: GitHubClient = apps.of('Grey-Mother/forge');

      expect(apps.of('grey-mother/agent')).toBe(first);
      expect(apps.of('GREY-MOTHER/forge')).toBe(first);
      expect(apps.of('second-org/forge')).not.toBe(first);
    });

    it('should throw for a repository of an organization forge has no App for', function () {
      expect(() => apps.of('acme/forge')).toThrow(
        "forge has no GitHub App for the organization 'acme'",
      );
    });

    it('should know its organizations in any letters', function () {
      expect(apps.has('SECOND-ORG')).toBe(true);
      expect(apps.has('acme')).toBe(false);
    });

    it('should refuse an organization listed twice', function () {
      const twice = (): GitHubApps =>
        new GitHubApps(
          [
            { name: 'Grey-Mother', appId: '1234', privateKey },
            { name: 'grey-mother', appId: '5678', privateKey },
          ],
          'grey-mother',
        );

      expect(twice).toThrow('An organization has more than one GitHub App');
    });
  });
});
