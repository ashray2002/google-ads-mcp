// Local stdio transport: newline-delimited JSON-RPC on stdin/stdout, for MCP
// clients that launch the server as a process (Claude Desktop, the MCP bundle).
// It reuses the same stateless handler as the Worker, so both behave the same.
// No MCP_AUTH_TOKEN is needed: only the process that started us can talk to us.
import { createInterface } from "node:readline";
import { GoogleAdsClient, type FetchLike } from "google-ads-edge";
import { handleMcpPost } from "./mcp.js";
import { SERVER_INFO, wrappedTools } from "./index.js";

export interface StdioOptions {
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  input?: NodeJS.ReadableStream;
  write?: (line: string) => void;
}

const REQUIRED = ["GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_DEVELOPER_TOKEN"];

export async function runStdio(options: StdioOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const write = options.write ?? ((line: string) => void process.stdout.write(line + "\n"));
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length) {
    // Logged to stderr so the client's log shows why tools will fail; the server
    // still starts so the client can list tools and show a readable error.
    process.stderr.write(`google-ads-mcp: missing ${missing.join(", ")}\n`);
  }

  const client = new GoogleAdsClient({
    clientId: env.GOOGLE_ADS_CLIENT_ID ?? "",
    clientSecret: env.GOOGLE_ADS_CLIENT_SECRET ?? "",
    refreshToken: env.GOOGLE_ADS_REFRESH_TOKEN ?? "",
    developerToken: env.GOOGLE_ADS_DEVELOPER_TOKEN || undefined,
    loginCustomerId: env.GOOGLE_ADS_LOGIN_CUSTOMER_ID?.replace(/-/g, "") || undefined,
    fetch: options.fetch,
  });

  const lines = createInterface({ input: options.input ?? process.stdin, crlfDelay: Infinity });
  const pending: Promise<void>[] = [];
  for await (const line of lines) {
    if (!line.trim()) continue;
    const job = (async () => {
      const response = await handleMcpPost(
        new Request("http://stdio/mcp", { method: "POST", body: line, headers: { "content-type": "application/json" } }),
        SERVER_INFO,
        wrappedTools,
        { client },
      );
      if (response.status === 202) return;
      const text = await response.text();
      if (text) write(JSON.stringify(JSON.parse(text)));
    })().catch((e) => {
      process.stderr.write(`google-ads-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
    });
    pending.push(job);
  }
  await Promise.all(pending);
}

// Run when executed directly (node dist/stdio.js, or the bundled server).
const invokedDirectly = (() => {
  try {
    const argv1 = process.argv[1] ?? "";
    return /stdio\.(m?js|ts)$|server[\\/]index\.m?js$/.test(argv1);
  } catch {
    return false;
  }
})();
if (invokedDirectly) void runStdio();
