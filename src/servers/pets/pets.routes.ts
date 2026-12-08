import { validate } from '../../middlewares/swagger';
import { PetsController } from './pets.controller';
import PetById from '../../middlewares/pet-by-id';
import { PetsService } from './pets.service';
import { Context, Middleware } from 'koa';
import { PetsModel } from './pets.model';
import Router from '@koa/router';

export function petsRouter(petsModel: PetsModel): Middleware {
  const router = new Router({ prefix: '/v1/pets' });
  const petsService: PetsService = new PetsService(petsModel);
  const petsController: PetsController = new PetsController(petsService);
  const petById: Middleware = PetById(petsModel);

  router.post('/', validate, (ctx: Context): Promise<void> => petsController.createPet(ctx));

  router.get('/:id', validate, petById, async (ctx: Context): Promise<void> =>
    petsController.getPetById(ctx),
  );

  return router.routes() as Middleware;
}
