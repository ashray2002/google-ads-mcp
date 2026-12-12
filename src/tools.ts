import { GoogleAdsClient, GoogleAdsApiError, fromMicros, normalizeCustomerId } from "google-ads-edge";
import { ToolInputError, type Tool, type ToolResult } from "./mcp.js";

export interface ToolContext {
  client: GoogleAdsClient;
}

const DATE_RANGES = [
  "TODAY",
  "YESTERDAY",
  "LAST_7_DAYS",
  "LAST_14_DAYS",
  "LAST_30_DAYS",
  "THIS_MONTH",
  "LAST_MONTH",
  "THIS_WEEK_MON_TODAY",
  "LAST_WEEK_MON_SUN",
] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

const customerIdSchema = {
  type: "string",
  description: "Google Ads customer ID, 10 digits, with or without dashes (123-456-7890).",
};

function customerId(args: Record<string, unknown>): string {
  try {
    return normalizeCustomerId(String(args.customer_id ?? ""));
  } catch (e) {
    throw new ToolInputError((e as Error).message);
  }
}

/** A GAQL date condition from either a named range or start/end dates; never interpolates free text. */
function dateCondition(args: Record<string, unknown>): string {
  const { date_range, start_date, end_date } = args;
  if (start_date !== undefined || end_date !== undefined) {
    if (typeof start_date !== "string" || typeof end_date !== "string" || !ISO_DATE.test(start_date) || !ISO_DATE.test(end_date)) {
      throw new ToolInputError("start_date and end_date must both be YYYY-MM-DD");
    }
    if (start_date > end_date) throw new ToolInputError("start_date must not be after end_date");
    return `segments.date BETWEEN '${start_date}' AND '${end_date}'`;
  }
  const range = date_range ?? "LAST_7_DAYS";
  if (!(DATE_RANGES as readonly unknown[]).includes(range)) {
    throw new ToolInputError(`date_range must be one of ${DATE_RANGES.join(", ")}`);
  }
  return `segments.date DURING ${range}`;
}

const json = (data: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});

const num = (v: unknown) => (v === undefined || v === null || v === "" ? 0 : Number(v));
const round = (v: number, digits = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** digits) / 10 ** digits : null);
const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

export const tools: Tool<ToolContext>[] = [
  {
    name: "list_accounts",
    title: "List accessible Google Ads accounts",
    description:
      "Lists the Google Ads customer IDs the connected credentials can access directly. Start here when you don't know which account to query.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    async run(_args, { client }) {
      const names = await client.listAccessibleCustomers();
      const customerIds = names.map((n) => n.replace(/^customers\//, ""));
      return json({ customerIds, count: customerIds.length });
    },
  },
  {
    name: "account_summary",
    title: "Account spend summary",
    description:
      "Currency, account name, spend this month, spend over the last 7 days with a per-day series, and the total daily budget of enabled campaigns.",
    inputSchema: {
      type: "object",
      properties: { customer_id: customerIdSchema },
      required: ["customer_id"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    async run(args, { client }) {
      const customer = client.customer(customerId(args));
      const [mtd, last7, budgets] = await Promise.all([
        customer.search(
          "SELECT customer.descriptive_name, customer.currency_code, metrics.cost_micros FROM customer WHERE segments.date DURING THIS_MONTH",
        ),
        customer.search("SELECT segments.date, metrics.cost_micros FROM customer WHERE segments.date DURING LAST_7_DAYS"),
        customer.search(
          "SELECT campaign_budget.id, campaign_budget.amount_micros FROM campaign WHERE campaign.status = 'ENABLED'",
        ),
      ]);
      const byDate = new Map<string, number>();
      for (const row of last7) {
        const date = String(row.segments?.date ?? "");
        byDate.set(date, (byDate.get(date) ?? 0) + fromMicros(row.metrics?.costMicros));
      }
      const daily = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, cost]) => ({ date, cost: round(cost) }));
      const budgetById = new Map<string, number>();
      for (const row of budgets) {
        if (row.campaignBudget?.id) budgetById.set(String(row.campaignBudget.id), fromMicros(row.campaignBudget.amountMicros));
      }
      return json({
        customerId: customerId(args),
        name: mtd[0]?.customer?.descriptiveName ?? null,
        currency: mtd[0]?.customer?.currencyCode ?? null,
        spendThisMonth: round(mtd.reduce((s, r) => s + fromMicros(r.metrics?.costMicros), 0)),
        spendLast7Days: round(daily.reduce((s, d) => s + (d.cost ?? 0), 0)),
        dailySpendLast7Days: daily,
        dailyBudgetOfEnabledCampaigns: round([...budgetById.values()].reduce((s, v) => s + v, 0)),
      });
    },
  },
  {
    name: "campaign_performance",
    title: "Campaign performance",
    description:
      "Per-campaign cost, clicks, impressions, conversions and conversion value for a date range, with CTR, CPC, CPA and ROAS worked out. Sorted by cost, highest first.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: customerIdSchema,
        date_range: { type: "string", enum: [...DATE_RANGES], description: "Named range. Default LAST_7_DAYS." },
        start_date: { type: "string", description: "YYYY-MM-DD. Use with end_date instead of date_range." },
        end_date: { type: "string", description: "YYYY-MM-DD, inclusive." },
        include_paused: { type: "boolean", description: "Include paused campaigns. Default false." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    async run(args, { client }) {
      const statusFilter = args.include_paused ? "campaign.status != 'REMOVED'" : "campaign.status = 'ENABLED'";
      const rows = await client.customer(customerId(args)).search(
        `SELECT customer.currency_code, campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
                metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions, metrics.conversions_value
         FROM campaign WHERE ${dateCondition(args)} AND ${statusFilter}`,
      );
      const byId = new Map<string, any>();
      for (const r of rows) {
        const id = String(r.campaign?.id ?? "");
        const c = byId.get(id) ?? {
          id,
          name: r.campaign?.name ?? null,
          status: r.campaign?.status ?? null,
          channel: r.campaign?.advertisingChannelType ?? null,
          cost: 0,
          clicks: 0,
          impressions: 0,
          conversions: 0,
          conversionsValue: 0,
        };
        c.cost += fromMicros(r.metrics?.costMicros);
        c.clicks += num(r.metrics?.clicks);
        c.impressions += num(r.metrics?.impressions);
        c.conversions += num(r.metrics?.conversions);
        c.conversionsValue += num(r.metrics?.conversionsValue);
        byId.set(id, c);
      }
      const campaigns = [...byId.values()]
        .map((c) => ({
          ...c,
          cost: round(c.cost),
          conversions: round(c.conversions),
          conversionsValue: round(c.conversionsValue),
          ctr: round(ratio(c.clicks, c.impressions) ?? NaN, 4),
          cpc: round(ratio(c.cost, c.clicks) ?? NaN),
          cpa: round(ratio(c.cost, c.conversions) ?? NaN),
          roas: round(ratio(c.conversionsValue, c.cost) ?? NaN),
        }))
        .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0));
      return json({
        customerId: customerId(args),
        currency: rows[0]?.customer?.currencyCode ?? null,
        dateFilter: dateCondition(args),
        campaigns,
      });
    },
  },
  {
    name: "run_gaql",
    title: "Run a GAQL query",
    description:
      "Runs a read-only Google Ads Query Language (GAQL) SELECT query and returns rows as JSON. Field names come back in camelCase and int64 values as strings; money is in micros (divide by 1,000,000). Use for anything the other tools don't cover.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: customerIdSchema,
        query: { type: "string", description: "A GAQL SELECT query, e.g. SELECT ad_group.name, metrics.clicks FROM ad_group WHERE segments.date DURING LAST_7_DAYS" },
        max_rows: { type: "integer", minimum: 1, maximum: 1000, description: "Maximum rows to return. Default 200." },
      },
      required: ["customer_id", "query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    async run(args, { client }) {
      const query = String(args.query ?? "").trim();
      if (!/^select\s/i.test(query)) throw new ToolInputError("Only GAQL SELECT queries are allowed");
      const maxRows = Math.min(Math.max(Number(args.max_rows ?? 200) || 200, 1), 1000);
      const rows: unknown[] = [];
      let truncated = false;
      for await (const row of client.customer(customerId(args)).searchStream(query)) {
        if (rows.length >= maxRows) {
          truncated = true;
          break; // cancels the rest of the stream
        }
        rows.push(row);
      }
      return json({ rowCount: rows.length, truncated, rows });
    },
  },
];

/** Turns Google Ads API errors into messages a model can act on. */
export function describeError(e: unknown): string {
  if (e instanceof GoogleAdsApiError) {
    const codes = e.errors.map((x) => Object.values(x.errorCode ?? {}).join("/")).filter(Boolean);
    return `Google Ads API error ${e.status} ${e.apiStatus ?? ""}${codes.length ? ` [${codes.join(", ")}]` : ""}: ${e.message}${e.requestId ? ` (request ${e.requestId})` : ""}`;
  }
  return e instanceof Error ? e.message : String(e);
}
