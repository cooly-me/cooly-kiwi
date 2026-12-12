import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { SessionServer } from "../mcp/server.js";

/** A JSON-RPC answer of an MCP session. */
export interface SessionAnswer {
  readonly result?: { readonly [key: string]: unknown };
  readonly error?: { readonly code: number; readonly message: string };
}

/** A tool call's answer: its text, its JSON when the text is JSON, and its structured content. */
export interface SessionToolAnswer {
  readonly isError: boolean;
  readonly text: string;
  readonly json: Record<string, unknown> | null;
  readonly structured: Record<string, unknown> | null;
}

/** An MCP client session to one server, over an in-memory transport (stdio's protocol). */
export interface McpTestSession {
  request(method: string, params?: Record<string, unknown>): Promise<SessionAnswer>;
  /** `initialize` and `notifications/initialized`; answers the server's `initialize` result. */
  initialize(): Promise<SessionAnswer>;
  tool(name: string, args: Record<string, unknown>): Promise<SessionToolAnswer>;
  /** The names of the tools `tools/list` answers now. */
  tools(): Promise<string[]>;
  /** The methods of the notifications the server sent, in order. */
  readonly notifications: readonly string[];
  /** The session server's `refresh`, as its host runs it. */
  refresh(): Promise<void>;
  close(): Promise<void>;
}

/** Connects a client session to a session server, as a stdio client would. */
export async function connectSession(session: SessionServer): Promise<McpTestSession> {
  const { server } = session;
  const [client, side] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<number, (answer: SessionAnswer) => void>();
  const notifications: string[] = [];
  client.onmessage = (message) => {
    const answer = message as { id?: unknown; method?: unknown } & SessionAnswer;
    if (typeof answer.id === "number") {
      waiting.get(answer.id)?.(answer);
      waiting.delete(answer.id);
    } else if (typeof answer.method === "string") {
      notifications.push(answer.method);
    }
  };
  await server.connect(side);
  await client.start();
  let next = 0;
  const request = (method: string, params: Record<string, unknown> = {}) => {
    next += 1;
    const id = next;
    return new Promise<SessionAnswer>((resolve, reject) => {
      waiting.set(id, resolve);
      client.send({ jsonrpc: "2.0", id, method, params }).catch(reject);
    });
  };
  return {
    request,
    async initialize() {
      const answer = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "kiwi-test", version: "1" },
      });
      await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return answer;
    },
    async tool(name, args) {
      const answer = await request("tools/call", { name, arguments: args });
      const result = answer.result as
        | {
            content?: { text?: string }[];
            isError?: boolean;
            structuredContent?: Record<string, unknown>;
          }
        | undefined;
      const text = result?.content?.[0]?.text ?? answer.error?.message ?? "";
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }
      return {
        isError: result?.isError === true || answer.error !== undefined,
        text,
        json,
        structured: result?.structuredContent ?? null,
      };
    },
    async tools() {
      const listed = await request("tools/list");
      return ((listed.result?.tools as { name: string }[] | undefined) ?? []).map((t) => t.name);
    },
    notifications,
    refresh: () => session.refresh(),
    async close() {
      await client.close();
      await server.close();
    },
  };
}
