import { GitHubApps } from '../../integrations/github/github.apps';
import { OrganizationList } from './organizations.types';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class OrganizationsController {
  constructor(private readonly github: GitHubApps) {}

  // NOTE: logins only: nothing of an App's settings leaves forge
  listOrganizations(ctx: Context): void {
    const list: OrganizationList = { data: this.github.list() };

    ctx.body = list;
    ctx.status = HttpStatusCodes.OK;
  }
}
