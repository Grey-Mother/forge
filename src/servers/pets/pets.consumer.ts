import { EachMessageConsumer } from '../../integrations/kafka/kafka.consumer';
import { EachMessagePayload, KafkaMessage, Producer } from 'kafkajs';
import { Common } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import * as Utils from '../../helpers/utils';
import { env } from '../../helpers/env';
import {
  observeMsgSizeHistogram,
  incEventsCounter,
  startEventTimer,
  EndFn,
} from '../../helpers/custom-metrics';

export class PetsConsumer {
  private readonly consumer: EachMessageConsumer;
  readonly shutdownPriority: number = 1;

  constructor({ groupId }: { groupId?: string } = {}) {
    this.consumer = new EachMessageConsumer({
      name: Common.CONSUMER_NAMES.PETS,
      topics: [env.KAFKA_PETS_TOPIC],
      processor: (p: EachMessagePayload, producer: Producer) => this.handleMessage(p, producer),
      groupId,
    });

    logger.info(`${this.consumer.getName()} Kafka consumer initialized`);
  }

  private async handleMessage(payload: EachMessagePayload, _producer: Producer): Promise<void> {
    const ctx: Utils.KafkaContext = Utils.getKafkaContext(this.consumer.getName(), payload);

    const end: EndFn = startEventTimer(ctx);
    const interval: NodeJS.Timeout = Utils.setHeartbeatInterval(ctx, payload);

    this.recordMetrics(ctx, payload.message);

    try {
      logger.debug(ctx, 'Kafka message received');

      await this.handleMessageByTopic(ctx, payload, _producer);
    } catch (err) {
      logger.error({ ctx, err }, 'Error processing event'); // If you want the message to be retried, throw the error;
    } finally {
      end();

      if (interval) clearInterval(interval);
    }
  }

  private async handleMessageByTopic(
    ctx: Utils.KafkaContext,
    payload: EachMessagePayload,
    _producer: Producer,
  ): Promise<void> {
    switch (ctx.topic) {
      case env.KAFKA_PETS_TOPIC:
        await this.doSomething(ctx, payload, _producer);
        break;

      default:
        logger.warn({ ctx }, 'No handler configured for this topic, skipping;');
        break;
    }
  }

  async doSomething(
    ctx: Utils.KafkaContext,
    payload: EachMessagePayload,
    _producer: Producer,
  ): Promise<void> {
    const pet: unknown = Utils.KafkaSafeParse(ctx, payload.message);

    if (!pet) {
      logger.warn({ ctx }, 'Pet is not eligible for processing, skipping;');
      return;
    }

    // Remember to enrich the context based on the message, then implement your logic here...

    await _producer.send({
      topic: env.KAFKA_PETS_PASSTHROUGH_TOPIC,
      messages: [
        {
          key: payload.message.key?.toString(),
          headers: payload.message.headers,
          value: JSON.stringify(pet),
        },
      ],
    });
  }

  private recordMetrics(ctx: Utils.KafkaContext, message: KafkaMessage): void {
    const { topic, consumer_name } = ctx;

    incEventsCounter(consumer_name, topic);
    observeMsgSizeHistogram(consumer_name, topic, message.value?.length ?? 0);
  }

  async runConsumer(): Promise<void> {
    await this.consumer.run();
  }

  async close(): Promise<void> {
    await this.consumer.shutdown();
  }
}
