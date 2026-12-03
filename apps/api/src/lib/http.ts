import type { Context } from "hono";
import { ZodError, type ZodTypeAny, type z } from "zod";

/** 业务错误：code 为稳定的英文错误码，前端据此显示本地化文案。 */
export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 503,
    readonly code: string,
    message?: string,
    readonly detail?: unknown,
  ) {
    super(message ?? code);
  }
}

export function errorResponse(c: Context, err: unknown) {
  if (err instanceof HttpError) {
    return c.json({ error: { code: err.code, message: err.message, detail: err.detail ?? null } }, err.status);
  }
  if (err instanceof ZodError) {
    return c.json({ error: { code: "invalid_input", message: "invalid input", detail: err.flatten() } }, 422);
  }
  console.error(err);
  return c.json({ error: { code: "internal_error", message: "internal error", detail: null } }, 500);
}

export async function readJson<S extends ZodTypeAny>(c: Context, schema: S): Promise<z.infer<S>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  return schema.parse(body);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
