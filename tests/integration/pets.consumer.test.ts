import { Pet } from '../../src/servers/pets/pets.types';
import { waitForKafkaMessage } from '../utils/utils';
import { Kafka, Producer } from 'kafkajs';
import { randomUUID } from 'crypto';
import { config } from 'dotenv';

config({ path: `.env`, quiet: true });

describe('When consuming pet message from pets topic', () => {
  let pet: Pet;
  let kafkaProducer: Producer;
  let petPassthroughPredicate: (message: string | undefined) => boolean;

  beforeAll(async () => {
    const kafka = new Kafka({ brokers: process.env.KAFKA_HOST!.split(',') });
    kafkaProducer = kafka.producer();

    await kafkaProducer.connect();
  });

  beforeEach(() => {
    const now: number = Date.now();

    pet = {
      id: randomUUID(),
      name: `__name__`,
      type: '__type__',
      breed: '__breed__',
      age: 5,
      created: now,
      modified: now,
    };

    petPassthroughPredicate = (message: string | undefined) => !!message?.includes(pet.id);
  });

  afterAll(async () => {
    await kafkaProducer.disconnect();
  });

  it('should passthrough the pet message to pet.passthrough Kafka topic', async function () {
    await kafkaProducer.send({
      topic: process.env.KAFKA_PETS_TOPIC!,
      messages: [
        {
          key: pet.id,
          value: JSON.stringify(pet),
        },
      ],
    });

    const petPassthrough: any = await waitForKafkaMessage({
      predicate: petPassthroughPredicate,
      topic: process.env.KAFKA_PETS_PASSTHROUGH_TOPIC!,
    });

    expect(petPassthrough).toBeDefined();
    expect(petPassthrough).toEqual(pet);
  }, 30_000);
});
