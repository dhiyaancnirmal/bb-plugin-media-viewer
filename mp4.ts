// Pure-JS MP4/MOV top-level box walker. It reads only box headers (8 or 16
// bytes each), so finding whether `moov` sits after `mdat` costs a handful of
// tiny reads however large the file is.

export type ReadAt = (offset: number, length: number) => Promise<Uint8Array> | Uint8Array;

export type Mp4Layout = {
  /** The data starts like an ISO-BMFF/QuickTime file. */
  isMp4: boolean;
  moovOffset: number | null;
  mdatOffset: number | null;
  /**
   * `true` when `moov` follows `mdat` (the player must fetch the file's end
   * before the first frame), `false` when it precedes it, `null` when unknown.
   */
  moovAtEnd: boolean | null;
};

const KNOWN = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide", "uuid", "pdin", "moof", "mfra", "meta", "styp", "sidx", "pnot", "PICT"]);
const MAX_BOXES = 64;

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

export async function inspectMp4(readAt: ReadAt, fileSize: number): Promise<Mp4Layout> {
  const layout: Mp4Layout = { isMp4: false, moovOffset: null, mdatOffset: null, moovAtEnd: null };
  if (!Number.isFinite(fileSize) || fileSize < 8) return layout;
  let offset = 0;
  for (let index = 0; index < MAX_BOXES && offset + 8 <= fileSize; index++) {
    const header = await readAt(offset, 16);
    if (header.length < 8) break;
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    let size = view.getUint32(0);
    const type = fourcc(header, 4);
    if (index === 0) {
      if (!KNOWN.has(type)) return layout;
      layout.isMp4 = true;
    }
    if (size === 1) {
      // 64-bit largesize follows the type.
      if (header.length < 16) break;
      size = view.getUint32(8) * 2 ** 32 + view.getUint32(12);
      if (!Number.isSafeInteger(size) || size < 16) break;
    } else if (size === 0) {
      // Box extends to the end of the file.
      size = fileSize - offset;
    } else if (size < 8) {
      break;
    }
    // A box that claims to run past the end means a truncated or corrupt file.
    if (!Number.isSafeInteger(offset + size) || offset + size > fileSize) break;
    if (type === "moov" && layout.moovOffset === null) layout.moovOffset = offset;
    if (type === "mdat" && layout.mdatOffset === null) layout.mdatOffset = offset;
    if (layout.moovOffset !== null && layout.mdatOffset !== null) break;
    offset += size;
  }
  // Only a `moov` actually found is evidence; a file whose walk never reached
  // one is incomplete, not "moov at end".
  if (layout.moovOffset !== null) layout.moovAtEnd = layout.mdatOffset !== null && layout.moovOffset > layout.mdatOffset;
  return layout;
}

/** Inspect a buffer that holds the whole file (or at least its box headers). */
export function inspectMp4Buffer(bytes: Uint8Array, fileSize = bytes.length): Promise<Mp4Layout> {
  return inspectMp4((offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length)), fileSize);
}
