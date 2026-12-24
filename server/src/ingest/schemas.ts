import { z } from "zod";

export const mediaMtxActionSchema = z.enum([
  "publish",
  "read",
  "playback",
  "api",
  "metrics",
  "pprof",
  "ui",
]);

// MediaMTX sends a JSON document with these fields to the auth hook. Keep the
// object loose so adding fields in a newer MediaMTX does not break auth.
export const mediaMtxAuthSchema = z
  .object({
    action: mediaMtxActionSchema,
    path: z.string().default(""),
    protocol: z.string().nullable().optional(),
    id: z.string().nullable().optional(),
    user: z.string().nullable().optional(),
    password: z.string().nullable().optional(),
    token: z.string().nullable().optional(),
    ip: z.string().nullable().optional(),
    query: z.string().nullable().optional(),
  })
  .loose();

export type MediaMtxAuth = z.infer<typeof mediaMtxAuthSchema>;
