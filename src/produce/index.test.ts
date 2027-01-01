import { describe, expect, it } from "vitest";

import { CoalescingSender, type TopicMessages } from "./index.js";

/** A producer that acknowledges each send when the test says so. */
function slowProducer() {
  const sends: { acks?: number; topicMessages: TopicMessages[] }[] = [];
  const acks: Array<(error?: Error) => void> = [];
  return {
    sends,
    ackNext: (error?: Error) => acks.shift()!(error),
    producer: {
      sendBatch(batch: { acks?: number; topicMessages: TopicMessages[] }) {
        sends.push(batch);
        return new Promise<void>((resolve, reject) =>
          acks.push((error) => (error ? reject(error) : resolve())),
        );
      },
    },
  };
}
const msg = (v: string) => ({ key: v, value: v });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("CoalescingSender", () => {
  it("sends the first record at once and the ones that arrive meanwhile together, in order", async () => {
    const p = slowProducer();
    const sender = new CoalescingSender(p.producer);
    const settled: string[] = [];
    const first = sender
      .send({ topic: "t", messages: [msg("a")], acks: -1 })
      .then(() => settled.push("a"));
    await tick();
    expect(p.sends).toHaveLength(1);
    const rest = ["b", "c", "d"].map((v) =>
      sender.send({ topic: "t", messages: [msg(v)], acks: -1 }).then(() => settled.push(v)),
    );
    await tick();
    expect(p.sends).toHaveLength(1); // the others wait for the send in flight
    expect(sender.waiting).toBe(3);
    p.ackNext();
    await first;
    await tick();
    expect(p.sends).toHaveLength(2);
    expect(p.sends[1]).toEqual({
      acks: -1,
      topicMessages: [{ topic: "t", messages: [msg("b"), msg("c"), msg("d")] }],
    });
    expect(settled).toEqual(["a"]); // b, c and d wait for their own send
    p.ackNext();
    await Promise.all(rest);
    expect(settled).toEqual(["a", "b", "c", "d"]);
    expect(sender.stats).toEqual({ sends: 2, records: 4, largestSend: 3 });
  });

  it("fails every record of a send that fails, and carries on with the next", async () => {
    const p = slowProducer();
    const sender = new CoalescingSender(p.producer);
    const a = sender.send({ topic: "t", messages: [msg("a")] });
    await tick();
    const b = sender.send({ topic: "t", messages: [msg("b")] });
    const c = sender.send({ topic: "t", messages: [msg("c")] });
    p.ackNext(new Error("broker gone"));
    await expect(a).rejects.toThrow("broker gone");
    await tick();
    p.ackNext(new Error("still gone"));
    await expect(b).rejects.toThrow("still gone");
    await expect(c).rejects.toThrow("still gone");
    const d = sender.send({ topic: "t", messages: [msg("d")] });
    await tick();
    p.ackNext();
    await expect(d).resolves.toBeUndefined();
  });

  it("keeps records with different acks and over maxMessages in separate sends", async () => {
    const p = slowProducer();
    const sender = new CoalescingSender(p.producer, { maxMessages: 2 });
    const all = [
      sender.send({ topic: "t", messages: [msg("0")], acks: -1 }),
      sender.send({ topic: "t", messages: [msg("1"), msg("2")], acks: -1 }),
      sender.send({ topic: "u", messages: [msg("3")], acks: -1 }),
      sender.send({ topic: "t", messages: [msg("4")], acks: 1 }),
    ];
    for (let i = 0; i < 4; i++) {
      await tick();
      if (p.sends.length > i) p.ackNext();
    }
    await Promise.all(all);
    expect(
      p.sends.map((s) => [
        s.acks,
        s.topicMessages.map((t) => `${t.topic}:${t.messages.map((m) => m.value).join("")}`),
      ]),
    ).toEqual([
      [-1, ["t:0"]],
      [-1, ["t:12"]],
      [-1, ["u:3"]],
      [1, ["t:4"]],
    ]);
  });
});
