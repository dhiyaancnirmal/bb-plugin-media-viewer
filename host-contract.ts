// RPC contract between server.ts and the bb.host worker (host.ts) that runs
// on the machine holding the file. Both methods only read, so bb may retry.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/") && !value.includes("\0") && !value.split("/").includes(".."), "Expected a clean absolute path");

/** `${mtimeMs}-${sizeBytes}`: changes whenever the file is rewritten. */
const version = z.string().max(64);

/** For workspace and thread-storage files: the folder the file must stay inside, symlinks resolved. */
const rootDir = absolutePath.nullable();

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
          width: z.number().int().nullable(),
          height: z.number().int().nullable(),
          preview: z.object({ base64: z.string(), mime: z.string(), width: z.number().int().nullable(), height: z.number().int().nullable() }).strict().nullable(),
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
          width: z.number().int().nullable(),
          height: z.number().int().nullable(),
          durationSec: z.number().nullable(),
          fps: z.number().nullable(),
          codec: z.string().nullable(),
          poster: z.object({ base64: z.string(), mime: z.string() }).strict().nullable(),
        })
        .strict(),
    ]),
  },
});

export type HostContract = typeof hostContract;

/** Host-side previews larger than this are dropped; the server serves the original instead. */
export const MAX_PREVIEW_BYTES = 3 * 1024 * 1024;
