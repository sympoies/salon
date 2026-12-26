import type { ServerResponse } from "node:http";
import { CONVERSATION_IMAGE_MAX_BYTES, CONVERSATION_IMAGE_TYPES, conversationImageFilename, conversationImageSourceOrigin, isConversationImageId } from "@agent-console/shared/conversation-images";
import type { MachineConfig } from "./config.ts";
import { authedFetch, sendJson } from "./http.ts";

/** The body passed the limit given to `readBounded`. */
export class BodyTooLargeError extends Error {}

export function encodeFilename(filename: string): string {
  return encodeURIComponent(filename).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

export async function readBounded(response: Response, limit: number): Promise<Buffer> {
  if (Number(response.headers.get("content-length")) > limit) { await response.body?.cancel(); throw new BodyTooLargeError("Body too large"); }
  const chunks: Buffer[] = [];
  let bytes = 0;
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) throw new BodyTooLargeError("Body too large");
      chunks.push(Buffer.from(next.value));
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks,bytes);
}

/** Reuses edge auth/ownership and daemon credentials; never accepts a file path. */
export async function forwardHistoryImage(res: ServerResponse, machine: MachineConfig, history: string, image: string, remote?: (url: string) => Promise<void>): Promise<void> {
  res.setHeader("cache-control","private, no-store");
  res.setHeader("x-content-type-options","nosniff");
  const unavailable = (reason?: "outside-allowed-roots" | "remote-url-not-fetched" | "unsupported-type" | "too-large", sourceOrigin?: string) => sendJson(res,422,{ok:false,error:{code:"history-image-unavailable",message:"Image unavailable",...(reason ? {reason} : {}),...(sourceOrigin ? {source_origin:sourceOrigin} : {})}});
  const failed = () => sendJson(res,502,{ok:false,error:{code:"history-image-read-failed",message:"Image service unavailable"}});
  if (!isConversationImageId(image)) { unavailable(); return; }
  const controller = new AbortController();
  const onClose = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close",onClose);
  try {
    await authedFetch(`${machine.url}/history/sessions/${encodeURIComponent(history)}/images/${encodeURIComponent(image)}`,async (response) => {
      if (response.status !== 200) {
        if (response.status !== 404 && response.status !== 422) { await response.body?.cancel(); failed(); return; }
        const bytes = await readBounded(response,16 * 1024);
        let code: unknown, reason: unknown, source_origin: unknown, source_url: unknown;
        try { ({code,reason,source_origin,source_url} = (JSON.parse(bytes.toString("utf8")) as {error?:{code?:unknown;reason?:unknown;source_origin?:unknown;source_url?:unknown}}).error ?? {}); } catch { /* old daemon or malformed upstream */ }
        if (response.status === 404 && code === "history-image-deleted") {
          sendJson(res,404,{ok:false,error:{code:"history-image-deleted",message:"Image deleted"}});
        } else if (response.status === 422 && code === "history-image-unavailable" && (reason === "outside-allowed-roots" || reason === "remote-url-not-fetched" || reason === "unsupported-type" || reason === "too-large")) {
          if (remote && reason === "remote-url-not-fetched" && typeof source_url === "string") await remote(source_url);
          else unavailable(reason,reason === "remote-url-not-fetched" ? conversationImageSourceOrigin(source_origin) : undefined);
        } else unavailable();
        return;
      }
      if (remote) { await response.body?.cancel(); unavailable(); return; }
      const mime = response.headers.get("content-type")?.split(";")[0]?.trim();
      if (!CONVERSATION_IMAGE_TYPES.some(type => type === mime)) { await response.body?.cancel(); unavailable("unsupported-type"); return; }
      const bytes = await readBounded(response,CONVERSATION_IMAGE_MAX_BYTES);
      const filename = conversationImageFilename(response.headers.get("content-disposition"));
      if (filename) res.setHeader("content-disposition",`inline; filename*=UTF-8''${encodeFilename(filename)}`);
      res.writeHead(200,{"content-type":mime!,"content-length":bytes.byteLength});
      res.end(bytes);
    },{token:machine.token,timeoutMs:10_000,redirect:"error",signal:controller.signal});
  } catch (error) {
    if (!res.destroyed && !res.headersSent) { if (error instanceof BodyTooLargeError) unavailable("too-large"); else failed(); }
  } finally { res.off("close",onClose); }
}
