/** The reason shown when a chunk cannot be synthesized, from the edge's error code. */
export function readAloudFailureReason(code: string | null, status: number | null): string {
  switch (code) {
    case "speech-provider-not-found":
    case "synthesis-not-offered": return "No speech provider";
    case "synthesis-input-too-large": return "A sentence was too long for the speech service";
    case "speech-provider-busy": return "The speech service is busy, try again shortly";
    case "speech-provider-unavailable": return "The speech service is unavailable";
    case "speech-provider-rejected": return "The speech service rejected the text";
    case "invalid-provider-audio": return "The speech service returned unusable audio";
    case "unsupported-synthesis-voice":
    case "unsupported-synthesis-format":
    case "invalid-synthesis-request": return "The speech request was not accepted";
    default: return status === null ? "Could not reach the speech service" : `Read aloud failed (HTTP ${status})`;
  }
}
