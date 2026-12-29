import { strict as assert } from "node:assert";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const CLIENT_TOKEN = "client-secret-distinctive";
const PROVIDER_TOKEN = "provider-secret-distinctive";
const TRANSCRIPT = "distinctive-transcript-phrase-1551";
const AUDIO_MARKER = "distinctive-audio-marker-1551";

let upstreamStatus = 200;
let upstreamDelayMs = 0;
let upstreamSeen = false;
const upstream = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    upstreamSeen = true;
    const respond = () => {
      res.writeHead(upstreamStatus, { "content-type": "application/json" });
      res.end(upstreamStatus === 200
        ? JSON.stringify({ text: TRANSCRIPT, language: "English" })
        : JSON.stringify({ error: { message: "distinctive-provider-error-text-1551" } }));
    };
    if (upstreamDelayMs > 0) setTimeout(respond, upstreamDelayMs);
    else respond();
  });
});

let edge: ReturnType<typeof createEdgeServer>;
let base = "";

before(async () => {
  const upstreamBase = (await listenOnLoopback(upstream)).base;
  edge = createEdgeServer(makeEdgeConfig({
    openAccess: false,
    clientToken: CLIENT_TOKEN,
    speechProviders: [{ id: "primary", label: "Summit", url: upstreamBase, token: PROVIDER_TOKEN }],
  }));
  base = (await listenOnLoopback(edge)).base;
});

after(() => {
  edge?.close();
  upstream.close();
});

const post = (path: string, body: Buffer | string, contentType = "audio/webm") =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CLIENT_TOKEN}`, "content-type": contentType },
    body,
  });

const captureTranscriptionLines = (t: { mock: { method: Function } }) => {
  const info = t.mock.method(console, "info", () => {});
  return () => info.mock.calls.map((call: { arguments: unknown[] }) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>)
    .filter((entry) => entry.event === "speech-transcription");
};

test("a successful transcription logs exactly one redacted line", async (t) => {
  const lines = captureTranscriptionLines(t);
  const audio = Buffer.from(AUDIO_MARKER);
  const response = await post("/api/speech/primary/transcriptions", audio);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { data: { text: string } }).data.text, TRANSCRIPT);
  const [line] = lines();
  assert.deepEqual({ ...line, latency_ms: typeof line?.latency_ms },
    { event: "speech-transcription", provider: "primary", status: 200, code: null, audio_bytes: audio.length, latency_ms: "number" });
  assert.equal(lines().length, 1);
  const raw = JSON.stringify(lines());
  for (const secret of [AUDIO_MARKER, TRANSCRIPT, CLIENT_TOKEN, PROVIDER_TOKEN, "distinctive-provider-error-text-1551"]) {
    assert.equal(raw.includes(secret), false, `log must not contain ${secret}`);
  }
});

test("a rejected recording logs one line with no audio size", async (t) => {
  const lines = captureTranscriptionLines(t);
  const response = await post("/api/speech/primary/transcriptions", "hello", "text/plain");
  assert.equal(response.status, 415);
  await response.json();
  const [line] = lines();
  assert.equal(line?.status, 415);
  assert.equal(typeof line?.code, "string");
  assert.notEqual(line?.code, null);
  assert.equal(line?.audio_bytes, null);
  assert.equal(line?.provider, "primary");
  assert.equal(lines().length, 1);
});

test("a provider failure logs one line with the audio size and a code", async (t) => {
  const lines = captureTranscriptionLines(t);
  upstreamStatus = 500;
  try {
    const audio = Buffer.from("provider-failure-audio");
    const response = await post("/api/speech/primary/transcriptions", audio);
    assert.equal(response.status, 502);
    await response.json();
  } finally {
    upstreamStatus = 200;
  }
  const [line] = lines();
  assert.equal(line?.status, 502);
  assert.equal(typeof line?.code, "string");
  assert.notEqual(line?.code, null);
  assert.equal(line?.audio_bytes, "provider-failure-audio".length);
  assert.equal(lines().length, 1);
});

test("an unknown provider logs one line without copying the URL id", async (t) => {
  const lines = captureTranscriptionLines(t);
  const response = await post("/api/speech/unknown-provider-1551/transcriptions", Buffer.from("audio"));
  assert.equal(response.status, 404);
  await response.json();
  const [line] = lines();
  assert.equal(line?.status, 404);
  assert.equal(typeof line?.code, "string");
  assert.equal(lines().length, 1);
  assert.equal(JSON.stringify(lines()).includes("unknown-provider-1551"), false);
});

test("an early disconnect still logs one line with a distinct code", async (t) => {
  const lines = captureTranscriptionLines(t);
  upstreamDelayMs = 1_500;
  upstreamSeen = false;
  try {
    const controller = new AbortController();
    const request = fetch(`${base}/api/speech/primary/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${CLIENT_TOKEN}`, "content-type": "audio/webm" },
      body: Buffer.from("disconnect-audio"),
      signal: controller.signal,
    });
    // Disconnect while the provider call is in flight, not before the edge sees the request.
    for (let waited = 0; waited < 2_000 && !upstreamSeen; waited += 25) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(upstreamSeen, true, "the provider received the recording before the disconnect");
    controller.abort();
    await request.catch(() => {});
    // Give the edge a moment to observe the close and log.
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    upstreamDelayMs = 0;
  }
  const [line] = lines();
  assert.equal(line?.code, "client-disconnected");
  assert.equal(line?.provider, "primary");
  assert.equal(line?.audio_bytes, "disconnect-audio".length);
  assert.equal(lines().length, 1);
});

test("a failure to write the log line does not fail the request", async (t) => {
  t.mock.method(console, "info", () => { throw new Error("log sink unavailable"); });
  const response = await post("/api/speech/primary/transcriptions", Buffer.from("audio"));
  assert.equal(response.status, 200);
  await response.json();
});
