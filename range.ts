// RFC 9110 conditional and range request handling for one representation of
// a known size. Pure: it decides status and headers; the caller streams bytes.

export type ByteRange = { start: number; end: number };

export type RangeParse =
  | { kind: "none" }
  | { kind: "range"; range: ByteRange }
  | { kind: "unsatisfiable" };

/**
 * Parse a `Range` header against a representation of `size` bytes. Only a
 * single `bytes=` range is honoured; multiple ranges, other units and
 * malformed headers are ignored, which RFC 9110 permits (serve the full 200).
 */
export function parseRange(header: string | null | undefined, size: number): RangeParse {
  if (!header) return { kind: "none" };
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!match) return { kind: "none" };
  const [, first, last] = match;
  if (first === "" && last === "") return { kind: "none" };
  if (first === "") {
    // Suffix range: the final N bytes.
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix)) return { kind: "none" };
    if (suffix === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "range", range: { start: Math.max(0, size - suffix), end: size - 1 } };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start)) return { kind: "none" };
  if (last !== "") {
    const end = Number(last);
    if (!Number.isSafeInteger(end) || end < start) return { kind: "none" };
    if (start >= size) return { kind: "unsatisfiable" };
    return { kind: "range", range: { start, end: Math.min(end, size - 1) } };
  }
  if (start >= size) return { kind: "unsatisfiable" };
  return { kind: "range", range: { start, end: size - 1 } };
}

const tags = (header: string) =>
  header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .filter(Boolean);

/** `If-None-Match` weak comparison, including `*`. */
export function noneMatch(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  const list = tags(header);
  return list.includes("*") || list.includes(etag.replace(/^W\//, ""));
}

/**
 * `If-Range` passes only on a strong match with the current ETag. A date or
 * a weak tag never matches, so the client gets the whole, current file.
 */
export function ifRangeMatches(header: string | null | undefined, etag: string): boolean {
  if (header === null || header === undefined) return true;
  const value = header.trim();
  if (!value.startsWith('"') || etag.startsWith("W/")) return false;
  return value === etag;
}

export type ResponsePlan = {
  status: 200 | 206 | 304 | 416;
  headers: Record<string, string>;
  /** Bytes to send, or null for no body (304, 416 and HEAD). */
  range: ByteRange | null;
};

export function planResponse(args: {
  method: string;
  headers: { get(name: string): string | null };
  size: number;
  etag: string;
  contentType: string;
  /** A versioned URL: its bytes never change, so caches may keep it forever. */
  immutable: boolean;
}): ResponsePlan {
  const { size, etag } = args;
  const headers: Record<string, string> = {
    "Accept-Ranges": "bytes",
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": args.immutable ? "private, max-age=31536000, immutable" : "private, max-age=60",
    "Content-Type": args.contentType,
  };
  if (args.contentType === "image/svg+xml") headers["Content-Security-Policy"] = "sandbox";
  const head = args.method.toUpperCase() === "HEAD";

  if (noneMatch(args.headers.get("if-none-match"), etag)) {
    delete headers["Content-Type"];
    return { status: 304, headers, range: null };
  }

  const rangeHeader = ifRangeMatches(args.headers.get("if-range"), etag) ? args.headers.get("range") : null;
  const parsed = parseRange(rangeHeader, size);
  if (parsed.kind === "unsatisfiable") {
    headers["Content-Range"] = `bytes */${size}`;
    headers["Content-Length"] = "0";
    return { status: 416, headers, range: null };
  }
  if (parsed.kind === "range") {
    const { start, end } = parsed.range;
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    headers["Content-Length"] = String(end - start + 1);
    return { status: 206, headers, range: head ? null : parsed.range };
  }
  headers["Content-Length"] = String(size);
  return { status: 200, headers, range: head || size === 0 ? null : { start: 0, end: size - 1 } };
}
