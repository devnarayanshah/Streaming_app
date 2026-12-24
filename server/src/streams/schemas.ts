import { z } from "zod";

export const createStreamBodySchema = z
  .object({
    title: z.string().trim().max(140).optional(),
  })
  .strict();

export type CreateStreamBody = z.infer<typeof createStreamBodySchema>;
