import { describe, expect, it } from "vitest";
import { ifRangeMatches, noneMatch, parseRange, planResponse } from "../range.ts";

describe("parseRange", () => {
  const size = 1000;
  it.each([
    ["bytes=0-99", { start: 0, end: 99 }],
    ["bytes=500-", { start: 500, end: 999 }],
    ["bytes=-100", { start: 900, end: 999 }],
    ["bytes=-5000", { start: 0, end: 999 }],
    ["bytes=900-5000", { start: 900, end: 999 }],
    [" bytes = 10 - 20 ", { start: 10, end: 20 }],
  ])("%s", (header, range) => {
    expect(parseRange(header, size)).toEqual({ kind: "range", range });
  });

  it.each(["bytes=1000-", "bytes=1500-1600", "bytes=-0"])("%s is unsatisfiable", (header) => {
    expect(parseRange(header, size)).toEqual({ kind: "unsatisfiable" });
  });

  it.each([null, "", "bytes=", "bytes=-", "items=0-10", "bytes=20-10", "bytes=a-b", "bytes=0-10,20-30", "bytes=99999999999999999999-"])(
    "%s is ignored (full response)",
    (header) => {
      expect(parseRange(header, size)).toEqual({ kind: "none" });
    },
  );

  it("an empty representation satisfies no range", () => {
    expect(parseRange("bytes=0-", 0)).toEqual({ kind: "unsatisfiable" });
  });
});

describe("conditional headers", () => {
  const etag = '"123-456"';
  it("If-None-Match matches exact, weak and wildcard tags", () => {
    expect(noneMatch('"other", "123-456"', etag)).toBe(true);
    expect(noneMatch('W/"123-456"', etag)).toBe(true);
    expect(noneMatch("*", etag)).toBe(true);
    expect(noneMatch('"other"', etag)).toBe(false);
    expect(noneMatch(null, etag)).toBe(false);
  });

  it("If-Range needs a strong exact match; dates never match", () => {
    expect(ifRangeMatches(null, etag)).toBe(true);
    expect(ifRangeMatches(etag, etag)).toBe(true);
    expect(ifRangeMatches('"stale"', etag)).toBe(false);
    expect(ifRangeMatches('W/"123-456"', etag)).toBe(false);
    expect(ifRangeMatches("Wed, 21 Oct 2015 07:28:00 GMT", etag)).toBe(false);
  });
});

describe("planResponse", () => {
  const plan = (headers: Record<string, string>, extra: { method?: string; immutable?: boolean; contentType?: string } = {}) =>
    planResponse({
      method: extra.method ?? "GET",
      headers: new Headers(headers),
      size: 1000,
      etag: '"v1"',
      contentType: extra.contentType ?? "video/mp4",
      immutable: extra.immutable ?? false,
    });

  it("serves 206 with Content-Range for a satisfiable range", () => {
    const result = plan({ range: "bytes=100-199" });
    expect(result.status).toBe(206);
    expect(result.range).toEqual({ start: 100, end: 199 });
    expect(result.headers).toMatchObject({ "Content-Range": "bytes 100-199/1000", "Content-Length": "100", "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff" });
  });

  it("serves 416 with the total size for an unsatisfiable range", () => {
    const result = plan({ range: "bytes=2000-" });
    expect(result.status).toBe(416);
    expect(result.range).toBeNull();
    expect(result.headers["Content-Range"]).toBe("bytes */1000");
  });

  it("answers 304 to a matching If-None-Match before looking at Range", () => {
    expect(plan({ "if-none-match": '"v1"', range: "bytes=0-1" })).toMatchObject({ status: 304, range: null });
  });

  it("ignores Range when If-Range is stale", () => {
    expect(plan({ "if-range": '"v0"', range: "bytes=0-9" })).toMatchObject({ status: 200, range: { start: 0, end: 999 } });
    expect(plan({ "if-range": '"v1"', range: "bytes=0-9" })).toMatchObject({ status: 206, range: { start: 0, end: 9 } });
  });

  it("HEAD reports headers without a body", () => {
    const result = plan({ range: "bytes=0-9" }, { method: "HEAD" });
    expect(result.status).toBe(206);
    expect(result.range).toBeNull();
  });

  it("versioned URLs are immutable; unversioned ones revalidate soon", () => {
    expect(plan({}, { immutable: true }).headers["Cache-Control"]).toBe("private, max-age=31536000, immutable");
    expect(plan({}).headers["Cache-Control"]).toBe("private, max-age=60");
  });

  it("sandboxes SVG", () => {
    expect(plan({}, { contentType: "image/svg+xml" }).headers["Content-Security-Policy"]).toBe("sandbox");
    expect(plan({}).headers["Content-Security-Policy"]).toBeUndefined();
  });
});
