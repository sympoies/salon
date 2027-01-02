// A reply of the successor to a delivered copy can come back from the predecessor once. Nothing else may repeat a session.
import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { id } from "./support/handoverFixture.ts";
import { kinds } from "./support/handoverJournal.ts";
import { assertRefused, destination, handoverRelay, mailRow, session, source, transferEnvelope, type Relay } from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
type Identity = typeof destination;
const unproved = [503, "handover-evidence-unavailable", { machine: "host-a", cause: "missing-evidence" }] as const;
const address = ({ machine, session_id, session_incarnation }: Identity) => ({ machine, session_id, session_incarnation });
const apply = (relay: Relay, request: number, to: Identity = destination, final = true) =>
  relay.send("transfer", relay.transfer({ apply: true, final, request_id: id(request), destination: to }));
const messages = (body: Json) => (body.data as Json).messages as Json[];
const offer = (relay: Relay, row: number) => Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(row)], remaining: 1 });

interface Forward { readonly effect: string; readonly copy: unknown }
/** One message has moved to the successor, and the source now offers row 300. */
async function delivered(t: TestContext): Promise<{ relay: Relay; forward: Forward }> {
  const relay = await handoverRelay(t);
  relay.startAt("successor", "4");
  offer(relay, 100);
  const reply = await apply(relay, 2);
  const forward = { effect: kinds(relay, "effect-opened").at(-1)!.effect_id!, copy: messages(reply.body)[0]!.destination_message_id };
  offer(relay, 300);
  return { relay, forward };
}
/** What the source says about row 300: a reply to the delivered copy by the successor. */
const replyBy = (author: Json, { effect, copy }: Forward, forwarding: Json = {}) => (value: Json): Json => {
  const envelope = value.envelope as Json;
  return { ...value, kind: "reply", forward_effect_id: effect, reply_copy_id: copy, envelope: { ...envelope, forwarding: { ...envelope.forwarding as Json, original_sender: author, ...forwarding } } };
};

test("a reply is collected once, also when its author and its collector are later launches than the recipient of the copy", async t => {
  const { relay, forward } = await delivered(t);
  const author = relay.resume("successor");
  const collector = relay.resume("successor");
  relay.daemons["host-a"].state.delivery = replyBy(address(author), forward);
  const first = await apply(relay, 3, collector);
  assert.deepEqual(messages(first.body).map(row => row.state), ["delivered"], first.text);
  const sent = relay.daemons["host-b"].calls.findLast(call => call.body.delivery)!.body;
  assert.deepEqual([(sent.forward_receipt as Json).message_id, (sent.forward_receipt as Json).recipient], [forward.copy, address(destination)]);
  const reserved = (kinds(relay, "effect-reserved").at(-1)!.payload as Json).delivery as Json;
  assert.deepEqual([reserved.kind, reserved.forward_effect_id, reserved.reply_copy_id], ["reply", forward.effect, forward.copy]);

  // The source lost its row state and offers the same reply again.
  offer(relay, 300);
  const copies = relay.daemons["host-b"].inbox.size;
  assert.equal((await apply(relay, 4, collector)).status, 200);
  assert.equal(relay.daemons["host-b"].inbox.size, copies, "no second copy");
});

test("a reply without the whole proof stays unread at the source", async t => {
  const { relay, forward } = await delivered(t);
  const successor = address(destination);
  const [pair] = kinds(relay, "effect-opened");
  const hop = (from: Identity, to: Identity, message: number) => ({ source_message_id: id(message), source_revision: 1, forwarder: address(from), recipient: address(to), forwarded_at_epoch: Math.floor(Date.now() / 1000) });
  const other = session("host-e", "other");
  const cases: [string, (value: Json) => Json][] = [
    ["another author", replyBy(address(other), forward)],
    ["an unknown launch of the successor", replyBy({ ...successor, session_incarnation: "unknown-launch" }, forward)],
    ["a service as author", replyBy({ machine: "host-b", service_id: "service", service_generation: "one" }, forward)],
    ["a reply to another session", replyBy(successor, forward, { original_recipient: address(other) })],
    ["a reply that another session forwarded", replyBy(successor, forward, { original_recipient: address(other), hops: [hop(other, destination, 300)] })],
    ["a longer way", replyBy(successor, forward, { original_message_id: id(299), original_recipient: address(other), hops: [hop(other, source, 299), hop(source, destination, 300)] })],
    ["another copy", replyBy(successor, { ...forward, copy: id(8) })],
    ["an unknown forward effect", replyBy(successor, { ...forward, effect: id(7) })],
    ["the pair as forward effect", replyBy(successor, { ...forward, effect: pair!.effect_id! })],
    ["no link", value => { const { forward_effect_id: _effect, reply_copy_id: _copy, ...rest } = replyBy(successor, forward)(value); return { ...rest, kind: "ordinary" }; }],
  ];
  for (const [index, [name, change]] of cases.entries()) {
    relay.daemons["host-a"].state.delivery = change;
    assertRefused(await apply(relay, 10 + index), ...unproved, name);
  }
  relay.daemons["host-a"].state.delivery = replyBy(successor, forward);
  assertRefused(await apply(relay, 30, destination, false), ...unproved, "a batch that is not final must leave it out");
  assert.equal(relay.daemons["host-b"].inbox.size, 1);

  const collected = await apply(relay, 31);
  assert.deepEqual(messages(collected.body).map(row => row.state), ["delivered"], collected.text);
  const second = { effect: kinds(relay, "effect-opened").at(-1)!.effect_id!, copy: messages(collected.body)[0]!.destination_message_id };
  offer(relay, 301);
  relay.daemons["host-a"].state.delivery = replyBy(successor, second);
  assertRefused(await apply(relay, 32), ...unproved, "a reply to a collected reply");
  assert.equal(relay.daemons["host-b"].inbox.size, 2);
});

test("an author that is older than the launch that got the copy is refused", async t => {
  const relay = await handoverRelay(t);
  relay.startAt("successor", "4");
  assert.equal((await apply(relay, 2)).status, 200);
  const launch = relay.resume("successor");
  offer(relay, 100);
  const reply = await apply(relay, 3, launch);
  const forward = { effect: kinds(relay, "effect-opened").at(-1)!.effect_id!, copy: messages(reply.body)[0]!.destination_message_id };
  offer(relay, 300);
  relay.daemons["host-a"].state.delivery = replyBy(address(destination), forward);
  assertRefused(await apply(relay, 4, launch), ...unproved);
  relay.daemons["host-a"].state.delivery = replyBy(address(launch), forward);
  assert.deepEqual(messages((await apply(relay, 5, launch)).body).map(row => row.state), ["delivered"]);
});

test("a collected reply and a returned copy cannot be forwarded onward on either route", async t => {
  const relay = await handoverRelay(t);
  const other = session("host-c", "coordinator");
  const row = mailRow(300);
  const collected = transferEnvelope(row, source, destination, id(400), { original_sender: address(destination) });
  const returned = transferEnvelope(row, source, destination, id(400));
  const onward = (envelope: Json, holder: Identity, extra: Json[] = []): Json => {
    const forwarding = envelope.forwarding as Json;
    return { ...envelope, message_id: id(401), from: address(holder), to: address(other), forwarding: { ...forwarding, hops: [...forwarding.hops as Json[], ...extra,
      { source_message_id: id(400), source_revision: 2, forwarder: address(holder), recipient: address(other), forwarded_at_epoch: envelope.created_at_epoch }] } };
  };
  const back = { source_message_id: id(400), source_revision: 2, forwarder: address(destination), recipient: address(source), forwarded_at_epoch: returned.created_at_epoch };
  const cases: [string, Json, Identity][] = [
    ["a collected reply", onward(collected, destination), destination],
    ["a returned copy with its last way", onward(returned, source, [back]), source],
    ["a returned copy without its last way", onward(returned, source), source],
  ];
  for (const [name, envelope, holder] of cases) {
    const ordinary = await fetch(`http://127.0.0.1:${relay.port()}/api/coordination/relay/v1`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer origin-${holder.machine}` }, body: JSON.stringify(envelope),
    });
    assert.deepEqual([ordinary.status, ((await ordinary.json() as Json).error as Json).code], [400, "remote-message-invalid"], name);
  }
  // The same under a later handover, whose source then holds the message.
  offer(relay, 300);
  for (const [index, kind] of ["ordinary", "reply"].entries()) {
    const link = kind === "reply" ? { forward_effect_id: id(7), reply_copy_id: id(300) } : {};
    relay.daemons["host-a"].state.delivery = value => {
      const envelope = value.envelope as Json, forwarding = envelope.forwarding as Json;
      const earlier = { source_message_id: id(299), source_revision: 1, forwarder: address(source), recipient: address(other), forwarded_at_epoch: forwarding.original_created_at_epoch };
      return { ...value, kind, ...link, envelope: { ...envelope, forwarding: { ...forwarding, original_message_id: id(299), hops: [earlier, ...forwarding.hops as Json[]] } } };
    };
    assertRefused(await apply(relay, 2 + index), ...unproved, kind);
  }
  assert.equal(relay.daemons["host-b"].inbox.size, 0);
});
