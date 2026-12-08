import { CreatePetInput } from '../../src/servers/pets/pets.types';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import API from '../utils/api';

describe('POST /v1/pets', function () {
  const petInput: CreatePetInput = { name: 'Buddy', type: 'Dog' };

  let headers: Record<string, string>;

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid() };
  });

  describe('2xx', function () {
    it.each([
      { name: 'only the required fields', request: petInput },
      { name: 'every field', request: { ...petInput, breed: 'Beagle', age: 0 } },
    ])('should create a pet with $name and return 201', async function ({ request }) {
      const { status, data: body } = await API.createPet(request, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CREATED,
        body: {
          ...request,
          id: expect.any(String),
          created: expect.any(Number),
          modified: expect.any(Number),
        },
      });
    });
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'a body without the required fields',
        request: {},
        description: `["body should have required property 'name'","body should have required property 'type'"]`,
      },
      {
        name: 'an empty name',
        request: { ...petInput, name: '' },
        description: '["body/name should NOT be shorter than 1 characters"]',
      },
      {
        name: 'an empty type',
        request: { ...petInput, type: '' },
        description: '["body/type should NOT be shorter than 1 characters"]',
      },
      {
        name: 'an empty breed',
        request: { ...petInput, breed: '' },
        description: '["body/breed should NOT be shorter than 1 characters"]',
      },
      {
        name: 'a negative age',
        request: { ...petInput, age: -1 },
        description: '["body/age should be >= 0"]',
      },
      {
        name: 'a fractional age',
        request: { ...petInput, age: 1.5 },
        description: '["body/age should be integer"]',
      },
      {
        name: 'a name that is not a string',
        request: { ...petInput, name: 1 },
        description: '["body/name should be string"]',
      },
      {
        name: 'an unsupported field',
        request: { ...petInput, unsupported_field: 'hi' },
        description: `["body should NOT have additional properties 'unsupported_field'"]`,
      },
    ])('should reject $name with 400', async function ({ request, description }) {
      const { status, data: body } = await API.createPet(request, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });

    it('should reject a missing X-Request-Id with 400', async function () {
      const { status, data: body } = await API.createPet(petInput);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["headers should have required property 'x-request-id'"]` },
      });
    });
  });
});

describe('GET /v1/pets/:id', function () {
  let headers: Record<string, string>;

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid() };
  });

  describe('2xx', function () {
    it.each([
      { name: 'only the required fields', request: { name: 'Buddy', type: 'Dog' } },
      { name: 'every field', request: { name: 'Buddy', type: 'Dog', breed: 'Beagle', age: 3 } },
    ])('should return the created pet with $name', async function ({ request }) {
      const { data: created } = await API.createPet(request, headers);

      const { status, data: body } = await API.getPetById(created.id, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: created });
    });
  });

  describe('4xx', function () {
    it('should return 404 for a pet that does not exist', async function () {
      const petId: string = uuid();

      const { status, data: body } = await API.getPetById(petId, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Pet '${petId}' does not exist` },
      });
    });

    it('should reject a non-uuid id with 400', async function () {
      const { status, data: body } = await API.getPetById('__not_a_uuid__', headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/id should match format \\"uuid\\""]' },
      });
    });

    it('should reject a missing X-Request-Id with 400', async function () {
      const { status, data: body } = await API.getPetById(uuid());

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["headers should have required property 'x-request-id'"]` },
      });
    });
  });
});
