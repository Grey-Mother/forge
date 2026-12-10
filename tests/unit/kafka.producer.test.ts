import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { logger } from '../../src/helpers/logger';
import { vi } from 'vitest';

const topic: string = 'forge.station.requested';

const admin = { connect: vi.fn(), fetchTopicMetadata: vi.fn(), disconnect: vi.fn() };
const producer = { connect: vi.fn(), disconnect: vi.fn() };
const createProducer = vi.fn();

// function, not an arrow: the producer calls it with `new`.
vi.mock('kafkajs', () => ({
  Kafka: vi.fn(function () {
    return { admin: () => admin, producer: createProducer };
  }),
  logLevel: { INFO: 4 },
}));
// env.ts hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/env', () => ({
  env: {
    APP_NAME: 'forge',
    KAFKA_HOST: 'localhost:9092',
    KAFKA_STATION_REQUESTED_TOPIC: 'forge.station.requested',
  },
}));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('KafkaProducer', function () {
  let kafkaProducer: KafkaProducer;

  beforeEach(function () {
    vi.resetAllMocks();
    createProducer.mockReturnValue(producer);

    kafkaProducer = new KafkaProducer();
  });

  it('should create a producer that cannot auto-create topics and retries a send briefly', function () {
    expect(createProducer).toHaveBeenCalledWith({
      allowAutoTopicCreation: false,
      retry: { retries: 3, maxRetryTime: 1_000 },
    });
  });

  describe('When connecting', function () {
    it('should connect once the station.requested topic exists', async function () {
      await kafkaProducer.connect();

      expect(admin.fetchTopicMetadata).toHaveBeenCalledWith({ topics: [topic] });
      expect(producer.connect).toHaveBeenCalledTimes(1);
    });

    it('should fail without connecting the producer when the topic is missing', async function () {
      const err: Error = new Error('This server does not host this topic-partition');
      admin.fetchTopicMetadata.mockRejectedValue(err);

      await expect(kafkaProducer.connect()).rejects.toBe(err);

      expect(producer.connect).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith({ err }, expect.any(String));
    });

    it('should fail when the broker cannot be reached', async function () {
      const err: Error = new Error('Connection timeout');
      admin.connect.mockRejectedValue(err);

      await expect(kafkaProducer.connect()).rejects.toBe(err);

      expect(producer.connect).not.toHaveBeenCalled();
    });
  });

  describe('When closing', function () {
    it('should disconnect the producer and the admin', async function () {
      await kafkaProducer.close();

      expect(producer.disconnect).toHaveBeenCalledTimes(1);
      expect(admin.disconnect).toHaveBeenCalledTimes(1);
    });
  });
});
