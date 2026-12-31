// Ogg page segment lengths delimit packets even when the payload contains "OggS".
export function opusDuration(bytes: Uint8Array): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let preSkip = 0;
  for (let offset = 0; offset + 27 <= bytes.length;) {
    if (view.getUint32(offset) !== 0x4f676753 || bytes[offset + 4] !== 0) return;
    const payload = offset + 27 + view.getUint8(offset + 26);
    if (payload > bytes.length) return;
    let end = payload;
    for (let segment = offset + 27; segment < payload; segment++) end += view.getUint8(segment);
    if (end > bytes.length) return;
    if (offset === 0) {
      if (end - payload < 19 || new TextDecoder().decode(bytes.subarray(payload, payload + 8)) !== "OpusHead") return;
      preSkip = view.getUint16(payload + 10, true);
    }
    if (view.getUint8(offset + 5) & 4) {
      const samples = Number(view.getBigInt64(offset + 6, true)) - preSkip;
      return end === bytes.length && samples > 0 ? samples / 48000 : undefined;
    }
    offset = end;
  }
}
