// RPC contract between server.ts and the bb.host worker (host.ts) that runs
// on the machine holding the file. Both methods only read, so bb may retry.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { CONTROL_CHARS, SAFE_PREVIEW_MIMES, VERSION_PATTERN } from "./security.ts";

/** Host-side previews larger than this are dropped; the server serves the original instead. */
export const MAX_PREVIEW_BYTES = 3 * 1024 * 1024;
/** Exact upper bound on base64 characters representing `MAX_PREVIEW_BYTES`. */
export const MAX_PREVIEW_BASE64_CHARS = Math.ceil(MAX_PREVIEW_BYTES / 3) * 4;

const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => value.startsWith("/") && !value.endsWith("/") && !value.includes("\\") && !CONTROL_CHARS.test(value) && !value.split("/").includes(".."),
    "Expected a clean absolute file path",
  );

/** `${mtimeMs}-${sizeBytes}`: changes whenever the file is rewritten. */
const version = z.string().regex(VERSION_PATTERN);

/** For workspace and thread-storage files: the folder the file must stay inside, symlinks resolved. */
const rootDir = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => value.startsWith("/") && !value.includes("\\") && !CONTROL_CHARS.test(value) && !value.split("/").includes(".."),
    "Expected a clean absolute directory path",
  )
  .nullable();

const safeMime = z.enum(SAFE_PREVIEW_MIMES);
const safeBase64 = z.string().max(MAX_PREVIEW_BASE64_CHARS);
const stat = { version, sizeBytes: z.number().int().nonnegative(), mtimeMs: z.number() };

export const hostContract = defineRpcContract({
  inspectAndPreview: {
    experimental_retryable: true,
    input: z
      .object({
        path: absolutePath,
        rootDir,
        knownVersion: version.nullable(),
        maxDim: z.number().int().min(64).max(8192),
        quality: z.number().int().min(30).max(100),
        wantPreview: z.boolean(),
      })
      .strict(),
    output: z.discriminatedUnion("unchanged", [
      z.object({ unchanged: z.literal(true), ...stat }).strict(),
      z
        .object({
          unchanged: z.literal(false),
          ...stat,
          width: z.number().int().positive().nullable(),
          height: z.number().int().positive().nullable(),
          spoofed: z.boolean().optional(),
          preview: z
            .object({ base64: safeBase64, mime: safeMime, width: z.number().int().positive().nullable(), height: z.number().int().positive().nullable() })
            .strict()
            .nullable(),
        })
        .strict(),
    ]),
  },
  probeVideo: {
    experimental_retryable: true,
    input: z.object({ path: absolutePath, rootDir, knownVersion: version.nullable(), wantPoster: z.boolean() }).strict(),
    output: z.discriminatedUnion("unchanged", [
      z.object({ unchanged: z.literal(true), ...stat }).strict(),
      z
        .object({
          unchanged: z.literal(false),
          ...stat,
          moovAtEnd: z.boolean().nullable(),
          width: z.number().int().positive().nullable(),
          height: z.number().int().positive().nullable(),
          durationSec: z.number().positive().nullable(),
          fps: z.number().positive().nullable(),
          codec: z.string().max(64).nullable(),
          spoofed: z.boolean().optional(),
          poster: z.object({ base64: safeBase64, mime: safeMime }).strict().nullable(),
        })
        .strict(),
    ]),
  },
});

export type HostContract = typeof hostContract;
