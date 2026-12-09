import { StationRequested } from '../../src/servers/tickets/tickets.types';
import { Consumer, Kafka, logLevel } from 'kafkajs';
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
  private readonly events: StationRequested[] = [];
  private consumer?: Consumer;

  async start(): Promise<void> {
    const kafka: Kafka = new Kafka({
      clientId: 'forge-tests',
      brokers: (process.env.KAFKA_HOST as string).split(','),
      logLevel: logLevel.NOTHING,
    });

    this.consumer = kafka.consumer({ groupId: `forge-tests-${randomUUID()}` });

    await this.consumer.connect();
    await this.consumer.subscribe({
      topic: process.env.KAFKA_STATION_REQUESTED_TOPIC as string,
      fromBeginning: true,
    });
    await this.consumer.run({
      eachMessage: async ({ message }): Promise<void> => {
        this.events.push(JSON.parse(message.value?.toString() ?? '{}'));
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

  async stop(): Promise<void> {
    await this.consumer?.disconnect();
  }
}

export default new StationRequestedListener();
