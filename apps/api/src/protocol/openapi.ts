import { z } from "zod/v4";
import { API_VERSION, errorSchema, type Operation } from "./registry.js";

const schema = (s: z.ZodType, io: "input" | "output") => {
  const { $schema: _, ...rest } = z.toJSONSchema(s, { io, unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
};

/** 由操作注册表生成 OpenAPI 3.1 文档 */
export function openApiDocument(ops: readonly Operation[], serverUrl: string, sourceUrl: string) {
  const paths: Record<string, unknown> = {};
  for (const op of ops) {
    const input = schema(op.input, "input") as { properties?: Record<string, unknown>; required?: string[] };
    const responses = {
      "200": { description: "OK", content: { "application/json": { schema: schema(op.output, "output") } } },
      default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
    };
    const common = {
      operationId: op.id,
      summary: op.summary.en,
      description: `${op.summary.en}\n\n${op.summary.zh}`,
      tags: [op.id.split(".")[0]],
      "x-maollar-audience": op.audience,
      responses,
    };
    paths[`/v1/${op.id}`] =
      op.kind === "query"
        ? {
            get: {
              ...common,
              parameters: Object.entries(input.properties ?? {}).map(([name, s]) => ({
                name,
                in: "query",
                required: input.required?.includes(name) ?? false,
                schema: s,
              })),
            },
          }
        : {
            post: {
              ...common,
              parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", maxLength: 128 } }],
              requestBody: { required: true, content: { "application/json": { schema: input } } },
            },
          };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Maollar API",
      version: API_VERSION,
      description: "Zero-profit cross-border marketplace. Every operation is also exposed as an MCP tool at /mcp.",
      license: { name: "AGPL-3.0-only", identifier: "AGPL-3.0-only" },
      "x-source-code": sourceUrl,
    },
    servers: [{ url: serverUrl }],
    paths,
    components: { schemas: { Error: schema(errorSchema, "output") } },
  };
}
