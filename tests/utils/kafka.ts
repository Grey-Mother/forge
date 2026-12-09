import { StationRequested } from '../../src/servers/tickets/tickets.types';
import { Admin, Consumer, Kafka, logLevel } from 'kafkajs';
import { randomUUID } from 'crypto';
import dotenv from 'dotenv';
import { vi } from 'vitest';

dotenv.config({ path: `.env`, quiet: true });

const WAIT_TIMEOUT: number = 20_000;

/**
 * Reads every station.requested event from the start of the topic, in a consumer group of its
 * own, so no event is missed while the group joins. Tests pick theirs by ticket_id.
 */
class StationRequestedListener {
  private readonly topic: string = process.env.KAFKA_STATION_REQUESTED_TOPIC as string;
  private readonly events: StationRequested[] = [];
  // The offset of the last message read, per partition.
  private readonly read: Map<number, number> = new Map();
  private consumer?: Consumer;
  private admin?: Admin;

  async start(): Promise<void> {
    const kafka: Kafka = new Kafka({
      clientId: 'forge-tests',
      brokers: (process.env.KAFKA_HOST as string).split(','),
      logLevel: logLevel.NOTHING,
    });

    this.consumer = kafka.consumer({ groupId: `forge-tests-${randomUUID()}` });
    this.admin = kafka.admin();

    await this.admin.connect();
    await this.consumer.connect();
    await this.consumer.subscribe({ topic: this.topic, fromBeginning: true });
    await this.consumer.run({
      eachMessage: async ({ partition, message }): Promise<void> => {
        this.events.push(JSON.parse(message.value?.toString() ?? '{}'));
        this.read.set(partition, Number(message.offset));
      },
    });
  }

  // Waits until the ticket has at least `count` events, and answers all of them in order.
  async waitFor(ticketId: string, count: number): Promise<StationRequested[]> {
    return vi.waitFor(
      () => {
        const events: StationRequested[] = this.events.filter((e) => e.ticket_id === ticketId);
        if (events.length < count) throw new Error(`${events.length} of ${count} events so far`);

        return events;
      },
      { timeout: WAIT_TIMEOUT, interval: 100 },
    );
  }

  /**
   * Every event of the ticket published so far: waits until the consumer has read up to the
   * topic's current end, so a test can assert that no other event was sent.
   */
  async settled(ticketId: string): Promise<StationRequested[]> {
    const ends = await (this.admin as Admin).fetchTopicOffsets(this.topic);

    await vi.waitFor(
      () => {
        const behind = ends.filter(
          ({ partition, low, high }) =>
            Number(high) > Number(low) && (this.read.get(partition) ?? -1) < Number(high) - 1,
        );
        if (behind.length) throw new Error(`${behind.length} partitions not read to the end yet`);
      },
      { timeout: WAIT_TIMEOUT, interval: 100 },
    );

    return this.events.filter((e) => e.ticket_id === ticketId);
  }

  async stop(): Promise<void> {
    await this.consumer?.disconnect();
    await this.admin?.disconnect();
  }
}

export default new StationRequestedListener();
