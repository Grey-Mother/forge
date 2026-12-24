import {
  BadRequestError,
  ForbiddenError,
  ConflictError,
  NotFoundError,
} from '../../helpers/errors';
import { ROLE_PERMISSIONS, CreateUserInput, UpdateUserInput, UpdateMeInput } from './users.types';
import { AiCredentialsService } from '../ai-credentials/ai-credentials.service';
import { isUniqueViolation } from '../../integrations/postgres/postgres.errors';
import { isDisplayName, isEmpty, isSent, can } from '../../helpers/utils';
import { AiCredential } from '../ai-credentials/ai-credentials.types';
import { UserList, UserPage, Actor, User, Me } from './users.types';
import { Pagination } from '../../middlewares/paginate';
import { logger } from '../../helpers/logger';
import { UsersModel } from './users.model';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class UsersService {
  constructor(
    private readonly usersModel: UsersModel,
    private readonly aiCredentialsService: AiCredentialsService,
  ) {}

  getMe(ctx: Context): Me {
    const me: Me = this.toMe(ctx.state.user);

    return me;
  }

  async updateMe(ctx: Context, { nickname }: UpdateMeInput): Promise<Me> {
    if (env.AUTH_DISABLED)
      throw new ConflictError('Sign-in is off: AUTH_DISABLED is true, so there is nobody to name');

    // NOTE: no role guards this change, so without it a read token could write
    if (ctx.state.token) throw new ForbiddenError('Change your name in the UI, not with a token');

    if (isSent(nickname) && !isDisplayName(nickname))
      throw new BadRequestError('A nickname needs visible characters, and no @ or line breaks');

    const { id }: Actor = ctx.state.user;
    const user: User | undefined = await this.usersModel.setNickname(id, nickname);

    if (!user) throw this.notFound(id);

    const me: Me = this.toMe(user);

    return me;
  }

  async list(ctx: Context): Promise<UserList> {
    const pagination: Pagination = ctx.state.pagination;
    const { page, limit }: Pagination = pagination;
    const { data, total }: UserPage = await this.usersModel.list(pagination);
    const isAdmin: boolean = can(ctx.state.user, 'users:manage');
    const people: User[] = isAdmin ? await this.withAiCredentials(data) : data;
    const list: UserList = { metadata: { limit, page, total }, data: people };

    return list;
  }

  async invite(ctx: Context, input: CreateUserInput): Promise<User> {
    const user: User = await this.createInvited(ctx, input);

    logger.info({ context: ctx.context, invited: user.id, role: user.role }, 'Invited a person');

    return user;
  }

  async update(ctx: Context, input: UpdateUserInput): Promise<User> {
    const userId: string = ctx.params.id;
    const previous: User = await this.getById(userId);

    this.checkChangeable(ctx.state.user, previous);

    const user: User | undefined = await this.usersModel.update(userId, input);

    if (!user) throw this.notFound(userId);

    logger.info(
      {
        context: ctx.context,
        changed: userId,
        role_from: previous.role,
        role_to: user.role,
        status_from: previous.status,
        status_to: user.status,
      },
      "Changed a person's access",
    );

    return user;
  }

  private async withAiCredentials(people: User[]): Promise<User[]> {
    const userIds: string[] = people.map(({ id }) => id);
    const credentials: AiCredential[] = await this.aiCredentialsService.listOf(userIds);
    const users: User[] = people.map((user) => {
      const theirs: AiCredential[] = credentials.filter(({ user_id }) => user_id === user.id);
      const withTheirs: User = { ...user, ...(!isEmpty(theirs) && { ai_credentials: theirs }) };

      return withTheirs;
    });

    return users;
  }

  private toMe({ id, email, name, nickname, role }: Actor): Me {
    const me: Me = {
      id,
      email,
      ...(name && { name }),
      ...(nickname && { nickname }),
      role,
      permissions: ROLE_PERMISSIONS[role],
    };

    return me;
  }

  private async createInvited(ctx: Context, input: CreateUserInput): Promise<User> {
    try {
      const { email }: Actor = ctx.state.user;
      const user: User = await this.usersModel.invite(input, email);

      return user;
    } catch (err: unknown) {
      const isTaken: boolean = isUniqueViolation(err);

      if (isTaken) throw new ConflictError('A person with this email was already invited');

      throw err;
    }
  }

  private async getById(userId: string): Promise<User> {
    const user: User | undefined = await this.usersModel.getById(userId);

    if (!user) throw this.notFound(userId);

    return user;
  }

  private notFound(userId: string): NotFoundError {
    const error: NotFoundError = new NotFoundError(`User '${userId}' does not exist`);

    return error;
  }

  // NOTE: so an admin cannot lock themselves out, and nobody lowers an admin the next sign-in would raise again
  private checkChangeable(actor: Actor, { id, email }: User): void {
    if (id === actor.id) throw new ConflictError('You cannot change your own access');

    if (env.ADMIN_EMAILS.includes(email))
      throw new ConflictError(
        `'${email}' is an admin by ADMIN_EMAILS: take them off that list first, then change them here`,
      );
  }
}
