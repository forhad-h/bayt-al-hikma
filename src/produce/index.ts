/**
 * Group commit for a Kafka producer that sends one request at a time, as an
 * idempotent kafkajs producer must (`maxInFlightRequests: 1`). Called from many
 * HTTP requests at once, such a producer queues them: each waits for every send
 * before it, so one slow acknowledgement (a broker flushing to disk) delays all
 * the requests behind it, and latency grows with the number of callers.
 *
 * `CoalescingSender` sends the first record at once; records that arrive while a
 * send is in flight wait for it and then go together in the next send. A caller
 * waits for at most the send in flight and its own, whatever the number of
 * callers, and its promise settles when its records are acknowledged (or the
 * send fails). Order is kept: records go out in the order `send` was called.
 * No dependency on a broker client: any producer with kafkajs's `sendBatch`.
 */

export interface ProducerMessage {
  key?: string | Uint8Array | null;
  value: string | Uint8Array | null;
  headers?: Record<string, string | Uint8Array | undefined>;
  partition?: number;
  timestamp?: string;
}

export interface TopicMessages {
  topic: string;
  messages: ProducerMessage[];
}

/** The part of a producer this needs (kafkajs `Producer.sendBatch`). */
export interface BatchProducer {
  sendBatch(batch: { acks?: number; topicMessages: TopicMessages[] }): Promise<unknown>;
}

export interface CoalescingSenderOptions {
  /** Most messages in one send (default 10,000); the rest go in the next. */
  readonly maxMessages?: number;
}

export interface CoalescingSenderStats {
  /** Sends made to the producer. */
  sends: number;
  /** Records (`send` calls) acknowledged. */
  records: number;
  /** The most records that went in one send. */
  largestSend: number;
}

interface Pending {
  record: { topic: string; messages: ProducerMessage[]; acks: number | undefined };
  resolve: () => void;
  reject: (error: unknown) => void;
}

export class CoalescingSender {
  readonly stats: CoalescingSenderStats = { sends: 0, records: 0, largestSend: 0 };
  private readonly queue: Pending[] = [];
  private draining = false;
  private readonly maxMessages: number;

  constructor(
    private readonly producer: BatchProducer,
    opts: CoalescingSenderOptions = {},
  ) {
    this.maxMessages = opts.maxMessages ?? 10_000;
  }

  /** Sends `messages` to `topic`; settles when they are acknowledged, with the send they went in. */
  send(record: { topic: string; messages: ProducerMessage[]; acks?: number }): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.queue.push({
        record: { topic: record.topic, messages: record.messages, acks: record.acks },
        resolve,
        reject,
      });
      if (!this.draining) void this.drain();
    });
  }

  /** Records waiting for a send. */
  get waiting(): number {
    return this.queue.length;
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.take();
        const topicMessages: TopicMessages[] = [];
        for (const p of batch) {
          const last = topicMessages.at(-1);
          // Consecutive records for one topic share an entry, keeping their order.
          if (last && last.topic === p.record.topic) last.messages.push(...p.record.messages);
          else topicMessages.push({ topic: p.record.topic, messages: [...p.record.messages] });
        }
        try {
          await this.producer.sendBatch({ acks: batch[0]!.record.acks, topicMessages });
          this.stats.sends += 1;
          this.stats.records += batch.length;
          this.stats.largestSend = Math.max(this.stats.largestSend, batch.length);
          for (const p of batch) p.resolve();
        } catch (error) {
          this.stats.sends += 1;
          for (const p of batch) p.reject(error);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /** The next send: queued records with the first one's `acks`, up to `maxMessages` (at least one record). */
  private take(): Pending[] {
    const acks = this.queue[0]!.record.acks;
    const batch: Pending[] = [];
    let messages = 0;
    while (this.queue.length > 0) {
      const next = this.queue[0]!;
      if (next.record.acks !== acks) break;
      if (batch.length > 0 && messages + next.record.messages.length > this.maxMessages) break;
      batch.push(this.queue.shift()!);
      messages += next.record.messages.length;
    }
    return batch;
  }
}
