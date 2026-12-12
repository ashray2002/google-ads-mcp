// A small, stateless Model Context Protocol server over Streamable HTTP.
// Each POST carries one JSON-RPC message (or a batch); requests get an
// application/json response and notifications get 202. No sessions are kept,
// which suits Workers: any isolate can answer any request.

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface Tool<Ctx> {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: Ctx): Promise<ToolResult>;
}

export interface ServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const rpcError = (id: JsonRpcMessage["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

/** Raised by a tool for bad input; reported to the model as a tool error, not a protocol error. */
export class ToolInputError extends Error {}

export async function handleMcpPost<Ctx>(
  request: Request,
  info: ServerInfo,
  tools: Tool<Ctx>[],
  ctx: Ctx,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, PARSE_ERROR, "Parse error"), { status: 400 });
  }

  const messages = Array.isArray(body) ? (body as JsonRpcMessage[]) : [body as JsonRpcMessage];
  const replies: unknown[] = [];
  for (const message of messages) {
    const reply = await handleMessage(message, info, tools, ctx);
    if (reply) replies.push(reply);
  }

  // Only notifications or responses: nothing to return.
  if (replies.length === 0) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? replies : replies[0]);
}

async function handleMessage<Ctx>(
  message: JsonRpcMessage,
  info: ServerInfo,
  tools: Tool<Ctx>[],
  ctx: Ctx,
): Promise<unknown | null> {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
    return rpcError(message?.id, INVALID_REQUEST, "Invalid Request");
  }
  const isNotification = message.id === undefined;
  if (!message.method) return null; // a response from the client; nothing to do
  if (isNotification) return null; // e.g. notifications/initialized

  const { id, method, params = {} } = message;
  switch (method) {
    case "initialize": {
      const requested = String(params.protocolVersion ?? "");
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: info.name, version: info.version },
          ...(info.instructions ? { instructions: info.instructions } : {}),
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({
            name,
            ...(title ? { title } : {}),
            description,
            inputSchema,
            ...(annotations ? { annotations } : {}),
          })),
        },
      };
    case "tools/call": {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
      try {
        const result = await tool.run((params.arguments ?? {}) as Record<string, unknown>, ctx);
        return { jsonrpc: "2.0", id, result };
      } catch (e) {
        // Tool failures go back to the model as content so it can correct itself.
        const message = e instanceof Error ? `${e.name === "Error" ? "" : `${e.name}: `}${e.message}` : String(e);
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: message }], isError: true } };
      }
    }
    default:
      return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}
