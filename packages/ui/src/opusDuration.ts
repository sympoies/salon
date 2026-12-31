// Ogg page segment lengths delimit packets even when the payload contains "OggS".
export function opusDuration(bytes: Uint8Array): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let preSkip = 0;
  let granule = 0;
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 27 > bytes.length) return;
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
    // Some recorders omit the end flag. A page with no completed packet has position -1.
    const position = view.getBigInt64(offset + 6, true);
    if (position >= 0) granule = Number(position);
    offset = end;
  }
  return granule > preSkip ? (granule - preSkip) / 48000 : undefined;
}
