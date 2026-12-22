import { createUserSchema, updateUserSchema, updateMeSchema } from './users.types';
import { CreateUserInput, UpdateUserInput, UpdateMeInput } from './users.types';
import HttpStatusCodes from 'http-status-codes';
import { UsersService } from './users.service';
import { Context } from 'koa';

export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  getMe(ctx: Context): void {
    ctx.body = this.usersService.getMe(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async updateMe(ctx: Context): Promise<void> {
    const input: UpdateMeInput = updateMeSchema.parse(ctx.request.body);

    ctx.body = await this.usersService.updateMe(ctx, input);
    ctx.status = HttpStatusCodes.OK;
  }

  async listUsers(ctx: Context): Promise<void> {
    ctx.body = await this.usersService.list(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async inviteUser(ctx: Context): Promise<void> {
    const input: CreateUserInput = createUserSchema.parse(ctx.request.body);

    ctx.body = await this.usersService.invite(ctx, input);
    ctx.status = HttpStatusCodes.CREATED;
  }

  async updateUser(ctx: Context): Promise<void> {
    const input: UpdateUserInput = updateUserSchema.parse(ctx.request.body);

    ctx.body = await this.usersService.update(ctx, input);
    ctx.status = HttpStatusCodes.OK;
  }
}
