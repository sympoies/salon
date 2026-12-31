import { useEffect, useRef, useState } from "react";
import type { ConversationAudio } from "@agent-console/shared/conversation-audio";
import { opusDuration } from "./opusDuration.ts";
import { withRequestDeadline } from "./requestDeadline.ts";
import { appFetch } from "./runtime.ts";

const temporary = "Temporary failure";
const unplayable = "Can't play this audio on this device";
let requested: HTMLAudioElement | undefined;
let active: HTMLAudioElement | undefined;

async function refusal(response: Response) {
  if (response.status >= 500) return temporary;
  const { error } = await response.json().catch(() => ({}));
  if (response.status === 404 && error?.code === "history-audio-deleted") return "The file was deleted";
  if (response.status === 422) {
    switch (error?.reason) {
      case "outside-allowed-roots": return "The file is outside the folders this session may play from";
      case "unsupported-type": return "The file type is not supported";
      case "too-large": return "The file is too large";
      case "source-changed": return "The file changed after it was sent";
    }
  }
  return "The audio is not available";
}

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2,"0")}`;
}

export function ConversationAudioPlayer({ machine, history, file }: {
  machine: string; history: string; file: ConversationAudio;
}) {
  const element = useRef<HTMLAudioElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [duration, setDuration] = useState(NaN);
  const [opus, setOpus] = useState<number>();
  const unreliable = opus !== undefined && (!Number.isFinite(duration) || Math.abs(duration - opus) >= 0.5);
  const length = unreliable ? opus : duration;

  useEffect(() => {
    const audio = element.current!;
    return () => {
      pending.current?.abort();
      if (requested === audio) requested = undefined;
      if (active === audio) active = undefined;
      audio.pause();
      if (audio.src) {
        URL.revokeObjectURL(audio.src);
        audio.removeAttribute("src");
        audio.load();
      }
    };
  }, []);

  async function toggle() {
    const audio = element.current!;
    if (pending.current) return;
    if (!audio.paused) { audio.pause(); return; }
    requested = audio;
    if (!audio.src) {
      const controller = new AbortController();
      pending.current = controller;
      setLoading(true);
      setError("");
      try {
        const result = await withRequestDeadline(async signal => {
          const response = await appFetch(`/api/history/sessions/${encodeURIComponent(machine)}/${encodeURIComponent(history)}/audio/${encodeURIComponent(file.id)}`,
            {signal, cache:"no-store"});
          if (!response.ok) return refusal(response);
          const type = response.headers.get("content-type")!;
          if (!audio.canPlayType(type)) return unplayable;
          return {type, bytes: await response.arrayBuffer()};
        }, 30_000, controller.signal);
        if (controller.signal.aborted) return;
        if (typeof result === "string") { setError(result); return; }
        const {type, bytes} = result;
        setOpus(opusDuration(new Uint8Array(bytes)));
        audio.src = URL.createObjectURL(new Blob([bytes], {type}));
        setLoaded(true);
      } catch {
        if (!controller.signal.aborted) setError(temporary);
        return;
      } finally {
        pending.current = null;
        setLoading(false);
      }
    }
    // An earlier fetch may finish after another player was pressed.
    if (requested !== audio) return;
    if (active !== audio) active?.pause();
    active = audio;
    try { await audio.play(); }
    catch (cause) {
      // After a slow fetch the browser may require a fresh user gesture.
      if (cause instanceof DOMException && (cause.name === "NotAllowedError" || cause.name === "AbortError")) return;
      if (active === audio) setError(unplayable);
    }
  }

  const { original_name: name, bytes } = file;
  const size = bytes === undefined ? "" : bytes < 1024 ? `${bytes} B` : `${Number((bytes / 1024).toFixed(1))} KB`;
  const action = loading ? "Loading" : error ? "Retry" : playing ? "Pause" : "Play";
  return <div className="conversation-audio">
    <audio ref={element} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
      onError={() => setError(unplayable)} onTimeUpdate={event => setElapsed(event.currentTarget.currentTime)}
      onDurationChange={event => setDuration(event.currentTarget.duration)} />
    <div>{name} <small>{size}</small></div>
    {error && <span role="status">{error}</span>}
    {(!error || error === temporary) && <div className="conversation-audio-controls">
      <button type="button" aria-label={`${action} ${name}`} aria-disabled={loading} onClick={toggle}>{action}</button>
      {loaded && !error && <>
        <span>{clock(elapsed)}{Number.isFinite(length) && ` / ${clock(length)}`}</span>
        {!unreliable && duration > 0 && Number.isFinite(duration) && <input className="conversation-audio-seek" type="range" aria-label={`Seek ${name}`}
          min={0} max={duration} step="0.1" value={elapsed} onInput={event => {
            element.current!.currentTime = event.currentTarget.valueAsNumber;
          }} />}
      </>}
    </div>}
  </div>;
}
