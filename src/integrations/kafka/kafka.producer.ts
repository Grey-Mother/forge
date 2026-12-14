import { ShutdownPriorities, Kafka } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import { env } from '../../helpers/env';
import * as KafkaJS from 'kafkajs';
import os from 'os';

export class KafkaProducer {
  private readonly producer: KafkaJS.Producer;
  private readonly admin: KafkaJS.Admin;
  readonly shutdownPriority: number = ShutdownPriorities.KAFKA;

  constructor() {
    const { producer, admin } = this.getProducerAndAdmin();

    this.producer = producer;
    this.admin = admin;
  }

  async connect(): Promise<void> {
    try {
      await this.admin.connect();
      // NOTE: throws when the topic does not exist
      await this.admin.fetchTopicMetadata({
        topics: [env.KAFKA_STATION_REQUESTED_TOPIC],
      });

      await this.producer.connect();

      logger.info(`Initialized '${env.APP_NAME}' Kafka producer...`);
    } catch (e) {
      logger.error(
        { err: e },
        `Encountered an unexpected error initializing '${env.APP_NAME}' producer...`,
      );

      throw e;
    }
  }

  async close(): Promise<void> {
    if (this.producer) {
      logger.info(`Shutting down '${env.APP_NAME}' Kafka producer...`);

      await this.producer.disconnect();
    }

    if (this.admin) {
      logger.info(`Shutting down '${env.APP_NAME}' Kafka admin...`);

      await this.admin.disconnect();
    }
  }

  async send(record: KafkaJS.ProducerRecord): Promise<KafkaJS.RecordMetadata[]> {
    const metadata: KafkaJS.RecordMetadata[] = await this.producer.send(record);

    return metadata;
  }

  async sendBatch(batch: KafkaJS.ProducerBatch): Promise<KafkaJS.RecordMetadata[]> {
    const metadata: KafkaJS.RecordMetadata[] = await this.producer.sendBatch(batch);

    return metadata;
  }

  private getProducerAndAdmin(): { producer: KafkaJS.Producer; admin: KafkaJS.Admin } {
    // NOTE: the pod's hash suffix (e.g. "82w52"); split always returns a part, so ?? never applies
    const podSuffix: string = os.hostname().split(Kafka.HOSTNAME_SEPARATOR).at(-1) ?? '';
    const clientId: string = `${env.APP_NAME}${Kafka.HOSTNAME_SEPARATOR}${podSuffix}`;
    const kafka: KafkaJS.Kafka = new KafkaJS.Kafka({
      clientId,
      brokers: env.KAFKA_HOST.split(Kafka.BROKER_SEPARATOR),
      logLevel: KafkaJS.logLevel.INFO,
    });

    return {
      // NOTE: the boot check guards the topic; a send must not recreate it
      producer: kafka.producer({ allowAutoTopicCreation: false, retry: Kafka.PRODUCER_RETRY }),
      admin: kafka.admin(),
    };
  }
}
