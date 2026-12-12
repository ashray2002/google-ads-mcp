import { GoogleAdsClient, type FetchLike } from "google-ads-edge";
import { handleMcpPost, type Tool } from "./mcp.js";
import { tools, describeError, type ToolContext } from "./tools.js";

export interface Env {
  GOOGLE_ADS_CLIENT_ID: string;
  GOOGLE_ADS_CLIENT_SECRET: string;
  GOOGLE_ADS_REFRESH_TOKEN: string;
  /** Optional: Google retired developer tokens on 9 Sep 2026; set it only if your setup still uses one. */
  GOOGLE_ADS_DEVELOPER_TOKEN?: string;
  GOOGLE_ADS_LOGIN_CUSTOMER_ID?: string;
  /** Clients must send `Authorization: Bearer <MCP_AUTH_TOKEN>`. Required. */
  MCP_AUTH_TOKEN: string;
}

export const SERVER_INFO = {
  name: "google-ads-mcp",
  version: "0.1.1",
  instructions:
    "Read-only access to Google Ads. Call list_accounts if you don't know the customer ID. Prefer account_summary and campaign_performance; use run_gaql for anything else. Money in raw GAQL results is in micros.",
};

/** Compares two strings in time that does not depend on where they differ. */
function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

const withReadableErrors = (list: Tool<ToolContext>[]): Tool<ToolContext>[] =>
  list.map((tool) => ({
    ...tool,
    async run(args, ctx) {
      try {
        return await tool.run(args, ctx);
      } catch (e) {
        throw new Error(describeError(e));
      }
    },
  }));

export const wrappedTools = withReadableErrors(tools);

export function createWorker(options: { fetch?: FetchLike } = {}) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);

      if (url.pathname === "/" && request.method === "GET") {
        return new Response(
          "google-ads-mcp: a read-only Google Ads MCP server. Connect your MCP client to /mcp with an Authorization: Bearer header.\n",
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }
      if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
      if (request.method !== "POST") {
        return new Response("This server only accepts POST (stateless Streamable HTTP).", {
          status: 405,
          headers: { allow: "POST" },
        });
      }

      if (!env.MCP_AUTH_TOKEN) {
        return Response.json({ error: "Server misconfigured: set the MCP_AUTH_TOKEN secret." }, { status: 500 });
      }
      const auth = request.headers.get("authorization") ?? "";
      const presented = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!safeEqual(presented, env.MCP_AUTH_TOKEN)) {
        return Response.json(
          { error: "Unauthorized" },
          { status: 401, headers: { "www-authenticate": 'Bearer realm="google-ads-mcp"' } },
        );
      }

      const client = new GoogleAdsClient({
        clientId: env.GOOGLE_ADS_CLIENT_ID,
        clientSecret: env.GOOGLE_ADS_CLIENT_SECRET,
        refreshToken: env.GOOGLE_ADS_REFRESH_TOKEN,
        developerToken: env.GOOGLE_ADS_DEVELOPER_TOKEN || undefined,
        loginCustomerId: env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || undefined,
        fetch: options.fetch,
      });
      return handleMcpPost(request, SERVER_INFO, wrappedTools, { client });
    },
  };
}

export default createWorker();
