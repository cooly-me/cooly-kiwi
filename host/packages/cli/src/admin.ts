import { z } from "zod";
import type { Io } from "./io.js";

/** The MCP protocol revision the CLI speaks to a deployment's stateless endpoint. */
export const MCP_PROTOCOL = "2025-06-18";

const rpcSchema = z.object({
  result: z
    .object({
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
      isError: z.boolean().optional(),
    })
    .optional(),
  error: z.object({ message: z.string() }).optional(),
});

export class AdminError extends Error {
  override readonly name = "AdminError";
}

/** The JSON-RPC message of an answer sent as JSON or as one server-sent event. */
function message(contentType: string | null, body: string): unknown {
  if (contentType?.includes("text/event-stream") === true) {
    const data = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    return JSON.parse(data) as unknown;
  }
  return JSON.parse(body) as unknown;
}

/**
 * Calls `kiwi_admin` on the deployment's MCP endpoint with an admin's bearer credential and
 * returns its answer. A refusal (not an admin, a missing scope, an unknown agent) is an
 * `AdminError` with the deployment's words.
 */
export function callAdmin(
  io: Io,
  origin: string,
  credential: string,
  args: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  return callTool(io, origin, credential, "kiwi_admin", args, "sign in again");
}

/**
 * Calls one of the deployment's tools with a bearer credential and returns its answer; a
 * refusal is an `AdminError` with the deployment's words, and a refused credential one that
 * ends with `refused` (what to do about it).
 */
export async function callTool(
  io: Io,
  origin: string,
  credential: string,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  refused: string,
): Promise<unknown> {
  const response = await io.fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL,
      authorization: `Bearer ${credential}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  if (response.status === 401) {
    throw new AdminError(`${origin} refused the credential: ${refused}`);
  }
  if (!response.ok) {
    throw new AdminError(`${origin}/mcp answered ${response.status}`);
  }
  let parsed: z.infer<typeof rpcSchema>;
  try {
    const result = rpcSchema.safeParse(
      message(response.headers.get("content-type"), await response.text()),
    );
    if (!result.success) throw new Error("unexpected shape");
    parsed = result.data;
  } catch {
    throw new AdminError(`${origin}/mcp answered with something other than an MCP result`);
  }
  if (parsed.error !== undefined) {
    throw new AdminError(parsed.error.message);
  }
  const text = parsed.result?.content.find((item) => item.type === "text")?.text ?? "";
  if (parsed.result?.isError === true) {
    throw new AdminError(text || `${tool} refused the call`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AdminError(`${tool} answered ${text.slice(0, 200)}`);
  }
}
