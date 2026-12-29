import { strict as assert } from "node:assert";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { connect } from "node:net";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const CLIENT_TOKEN = "client-secret-distinctive";
const PROVIDER_TOKEN = "provider-secret-distinctive";
const TRANSCRIPT = "distinctive-transcript-phrase-1551";
const AUDIO_MARKER = "distinctive-audio-marker-1551";

let upstreamStatus = 200;
let upstreamDelayMs = 0;
let upstreamSeen = false;
let upstreamBodyWritten = false;
let upstreamMode: "normal" | "cut-body" | "headers-then-hang" = "normal";
const upstream = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    upstreamSeen = true;
    if (upstreamMode === "cut-body") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"text":"partial');
      // Drop after a beat so the fetch resolves and the body read is what fails.
      setTimeout(() => res.socket?.destroy(), 50);
      return;
    }
    if (upstreamMode === "headers-then-hang") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"text":"partial');
      upstreamBodyWritten = true;
      return;
    }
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
let upstreamBase = "";

before(async () => {
  upstreamBase = (await listenOnLoopback(upstream)).base;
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

test("a provider body cut after headers logs one line with the audio size", async (t) => {
  const lines = captureTranscriptionLines(t);
  upstreamMode = "cut-body";
  try {
    const audio = Buffer.from("cut-body-audio");
    const response = await post("/api/speech/primary/transcriptions", audio);
    assert.equal(response.status, 502);
    await response.json();
  } finally {
    upstreamMode = "normal";
  }
  const [line] = lines();
  assert.equal(line?.status, 502);
  assert.equal(line?.code, "invalid-provider-response");
  assert.equal(line?.audio_bytes, "cut-body-audio".length);
  assert.equal(lines().length, 1);
});

test("a disconnect after provider headers logs one line with a distinct code", async (t) => {
  const lines = captureTranscriptionLines(t);
  upstreamMode = "headers-then-hang";
  upstreamBodyWritten = false;
  try {
    const controller = new AbortController();
    const request = fetch(`${base}/api/speech/primary/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${CLIENT_TOKEN}`, "content-type": "audio/webm" },
      body: Buffer.from("headers-disconnect-audio"),
      signal: controller.signal,
    });
    // Wait until the provider has written headers and a partial body, then
    // give the edge time to receive them before aborting mid-body-read.
    for (let waited = 0; waited < 2_000 && !upstreamBodyWritten; waited += 25) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(upstreamBodyWritten, true, "the provider sent headers before the disconnect");
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    request.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    upstreamMode = "normal";
  }
  const [line] = lines();
  assert.equal(line?.code, "client-disconnected");
  assert.equal(line?.status, 502);
  assert.equal(line?.audio_bytes, "headers-disconnect-audio".length);
  assert.equal(lines().length, 1);
});

test("an upload past its deadline logs the 408 actually sent", async (t) => {
  const deadlineEdge = createEdgeServer(makeEdgeConfig({
    openAccess: false,
    clientToken: CLIENT_TOKEN,
    speechProviders: [{ id: "primary", label: "Summit", url: upstreamBase, token: PROVIDER_TOKEN }],
  }), { speechTranscriptionUploadTimeoutMs: 50 });
  const { port } = await listenOnLoopback(deadlineEdge);
  const lines = captureTranscriptionLines(t);
  try {
    const status = await new Promise<number>((resolve) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(`POST /api/speech/primary/transcriptions HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${CLIENT_TOKEN}\r\nContent-Type: audio/webm\r\nContent-Length: 100\r\n\r\npartial`);
      });
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("latin1");
        const match = /^HTTP\/1\.1 (\d{3})/.exec(buffer);
        if (match) { socket.destroy(); resolve(Number(match[1])); }
      });
      socket.on("error", () => resolve(-1));
    });
    assert.equal(status, 408);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    deadlineEdge.close();
  }
  const [line] = lines();
  assert.equal(line?.status, 408);
  assert.equal(line?.code, "request-timed-out");
  assert.equal(line?.audio_bytes, null);
  assert.equal(lines().length, 1);
});

test("an unauthenticated transcription request logs one 401 line", async (t) => {
  const lines = captureTranscriptionLines(t);
  const response = await fetch(`${base}/api/speech/primary/transcriptions`, {
    method: "POST",
    headers: { authorization: "Bearer wrong-token", "content-type": "audio/webm" },
    body: Buffer.from("audio"),
  });
  assert.equal(response.status, 401);
  await response.json();
  const [line] = lines();
  assert.equal(line?.status, 401);
  assert.equal(line?.code, "unauthorized");
  assert.equal(line?.provider, "unknown");
  assert.equal(lines().length, 1);
});

test("an unauthenticated GET on the transcription path logs no transcription line", async (t) => {
  const lines = captureTranscriptionLines(t);
  const response = await fetch(`${base}/api/speech/primary/transcriptions`, {
    headers: { authorization: "Bearer wrong-token" },
  });
  assert.equal(response.status, 401);
  await response.json();
  assert.equal(lines().length, 0);
});

test("a cross-origin cookie transcription request logs one 403 line", async (t) => {
  const lines = captureTranscriptionLines(t);
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: CLIENT_TOKEN }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  assert.notEqual(cookie, "");
  const response = await fetch(`${base}/api/speech/primary/transcriptions`, {
    method: "POST",
    headers: { cookie, "content-type": "audio/webm", origin: "https://cross-origin.example" },
    body: Buffer.from("audio"),
  });
  assert.equal(response.status, 403);
  await response.json();
  const [line] = lines();
  assert.equal(line?.status, 403);
  assert.equal(line?.code, "cross-origin-forbidden");
  assert.equal(line?.provider, "primary");
  assert.equal(lines().length, 1);
});

test("an empty recording logs audio_bytes 0", async (t) => {
  const lines = captureTranscriptionLines(t);
  const response = await fetch(`${base}/api/speech/primary/transcriptions`, {
    method: "POST",
    headers: { authorization: `Bearer ${CLIENT_TOKEN}`, "content-type": "audio/webm" },
    body: Buffer.alloc(0),
  });
  assert.equal(response.status, 422);
  await response.json();
  const [line] = lines();
  assert.equal(line?.status, 422);
  assert.equal(line?.audio_bytes, 0);
  assert.equal(lines().length, 1);
});

test("a failure to write the log line does not fail the request", async (t) => {
  t.mock.method(console, "info", () => { throw new Error("log sink unavailable"); });
  const response = await post("/api/speech/primary/transcriptions", Buffer.from("audio"));
  assert.equal(response.status, 200);
  await response.json();
});
