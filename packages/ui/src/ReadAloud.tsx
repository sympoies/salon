import { createContext, type ReactNode, useEffect, useRef, useState } from "react";
import type { SpeechProviderSummary, SpeechSynthesisCapabilities } from "@agent-console/shared/speech";
import { getSpeechProviders, synthesizeReply } from "./api.ts";
import { loadSpeechEngine } from "./speechEngine.ts";

type Provider = SpeechProviderSummary & { synthesis: SpeechSynthesisCapabilities };

export const SynthesisProviders = createContext<readonly Provider[]>([]);

export function ReadAloudProvider({ children }: { children: ReactNode }) {
  const [providers, setProviders] = useState<Provider[]>([]);
  useEffect(() => {
    async function discover() {
      const items = await getSpeechProviders();
      setProviders(items.filter((item): item is Provider => Boolean(item.synthesis)));
    }
    void discover().catch(() => { /* Keep the action hidden when discovery fails. */ });
  }, []);
  return <SynthesisProviders.Provider value={providers}>{children}</SynthesisProviders.Provider>;
}

// Multiple conversation panes can be visible in the same window.
let stopActive: (() => void) | undefined;

export function ReadAloud({ providers, text }: { providers: readonly Provider[]; text: string }) {
  const [status, setStatus] = useState("");
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stop.current?.(), []);

  async function play() {
    stopActive?.();
    const provider = providers.find(item => loadSpeechEngine(item.id)) ?? providers[0];
    if (!provider) return setStatus("No speech provider");
    if (text.length > provider.synthesis.max_text_length) return setStatus("Reply too long");

    const request = new AbortController();
    let context: AudioContext | undefined;
    function finish(message = "") {
      if (request.signal.aborted) return;
      request.abort();
      void context?.close();
      stopActive = stop.current = undefined;
      setStatus(message);
    }
    stopActive = stop.current = finish;
    setStatus("Loading…");
    try {
      // Resume within the click gesture, before waiting for the edge.
      context = new AudioContext();
      const [pcm] = await Promise.all([synthesizeReply(provider.id, text, request.signal), context.resume()]);
      if (request.signal.aborted) return;
      if (typeof pcm === "string") return finish(pcm);
      const buffer = context.createBuffer(1, pcm.byteLength / 2, 8000);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => finish();
      source.start();
      setStatus("Playing");
    } catch {
      finish("Read aloud failed");
    }
  }

  const active = status === "Playing" || status === "Loading…";
  return <div className="read-aloud">
    <button type="button" onClick={active ? () => stop.current?.() : play}>{active ? "Stop" : "Read aloud"}</button>
    <span role="status">{status}</span>
  </div>;
}
