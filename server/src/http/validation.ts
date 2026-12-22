import { z } from "zod";
import { errorBody, type ApiErrorBody } from "./errors";

export const uuidSchema = z.uuid("Invalid UUID");
export const uuidParamSchema = z.object({ id: uuidSchema }).strict();

export function validationErrorBody(error: z.ZodError): ApiErrorBody {
  return errorBody(
    "invalid_request",
    "Invalid request",
    error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    })),
  );
}

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; body: ApiErrorBody };

export function parseInput<T>(schema: z.ZodType<T>, input: unknown): ParseResult<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, body: validationErrorBody(parsed.error) };
  }
  return { ok: true, value: parsed.data };
}

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): ParseResult<T> {
  return parseInput(schema, body ?? {});
}
