import type { IncomingMessage, ServerResponse } from "node:http";
import { relayForRequest } from "../coordinationRelay.ts";
import { readRawBody, RequestBodyTooLargeError } from "../http.ts";
import { headerCount } from "../successionStop.ts";
import { admit, type Admission, type EffectContext, type HandoverContext } from "./admission.ts";
import { applyTransfer, isRecorded, isTouched, type Applying } from "./apply.ts";
import type { AuditEntry } from "./audit.ts";
import { Clock, Unfinished } from "./clock.ts";
import type { Identity } from "./events.ts";
import { applyParent } from "./parent.ts";
import { invalidRequest, missing, Refusal, toRefusal, unresolved } from "./refusal.ts";
import type { LeftChild } from "./returns.ts";
import type { ScanRecord } from "./scan.ts";
import { previewTransfer } from "./transfer.ts";
import { commonOf, encodeExact, MAX_CALLER_CHARS, MAX_REQUEST_BYTES, parseCaller, parseRequest, type ClientRequest, type Operation } from "./wire.ts";

// The two relay routes of domain-handover-v1: the admission, the audit and the answer.

const ROUTE = /^\/api\/coordination\/handover\/(transfer|parent)\/v1$/;
const CALLER_HEADER = "x-agent-session-handover-caller";

export function handoverOperation(pathname: string): Operation | null { return (ROUTE.exec(pathname)?.[1] ?? null) as Operation | null; }

/** What is known about one attempt so far. The audit gets null for everything that is not verified yet. */
interface Attempt {
  caller: Identity | null;
  request: ClientRequest | null;
  /** One check proved the owner of every session. */
  owned: boolean;
  /** The last check passed. Without it the caller gets no details. */
  admitted: boolean;
  /** The audit record of an operation that may change state. */
  intent: number | null;
  /** It finished decided work, which can be without a record if the audit failed. */
  recovered: boolean;
  /** The completion check of a final pass. */
  scan: ScanRecord | null;
  /** The children that a rollback no longer returns. */
  left: readonly LeftChild[];
  /** The handover was released, so the answer came from the journal. */
  replayed: boolean;
  /** Time ran out. The same request continues the work. */
  unfinished: boolean;
}

/** The origin machine comes from its credential. The header of its daemon must name a session on that machine. */
function authenticate({ config }: HandoverContext, req: IncomingMessage): Identity {
  const relay = relayForRequest(config, req);
  const encoded = req.headers[CALLER_HEADER];
  if (!relay || headerCount(req, CALLER_HEADER) !== 1 || typeof encoded !== "string") throw new Refusal("handover-owner-mismatch");
  if (encoded.length > MAX_CALLER_CHARS) throw invalidRequest(431);
  let caller: Identity | null = null;
  try { caller = parseCaller(encoded); } catch { /* Refused below. */ }
  if (caller?.machine !== relay.machine) throw new Refusal("handover-owner-mismatch");
  return caller;
}

async function readRequest(operation: Operation, req: IncomingMessage, url: URL): Promise<ClientRequest> {
  if (req.method !== "POST" || url.search || headerCount(req, "content-type") !== 1 || req.headers["content-type"] !== "application/json"
    || req.headers["content-encoding"] !== undefined) throw invalidRequest();
  try { return parseRequest(operation, await readRawBody(req, MAX_REQUEST_BYTES)); }
  catch (error) { throw invalidRequest(error instanceof RequestBodyTooLargeError ? 413 : 400); }
}

async function run(ctx: HandoverContext, operation: Operation, attempt: Attempt, req: IncomingMessage, url: URL): Promise<object> {
  const clock = new Clock(ctx.limits);
  const caller = attempt.caller = authenticate(ctx, req);
  const request = attempt.request = await readRequest(operation, req, url);
  const check = (): Admission => {
    attempt.admitted = false;
    const admission = admit(ctx, caller, request);
    attempt.owned = attempt.admitted = true;
    return admission;
  };
  check();
  if (request.direction === "rollback" && ctx.config.handover!.stage !== "reversible") throw new Refusal("handover-rollback-unavailable");
  const reading = { ctx, clock, caller, admit: check, scanned: (record: ScanRecord, left: readonly LeftChild[] = []): void => { attempt.scan = record; attempt.left = left; } };
  if ("apply" in request && !request.apply) return await previewTransfer({ ...reading, request });
  const intend = (): void => { attempt.intent ??= ctx.audit.intend(operation, auditRecord(attempt, null)); };
  const work: Omit<Applying, "request"> = { ctx, clock, caller, intend,
    check: () => { const current = check(); ctx.authority.checkParticipants(current.owner, current.machines); return current; },
    replayed: () => { attempt.replayed = true; },
    recover: () => { attempt.recovered = true; try { intend(); } catch { /* The answer tries it once more. */ } },
  };
  return await ("child" in request ? applyParent({ ...work, request }) : applyTransfer({ ...reading, ...work, request })).catch(error => {
    // No failure and no progress is disclosed to a caller that is no longer the coordinator.
    check();
    if (!(error instanceof Unfinished)) throw isTouched(ctx.authority.evidence.ledger(request.handover_id), caller, request) ? unresolved(error) : error;
    attempt.unfinished = true;
    return { ...commonOf(request), state: "in-progress" };
  });
}

function auditRecord({ caller, request, owned, scan, replayed }: Attempt, refusal: Refusal | null): Record<string, unknown> {
  const owner = owned ? request : null;
  const child = owner && "child" in owner ? owner : null;
  return {
    caller, handover_id: request?.handover_id ?? null, request_id: request?.request_id ?? null, direction: request?.direction ?? null,
    source: owner?.source ?? null, destination: owner?.destination ?? null,
    child: child?.child ?? null, runtime_generation: child?.runtime_generation ?? null, if_revision: child?.if_revision ?? null,
    machine: refusal?.machine ?? null, cause: refusal?.cause ?? null, failure: refusal?.failure ?? null, refused: refusal?.refused ?? null, scan, ...(replayed ? { from_journal: true } : {}),
  };
}

/** Every effect that all its hosts have confirmed, as the journal has it. */
export function* settledEffects(ctx: EffectContext, handoverId: string): Iterable<[string, Record<string, unknown>]> {
  const ledger = ctx.authority.evidence.ledger(handoverId);
  for (const effect of ledger?.effects.values() ?? []) {
    const { id, opened, reserved, decided, settled } = effect;
    const { caller } = ledger!.requests.get(opened.request_id)!;
    if (!decided || !ledger!.closed(effect)) continue;
    const target = opened.target.kind === "close" ? { kind: opened.target.kind, reason: opened.target.reason } : opened.target;
    yield [id, { handover_id: handoverId, caller, ...opened, target, destination_message_id: reserved?.delivery?.destination_message_id
      ?? settled.get(opened.destination.identity.machine)?.receipt?.message_id ?? null, parent_revision: opened.target.kind === "child" ? settled.get(opened.target.child.machine)?.lineage?.parent_revision ?? null : null,
      result: decided.result, reason: decided.reason }];
  }
}

export async function handleHandover(ctx: HandoverContext, operation: Operation, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const attempt: Attempt = { caller: null, request: null, owned: false, admitted: false, intent: null, recovered: false, scan: null, left: [], replayed: false, unfinished: false };
  let data: object | null = null;
  let refusal: Refusal | null = null;
  try { data = await run(ctx, operation, attempt, req, url); }
  catch (error) { refusal = toRefusal(error, ctx.authorityKey); }
  const applying = attempt.request !== null && (!("apply" in attempt.request) || attempt.request.apply);
  const entry: AuditEntry = { operation, result: refusal ? "refused" : attempt.unfinished ? "in-progress" : applying ? "applied" : "observed",
    reason: refusal?.code ?? null, record: auditRecord(attempt, refusal) };
  if (attempt.intent === null) {
    try {
      if (attempt.recovered) attempt.intent = ctx.audit.intend(operation, entry.record);
      else ctx.audit.record(attempt.caller ? "routine" : "unverified", entry);
    } catch { refusal = missing(ctx.authorityKey, "missing-evidence"); }
  }
  if (attempt.intent !== null) {
    // The intent is stored, and the journal has every effect. A later attempt completes what this cannot write.
    try { ctx.audit.complete(attempt.intent, entry); } catch { console.warn("handover: the audit result is not recorded yet"); }
  }
  if (attempt.owned && applying) {
    try {
      const { handover_id, request_id } = attempt.request!;
      if (attempt.intent === null && isRecorded(ctx.authority.evidence.ledger(handover_id), attempt.caller!, attempt.request!)) ctx.audit.interrupt(handover_id, request_id);
      ctx.audit.settled(settledEffects(ctx, handover_id));
      // Each child once for each way in which it left.
      ctx.audit.settled(attempt.left.map(left => [`${left.effect_id} ${left.state}`, { handover_id, ...left }]));
    } catch { console.warn("handover: the settlement audit is not complete yet"); }
  }
  res.writeHead(refusal?.status ?? (attempt.unfinished ? 202 : 200), { "content-type": "application/json", "cache-control": "no-store" })
    .end(encodeExact(refusal ? refusal.body(attempt.admitted) : { ok: true, data }));
}
