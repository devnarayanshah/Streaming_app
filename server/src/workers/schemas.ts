import { z } from "zod";
import { uuidSchema } from "../http/validation";

export const workerIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "Invalid worker id");

const sessionAttemptFields = {
  sessionId: uuidSchema,
  attempt: z.number().int().min(1).max(1_000_000),
  workerId: workerIdSchema,
};

export const acquireLeaseBodySchema = z.object(sessionAttemptFields).strict();

export const leaseTokenBodySchema = z
  .object({
    ...sessionAttemptFields,
    fence: z.number().int().min(1),
  })
  .strict();

// Bounded failure codes the worker may persist on `stream_sessions.error`.
// Keep arbitrary diagnostics in worker logs instead of session state.
export const workerDegradeReasonSchema = z.enum([
  "preflight_rejected",
  "probe_failed",
  "transcoder_failed",
]);

export const workerStatusBodySchema = z
  .object({
    ...sessionAttemptFields,
    fence: z.number().int().min(1),
    status: z.literal("degraded"),
    reason: workerDegradeReasonSchema,
  })
  .strict();

export type AcquireLeaseBody = z.infer<typeof acquireLeaseBodySchema>;
export type LeaseTokenBody = z.infer<typeof leaseTokenBodySchema>;
export type WorkerDegradeReason = z.infer<typeof workerDegradeReasonSchema>;
export type WorkerStatusBody = z.infer<typeof workerStatusBodySchema>;
