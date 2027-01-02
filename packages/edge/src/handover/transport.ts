import { createHash, randomBytes } from "node:crypto";
import { destinationFor } from "../successionStop.ts";
import type { Admission, HandoverContext } from "./admission.ts";
import type { Identity } from "./events.ts";
import { invalidRequest, isCause, isPeerRefusal, missing, Refusal } from "./refusal.ts";
import { MAX_REPLY_BYTES, parseExact, type ClientRequest, type Operation } from "./wire.ts";

const BINDING_SECONDS = 15;

export function newUuidV7(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const text = bytes.toString("hex");
  return [text.slice(0, 8), text.slice(8, 12), text.slice(12, 16), text.slice(16, 20), text.slice(20)].join("-");
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;

/** The fixed hints of an unsettled endpoint. Each one counts only from the host that owns that endpoint. */
const UNSETTLED_SOURCE = "Resolve any pending resume. Resume the predecessor successfully and stop it again.";
const UNSETTLED_DESTINATION = "Resolve any pending resume and verify the successor is running with a matching ready broker.";

/** Keeps only the fixed part of a refusal. The machine is the one that was called, whatever the daemon says. */
function peerRefusal(machine: string, caller: Identity, request: ClientRequest, status: number, error: Json): Refusal {
  const { code, message } = error;
  if (code === "coordination-unauthorized" && status === 401 && machine === caller.machine) return new Refusal(code);
  if (isPeerRefusal(status, code)) return new Refusal(code);
  // The relay built the request, so a complaint about its form is about the version, and one about its size is a limit.
  if (code === invalidRequest().code) return missing(machine, status === 400 ? "stage-mismatch" : "limit-exceeded");
  const cause = code === "handover-evidence-unavailable" ? object(error.details)?.cause : undefined;
  if (!isCause(cause)) return missing(machine, "missing-evidence");
  const hint = cause === "endpoint-unsettled" && ((message === UNSETTLED_SOURCE && machine === request.source.machine)
    || (message === UNSETTLED_DESTINATION && machine === request.destination.machine));
  return missing(machine, cause, hint ? message as string : undefined);
}

export interface Step {
  readonly operation: Operation;
  readonly caller: Identity;
  readonly request: ClientRequest;
  readonly step: "observe";
  readonly effectId: string;
}

/**
 * Sends one step to one required host and returns the checked data of its answer. The body and the binding are
 * built and sent before the first await, so they follow the caller's last check directly. Every attempt has its
 * own binding. A refusal names the machine, and a failure never says that the step had no effect.
 */
export async function callDaemon<T>(ctx: HandoverContext, { owner }: Admission, machine: string, { operation, caller, request, step, effectId }: Step, parse: (data: unknown) => T): Promise<T> {
  const peer = destinationFor(ctx.config, machine);
  if (!peer) throw missing(machine, "missing-evidence");
  const body = Buffer.from(JSON.stringify({
    request, step, effect_id: effectId,
    ...(request.source.machine === machine ? { predecessor_base: request.source } : {}),
    ...(request.destination.machine === machine ? { successor_base: request.destination } : {}),
  }));
  const nonce = newUuidV7();
  const issued = Math.floor(Date.now() / 1000);
  const binding = Buffer.from(JSON.stringify({
    caller, owner, machine, op: operation, body_sha256: createHash("sha256").update(body).digest("hex"), nonce, issued_at: issued, expires_at: issued + BINDING_SECONDS,
  })).toString("base64url");

  let status: number;
  let encoding: string | null;
  const chunks: Uint8Array[] = [];
  try {
    const response = await fetch(`${peer.machine.url}/coordination/handover/${operation}/v1`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(ctx.callTimeoutMs), body,
      headers: { authorization: `Bearer ${peer.machine.token}`, "x-agent-session-relay-token": peer.ingress, "x-agent-session-handover-binding": binding, "content-type": "application/json", "accept-encoding": "identity" },
    });
    status = response.status;
    encoding = response.headers.get("content-encoding");
    let length = 0;
    // Leaving the loop early cancels the rest of the answer.
    for await (const chunk of response.body ?? []) {
      length += chunk.byteLength;
      if (length > MAX_REPLY_BYTES) throw missing(machine, "limit-exceeded");
      chunks.push(chunk);
    }
  } catch (error) { throw error instanceof Refusal ? error : missing(machine, "unreachable"); }

  let reply: Json | null = null;
  try { reply = object(parseExact(Buffer.concat(chunks))); } catch { /* Not an answer of this contract. */ }
  const error = object(reply?.error);
  if (reply?.ok === false && error) throw peerRefusal(machine, caller, request, status, error);
  if (reply?.ok !== true || status !== 200 || encoding !== null) throw missing(machine, "stage-mismatch");
  const data = object(reply.data);
  let parsed: T;
  try { parsed = parse(data); }
  catch (failure) { throw failure instanceof Refusal ? failure : missing(machine, "stage-mismatch"); }
  if (data!.nonce !== nonce || data!.effect_id !== effectId) throw missing(machine, "missing-evidence");
  return parsed;
}
