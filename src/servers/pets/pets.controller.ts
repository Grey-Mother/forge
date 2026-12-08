import HttpStatusCodes from 'http-status-codes';
import { createPetSchema } from './pets.types';
import { PetsService } from './pets.service';
import { Context } from 'koa';

export class PetsController {
  constructor(private readonly petsService: PetsService) {}

  async createPet(ctx: Context): Promise<void> {
    const input = createPetSchema.parse(ctx.request.body);

    ctx.body = await this.petsService.createPet(ctx, input);
    ctx.status = HttpStatusCodes.CREATED;
  }

  getPetById(ctx: Context): void {
    ctx.body = ctx.state.pet;
    ctx.status = HttpStatusCodes.OK;
  }
}
