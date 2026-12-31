// One packet per segment. Each Opus silence packet lasts 20 ms.
export function opusFile(channels = 1, preSkip = 0) {
  function page(sequence: number, flags: number, granule: number, packets: Buffer[]) {
    const header = Buffer.alloc(27);
    header.write("OggS");
    header[5] = flags;
    header.writeBigUInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(1, 14);
    header.writeUInt32LE(sequence, 18);
    header[26] = packets.length;
    const bytes = Buffer.concat([header, Buffer.from(packets.map(packet => packet.length)), ...packets]);
    let crc = 0;
    for (const byte of bytes) {
      crc ^= byte << 24;
      for (let i = 0; i < 8; i++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
    }
    bytes.writeUInt32LE(crc >>> 0, 22);
    return bytes;
  }
  const head = Buffer.alloc(19);
  head.write("OpusHead");
  head[8] = 1;
  head[9] = channels;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(48000, 12);
  const tags = Buffer.alloc(16);
  tags.write("OpusTags");
  const silence = Array.from({length:50}, () => Buffer.from([0xf8, 0xff, 0xfe]));
  return Buffer.concat([page(0, 2, 0, [head]), page(1, 0, 0, [tags]),
    ...Array.from({length:8}, (_, i) => page(i + 2, i === 7 ? 4 : 0, (i + 1) * 48000, silence))]);
}
