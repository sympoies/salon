import { createHash, randomBytes } from "node:crypto";
import { destinationFor } from "../successionStop.ts";
import type { Admission, HandoverContext } from "./admission.ts";
import type { CloseReason, Identity } from "./events.ts";
import { endpointsOf, sameSession } from "./ledger.ts";
import { FAILED_SUCCESSOR, invalidRequest, isCause, isPeerRefusal, isRevisionConflict, isRowReason, MissingCopy, missing, Refusal, revisionConflict, RowRefusal, type Part } from "./refusal.ts";
import { encodeExact, MAX_REPLY_BYTES, parseExact, wireRequest, type ClientRequest, type Operation } from "./wire.ts";

const BINDING_SECONDS = 15;
const MAX_BODY_BYTES = 256 * 1024;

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
const UNSETTLED_PREDECESSOR = "Resolve any pending resume. Resume the predecessor successfully and stop it again.";
const UNSETTLED_SUCCESSOR = "Resolve any pending resume and verify the successor is running with a matching ready broker.";

/** Native launch evidence is gone for good. It counts only from the host of an endpoint. */
const LOST_EVIDENCE = "Launch evidence is missing. Both sessions remain locked. Nothing was deleted. Manual reactivation is unavailable.";

function partsOf(machine: string, request: ClientRequest, step: Step["step"]): Part[] {
  const parts: Part[] = [];
  if (machine === request.source.machine || machine === request.destination.machine) parts.push("endpoint", ...(request.direction === "rollback" ? ["returner" as const] : []));
  if ("child" in request && (step === "observe" || step === "prepare")) {
    const writer = machine === request.child.machine;
    // The host of the child also has the receipt that allows its return.
    if (writer) parts.push("writer", ...(request.direction === "rollback" ? ["returner" as const] : []));
    if (step === "prepare" && (writer || machine === request.destination.machine)) parts.push("approver");
  }
  return parts;
}

/** Keeps only the fixed part of a refusal. The machine is the one that was called, whatever the daemon says. */
function peerRefusal(machine: string, { caller, request, step, row, copied }: Step, status: number, error: Json): Refusal | RowRefusal {
  const { code, message } = error;
  const { predecessor, successor } = endpointsOf(request);
  if (step === "prepare" && row && isRowReason(code)) return new RowRefusal(code);
  if (code === "coordination-unauthorized" && status === 401 && machine === caller.machine) return new Refusal(code, { machine });
  if (isPeerRefusal(status, code, partsOf(machine, request, step))) {
    const failed = code === "session-incarnation-conflict" && message === FAILED_SUCCESSOR && machine === successor.machine;
    if (!isRevisionConflict(code)) return new Refusal(code, { machine, ...(failed ? { text: FAILED_SUCCESSOR } : {}) });
    const current = object(error.details)?.current_revision;
    return typeof current === "bigint" && current < 1n << 64n ? revisionConflict(machine, current) : missing(machine, "missing-evidence");
  }
  // The relay built the request, so a complaint about its form is about the version, and one about its size is a limit.
  if (code === invalidRequest().code) return missing(machine, status === 400 ? "stage-mismatch" : "limit-exceeded");
  // Only a host of the other stage says so.
  if (code === "handover-rollback-unavailable" && status === 503) return missing(machine, "stage-mismatch");
  const cause = code === "handover-evidence-unavailable" ? object(error.details)?.cause : undefined;
  if (!isCause(cause)) return missing(machine, "missing-evidence");
  if (step === "prepare" && copied && status === 503 && cause === "missing-evidence") return new MissingCopy(machine);
  const hint = cause === "endpoint-unsettled" && ((message === UNSETTLED_PREDECESSOR && machine === predecessor.machine)
    || (message === UNSETTLED_SUCCESSOR && machine === successor.machine));
  const lost = cause === "missing-evidence" && message === LOST_EVIDENCE && partsOf(machine, request, step).includes("endpoint");
  return missing(machine, cause, hint || lost ? message as string : undefined);
}

export interface Step {
  readonly operation: Operation;
  readonly caller: Identity;
  readonly request: ClientRequest;
  readonly step: "observe" | "prepare" | "commit" | "abort" | "inspect";
  readonly effectId: string;
  /** The effect moves one message. Only its reservation can be refused for a reason of that message. */
  readonly row?: boolean;
  /** The destination should already have its copy of this message. Only then can it say that the copy is missing. */
  readonly copied?: boolean | undefined;
  /** The step asks a participant for its children. An answer that is cut off or too large is then a failed scan. */
  readonly scan?: boolean;
  /** The effect releases the handover. Every step of it says so, and no other one. */
  readonly close?: CloseReason | undefined;
  /** What only this step and this host needs, for example the selected row. */
  readonly members?: object | undefined;
}

/**
 * Sends one step to one required host and returns the checked data of its answer. The body and the binding are
 * built and sent before the first await, so they follow the caller's last check directly. Every attempt has its
 * own binding. A refusal names the machine, and a failure never says that the step had no effect.
 */
export async function callDaemon<T>(ctx: HandoverContext, { owner }: Pick<Admission, "owner">, machine: string, call: Step, parse: (data: unknown) => T): Promise<T> {
  const { operation, caller, request, step, effectId, scan, close, members } = call;
  const peer = destinationFor(ctx.config, machine);
  if (!peer) throw missing(machine, "missing-evidence");
  const attesting = step === "observe" || step === "prepare";
  // The resumes of an endpoint count from the launch that the handover was bound to.
  const bound = attesting ? ctx.authority.evidence.ledger(request.handover_id)?.bound : undefined;
  const base = (identity: Identity, held: Identity | undefined): Identity => held && sameSession(held, identity) ? held : identity;
  const { predecessor, successor } = endpointsOf(request);
  const body = Buffer.from(encodeExact({
    request: wireRequest(request), step, effect_id: effectId, ...(scan ? { scan } : {}), ...(close ? { close } : {}), ...members,
    ...(attesting && predecessor.machine === machine ? { predecessor_base: base(predecessor, bound?.predecessor.identity) } : {}),
    ...(attesting && successor.machine === machine ? { successor_base: base(successor, bound?.successor.identity) } : {}),
  }));
  if (body.length > MAX_BODY_BYTES) throw missing(machine, "limit-exceeded");
  const nonce = newUuidV7();
  const issued = Math.floor(Date.now() / 1000);
  const binding = Buffer.from(JSON.stringify({
    caller, owner, machine, op: operation, body_sha256: createHash("sha256").update(body).digest("hex"), nonce, issued_at: issued, expires_at: issued + BINDING_SECONDS,
  })).toString("base64url");

  let status: number | undefined;
  let encoding: string | null;
  const chunks: Uint8Array[] = [];
  try {
    const response = await fetch(`${peer.machine.url}/coordination/handover/${operation}/v1`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(ctx.limits.callMs), body,
      headers: { authorization: `Bearer ${peer.machine.token}`, "x-agent-session-relay-token": peer.ingress, "x-agent-session-handover-binding": binding, "content-type": "application/json", "accept-encoding": "identity" },
    });
    status = response.status;
    encoding = response.headers.get("content-encoding");
    let length = 0;
    // Leaving the loop early cancels the rest of the answer.
    for await (const chunk of response.body ?? []) {
      length += chunk.byteLength;
      if (length > MAX_REPLY_BYTES) throw missing(machine, scan ? "incomplete-scan" : "limit-exceeded");
      chunks.push(chunk);
    }
  } catch (error) { throw error instanceof Refusal ? error : missing(machine, scan && status !== undefined ? "incomplete-scan" : "unreachable"); }

  let reply: Json | null = null;
  try { reply = object(parseExact(Buffer.concat(chunks))); } catch { /* Not an answer of this contract. */ }
  const error = object(reply?.error);
  if (reply?.ok === false && error) throw peerRefusal(machine, call, status, error);
  if (scan && status === 200 && !reply) throw missing(machine, "incomplete-scan");
  if (reply?.ok !== true || status !== 200 || encoding !== null) throw missing(machine, "stage-mismatch");
  const data = object(reply.data);
  if (attesting && data?.handover_stage !== ctx.config.handover!.stage) throw missing(machine, "stage-mismatch");
  let parsed: T;
  try { parsed = parse(data); }
  catch (failure) { throw failure instanceof Refusal ? failure : missing(machine, "stage-mismatch"); }
  if (data!.nonce !== nonce || data!.effect_id !== effectId) throw missing(machine, "missing-evidence");
  return parsed;
}
