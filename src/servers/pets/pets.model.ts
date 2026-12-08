import { PetRow, Postgres } from '../../integrations/postgres/postgres.types';
import { pets } from '../../integrations/postgres/postgres.definitions';
import { logger } from '../../helpers/logger';
import * as Types from '../pets/pets.types';
import { eq } from 'drizzle-orm';
import { Context } from 'koa';

export class PetsModel {
  constructor(private readonly db: Postgres) {}

  async upsert(ctx: Context, pet: Types.Pet): Promise<void> {
    const { id, created: _created, ...changes } = pet;

    logger.debug({ ctx: ctx.context }, `Storing pet ID '${id}' in Postgres`);

    await this.db.insert(pets).values(pet).onConflictDoUpdate({ target: pets.id, set: changes });
  }

  async getById(petId: string): Promise<Types.Pet | undefined> {
    const [row]: PetRow[] = await this.db.select().from(pets).where(eq(pets.id, petId));

    if (!row) return;

    // NOTE: empty columns come back as null; a pet omits them instead
    const { breed, age, ...required } = row;
    const pet: Types.Pet = Types.petSchema.parse({
      ...required,
      ...(breed !== null && { breed }),
      ...(age !== null && { age }),
    });

    return pet;
  }
}
