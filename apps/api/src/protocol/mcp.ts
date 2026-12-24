import { z } from "zod/v4";
import { API_VERSION, invoke, toErrorBody, type OpContext, type Operation } from "./registry.js";

/**
 * MCP 服务端（Streamable HTTP，无状态，仅工具能力）。
 * 每个操作就是一个同名工具；命令类工具额外需要 idempotencyKey 参数。
 */
const SUPPORTED = ["2025-06-18", "2025-03-26"];

type RpcRequest = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

const jsonSchema = (s: z.ZodType, io: "input" | "output") => {
  const { $schema: _, ...rest } = z.toJSONSchema(s, { io, unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
};

export function mcpTools(ops: readonly Operation[]) {
  return ops.map((op) => {
    const input = jsonSchema(op.input, "input") as { type: "object"; properties?: Record<string, unknown>; required?: string[] };
    if (op.kind === "command") {
      input.properties = { ...input.properties, idempotencyKey: { type: "string", maxLength: 128, description: "Unique key; retries with the same key return the original result." } };
      input.required = [...(input.required ?? []), "idempotencyKey"];
    }
    return {
      name: op.id,
      description: `${op.summary.en}\n${op.summary.zh}`,
      inputSchema: input,
      outputSchema: jsonSchema(op.output, "output"),
      annotations: { readOnlyHint: op.kind === "query", idempotentHint: true, openWorldHint: false },
    };
  });
}

/**
 * 工具清单里只列这个调用方真能用的：
 * - 没登录（/mcp 公开入口）：公开的和允许 AI 调用的（同意页、盖章这类只给人用的不列）
 * - 带授权的 AI（/mcp/buyer）：公开的查询，加上授权范围覆盖的操作；人用来登录的 auth.* 不列。
 *   不列出调了也会被拒绝的商家、后台工具，免得 AI 被几十个用不上的工具干扰
 */
export function listable(ops: readonly Operation[], ctx: Pick<OpContext, "actor" | "scopes">) {
  const agent = ctx.actor?.kind === "agent";
  return ops.filter((o) => {
    if (!agent) return o.audience.includes("public") || o.audience.includes("agent");
    if (o.id.startsWith("auth.") && o.id !== "auth.me") return false;
    if (o.audience.includes("public")) return true;
    if (!o.audience.includes("agent")) return false;
    const needed = o.scope === undefined ? [] : typeof o.scope === "string" ? [o.scope] : o.scope;
    return needed.some((sc) => ctx.scopes?.includes(sc));
  });
}

export async function handleMcp(
  body: unknown,
  ops: readonly Operation[],
  ctx: Omit<OpContext, "idempotencyKey" | "apiVersion">,
  serverInfo: { name: string; version: string },
): Promise<unknown | null> {
  const one = async (req: RpcRequest) => {
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: req.id ?? null, result });
    const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: req.id ?? null, error: { code, message } });
    if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") return fail(-32600, "invalid request");
    if (req.id === undefined) return null; // 通知，无需回复

    switch (req.method) {
      case "initialize": {
        const asked = String(req.params?.protocolVersion ?? "");
        return reply({
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions:
            "MaoMall (猫楽商城) is a zero-profit marketplace. Query tools are read-only; command tools need an idempotencyKey. Amounts are decimal strings.",
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: mcpTools(listable(ops, ctx)) });
      case "tools/call": {
        const name = String(req.params?.name ?? "");
        const op = ops.find((o) => o.id === name);
        if (!op) return fail(-32602, `unknown tool: ${name}`);
        const { idempotencyKey, ...args } = (req.params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const out = await invoke(op, args, {
            ...ctx,
            idempotencyKey: typeof idempotencyKey === "string" ? idempotencyKey : null,
            apiVersion: API_VERSION,
          });
          return reply({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out });
        } catch (err) {
          const { body } = toErrorBody(err);
          return reply({ isError: true, content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
        }
      }
      default:
        return fail(-32601, `method not found: ${req.method}`);
    }
  };

  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((r) => one(r as RpcRequest)))).filter((r) => r !== null);
    return replies.length ? replies : null;
  }
  return one(body as RpcRequest);
}
