import { describe, expect, it } from "vitest";
import { inspectMp4, inspectMp4Buffer } from "../mp4.ts";
import { box, mp4 } from "./fixtures.ts";

describe("inspectMp4", () => {
  it("faststart: moov before mdat", async () => {
    const bytes = mp4(["ftyp", "moov", "mdat"]);
    expect(await inspectMp4Buffer(bytes)).toEqual({ isMp4: true, moovOffset: 24, mdatOffset: 24 + 64, moovAtEnd: false });
  });

  it("end moov: ftyp, free, mdat, moov", async () => {
    const layout = await inspectMp4Buffer(mp4(["ftyp", "free", "mdat", "moov"]));
    expect(layout.moovAtEnd).toBe(true);
    expect(layout.moovOffset).toBeGreaterThan(layout.mdatOffset!);
  });

  it("follows a 64-bit largesize mdat without reading its payload", async () => {
    // A 5 GiB mdat declared with size=1 + largesize; moov sits right after it.
    const large = 5 * 2 ** 30;
    const ftyp = box("ftyp", 16);
    const mdatHeader = new Uint8Array(16);
    const view = new DataView(mdatHeader.buffer);
    view.setUint32(0, 1);
    mdatHeader.set(new TextEncoder().encode("mdat"), 4);
    view.setUint32(8, Math.floor(large / 2 ** 32));
    view.setUint32(12, large % 2 ** 32);
    const moov = box("moov", 32);
    const reads: number[] = [];
    const layout = await inspectMp4((offset, length) => {
      reads.push(offset);
      if (offset === 0) return ftyp.subarray(0, length);
      if (offset === ftyp.length) return mdatHeader;
      if (offset === ftyp.length + large) return moov.subarray(0, length);
      return new Uint8Array();
    }, ftyp.length + large + moov.length);
    expect(layout).toEqual({ isMp4: true, moovOffset: ftyp.length + large, mdatOffset: ftyp.length, moovAtEnd: true });
    expect(reads).toEqual([0, ftyp.length, ftyp.length + large]);
  });

  it("truncated file with only ftyp: layout unknown", async () => {
    expect(await inspectMp4Buffer(box("ftyp", 24))).toMatchObject({ isMp4: true, moovAtEnd: null });
  });

  it("truncated mid-header and corrupt sizes stop safely", async () => {
    const bytes = mp4(["ftyp", "mdat"]).subarray(0, 30);
    expect((await inspectMp4Buffer(bytes, 10_000)).isMp4).toBe(true);
    const corrupt = box("ftyp", 24);
    new DataView(corrupt.buffer).setUint32(0, 3);
    expect(await inspectMp4Buffer(corrupt)).toMatchObject({ isMp4: true, moovAtEnd: null });
  });

  it("an mdat with no moov yet (copy in progress) is unknown, not end-moov", async () => {
    expect(await inspectMp4Buffer(mp4(["ftyp", "mdat"]))).toMatchObject({ isMp4: true, moovAtEnd: null });
  });

  it("a box claiming more bytes than the file has ends the walk", async () => {
    const bytes = mp4(["ftyp", "mdat", "moov"]);
    expect(await inspectMp4Buffer(bytes.subarray(0, bytes.length - 4))).toMatchObject({ moovAtEnd: null });
  });

  it("non-MP4 data is not an MP4", async () => {
    expect(await inspectMp4Buffer(new TextEncoder().encode("\x89PNG\r\n\x1a\n not a movie at all"))).toEqual({
      isMp4: false,
      moovOffset: null,
      mdatOffset: null,
      moovAtEnd: null,
    });
  });
});
