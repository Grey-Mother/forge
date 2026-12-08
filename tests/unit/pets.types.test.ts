import { createPetSchema } from '../../src/servers/pets/pets.types';

const valid = { name: 'Rex', type: 'dog' };

describe('createPetSchema', function () {
  it('should keep age 0 as a real value rather than treating it as absent', function () {
    expect(createPetSchema.parse({ ...valid, age: 0 })).toEqual({ ...valid, age: 0 });
  });

  it('should omit optional fields only when they are absent', function () {
    expect(createPetSchema.parse(valid)).toEqual(valid);
  });

  it.each([
    ['empty name', { ...valid, name: '' }],
    ['empty type', { ...valid, type: '' }],
    ['empty breed', { ...valid, breed: '' }],
    ['negative age', { ...valid, age: -1 }],
    ['fractional age', { ...valid, age: 1.5 }],
  ])('should reject %s', function (_label, input) {
    expect(createPetSchema.safeParse(input).success).toBe(false);
  });
});
