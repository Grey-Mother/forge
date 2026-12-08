import { PetsModel } from '../servers/pets/pets.model';
import { Pet } from '../servers/pets/pets.types';
import { NotFoundError } from '../helpers/errors';
import { Context, Middleware, Next } from 'koa';

declare module 'koa' {
  interface DefaultState {
    pet: Pet;
  }
}

export default function petById(petsModel: PetsModel): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    const petId: string = ctx.params.id;
    const pet: Pet | undefined = await petsModel.getById(petId);

    if (!pet) throw new NotFoundError(`Pet '${petId}' does not exist`);

    // Attach pet ID to the context for better debugging
    ctx.context.pet_id = petId;
    ctx.state.pet = pet;

    await next();
  };
}
