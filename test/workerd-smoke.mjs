// Bundles the Worker the way Wrangler does and runs it in workerd (the Cloudflare
// Workers runtime) via Miniflare, with Google's OAuth and Ads endpoints mocked.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";

const bundled = await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "import"],
  write: false,
});

const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: bundled.outputFiles[0].text,
    compatibilityDate: "2025-01-01",
    bindings: {
      GOOGLE_ADS_CLIENT_ID: "cid",
      GOOGLE_ADS_CLIENT_SECRET: "secret",
      GOOGLE_ADS_REFRESH_TOKEN: "refresh",
      GOOGLE_ADS_DEVELOPER_TOKEN: "dev",
      MCP_AUTH_TOKEN: "t0ken",
    },
    outboundService: async (request) => {
      const url = new URL(request.url);
      if (url.host === "oauth2.googleapis.com") return Response.json({ access_token: "tok", expires_in: 3600 });
      if (url.pathname.endsWith(":searchStream")) {
        const text = JSON.stringify([{ results: [{ campaign: { id: "1" } }, { campaign: { id: "2" } }] }]);
        const enc = new TextEncoder();
        return new Response(new ReadableStream({ start(c) { for (let i = 0; i < text.length; i += 4) c.enqueue(enc.encode(text.slice(i, i + 4))); c.close(); } }));
      }
      return Response.json({
        results: [{ customer: { currencyCode: "EUR" }, campaign: { id: "1", name: "Brand", status: "ENABLED" }, metrics: { costMicros: "42000000", clicks: "21", impressions: "300", conversions: 3, conversionsValue: 126 } }],
      });
    },
  }),
);

const rpc = async (message) => {
  const res = await mf.dispatchFetch("http://worker/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer t0ken" },
    body: JSON.stringify(message),
  });
  return res.json();
};

try {
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.result.serverInfo.name, "google-ads-mcp");

  const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list.result.tools.length, 4);

  const perf = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "campaign_performance", arguments: { customer_id: "123-456-7890", date_range: "LAST_30_DAYS" } } });
  const c = perf.result.structuredContent.campaigns[0];
  assert.deepEqual({ name: c.name, cost: c.cost, cpa: c.cpa, roas: c.roas }, { name: "Brand", cost: 42, cpa: 14, roas: 3 });

  const gaql = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "run_gaql", arguments: { customer_id: "1234567890", query: "SELECT campaign.id FROM campaign" } } });
  assert.equal(gaql.result.structuredContent.rowCount, 2);

  const unauth = await mf.dispatchFetch("http://worker/mcp", { method: "POST", body: "{}" });
  assert.equal(unauth.status, 401);

  console.log("PASS: MCP server runs in workerd (initialize, tools/list, campaign_performance, run_gaql streaming, auth)");
} finally {
  await mf.dispose();
}
