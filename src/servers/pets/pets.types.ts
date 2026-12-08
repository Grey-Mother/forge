import { z } from 'zod';

// Do not use ZodObject as a type here, so petSchema keeps its full inferred type
export const petSchema = z
  .object({
    id: z.string(),
    name: z.string().min(1),
    type: z.string().min(1),
    breed: z.string().min(1).optional(),
    age: z.number().int().nonnegative().optional(),
    created: z.number(),
    modified: z.number(),
  })
  .strict();

export type Pet = z.infer<typeof petSchema>;

export const createPetSchema = petSchema.pick({ name: true, type: true, breed: true, age: true });

export type CreatePetInput = z.infer<typeof createPetSchema>;
