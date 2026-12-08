// Shared RPC contract and payload types between server.ts and the frontend app.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const sourceSchema = z
  .object({
    kind: z.enum(["host", "thread-storage", "workspace"]),
    threadId: z.string().min(1).nullable(),
    environmentId: z.string().min(1).nullable(),
    projectId: z.string().min(1).nullable(),
    hostId: z.string().min(1).nullable(),
  })
  .strict();
export type MediaSource = z.infer<typeof sourceSchema>;

export const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workspace"), environmentId: z.string(), path: z.string() }).strict(),
  z.object({ kind: z.literal("host"), hostId: z.string(), path: z.string() }).strict(),
  z.object({ kind: z.literal("thread-storage"), threadId: z.string(), path: z.string() }).strict(),
]);
export type Target = z.infer<typeof targetSchema>;

const kindSchema = z.enum(["image", "video", "audio"]);
const nullableUrl = z.string().nullable();

export const itemSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: kindSchema,
    version: z.string().nullable(),
    sizeBytes: z.number().nullable(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    durationSec: z.number().nullable(),
    fps: z.number().nullable(),
    codec: z.string().nullable(),
    moovAtEnd: z.boolean().nullable(),
    hostLabel: z.string().nullable(),
    isLocalHost: z.boolean(),
    cacheState: z.enum(["hit", "warming", "pass-through"]),
    urls: z
      .object({
        original: z.string(),
        preview: nullableUrl,
        faststart: nullableUrl,
        poster: nullableUrl,
        sprite: nullableUrl,
        compat: nullableUrl,
        /** BB's own file route: the fallback if the plugin route fails. */
        direct: z.string(),
      })
      .strict(),
    previewMaxDim: z.number().nullable(),
    spriteMeta: z.object({ cols: z.number(), count: z.number(), thumbWidth: z.number(), thumbHeight: z.number() }).strict().nullable(),
    /** Work still running that may change this item (metadata, faststart, sprite, compat). */
    pending: z.boolean(),
    target: targetSchema.nullable(),
  })
  .strict();
export type MediaItem = z.infer<typeof itemSchema>;

export const siblingSchema = z
  .object({
    /** Null outside the window around the opened file; resolve by `path`. */
    id: z.string().nullable(),
    name: z.string(),
    kind: kindSchema,
    /** Source-relative path to pass back to `resolvePrimary`. */
    path: z.string(),
    target: targetSchema.nullable(),
    previewUrl: nullableUrl,
    originalUrl: nullableUrl,
  })
  .strict();
export type SiblingStub = z.infer<typeof siblingSchema>;

const fileInput = z.object({ source: sourceSchema, path: z.string().min(1).max(4096) }).strict();
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
// BB turns omitted RPC input (`undefined`) into `null`, so accept `{}`, `null` or `undefined`.
const emptyInput = z.object({}).strict().nullish();

export const rpcContract = defineRpcContract({
  resolvePrimary: { input: fileInput, output: z.object({ item: itemSchema }).strict() },
  listSiblings: {
    input: fileInput,
    output: z.object({ items: z.array(siblingSchema), index: z.number().int().nonnegative() }).strict(),
  },
  prefetch: { input: z.object({ ids: z.array(idSchema).max(2) }).strict(), output: z.object({ queued: z.number().int() }).strict() },
  status: { input: z.object({ id: idSchema }).strict(), output: z.object({ item: itemSchema }).strict() },
  cacheStats: {
    input: emptyInput,
    output: z.object({ entries: z.number(), bytes: z.number(), hits: z.number(), misses: z.number(), maxBytes: z.number(), backgroundJobs: z.number() }).strict(),
  },
  clearCache: { input: emptyInput, output: z.object({ entries: z.number(), bytes: z.number() }).strict() },
});
