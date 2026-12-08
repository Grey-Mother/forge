import { CreatePetInput, Pet } from './pets.types';
import { randomUUID as uuid } from 'crypto';
import { PetsModel } from './pets.model';
import { Context } from 'koa';

export class PetsService {
  constructor(private readonly petsModel: PetsModel) {}

  async createPet(ctx: Context, input: CreatePetInput): Promise<Pet> {
    const now: number = Date.now();
    const pet: Pet = {
      id: uuid(),
      name: input.name,
      type: input.type,
      ...(input.breed !== undefined && { breed: input.breed }),
      ...(input.age !== undefined && { age: input.age }),
      created: now,
      modified: now,
    };

    await this.petsModel.upsert(ctx, pet);

    return pet;
  }
}
