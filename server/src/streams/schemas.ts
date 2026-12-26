import { z } from "zod";
import { uuidSchema } from "../http/validation";

export const createStreamBodySchema = z
  .object({
    title: z.string().trim().max(140).optional(),
  })
  .strict();

export type CreateStreamBody = z.infer<typeof createStreamBodySchema>;

export const viewerHeartbeatBodySchema = z
  .object({
    viewerId: uuidSchema,
  })
  .strict();

export type ViewerHeartbeatBody = z.infer<typeof viewerHeartbeatBodySchema>;
