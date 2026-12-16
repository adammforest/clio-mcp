import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import z from "zod";
import { clioGet, extractNextPageToken, ClioApiError } from "../utils/clioClient.js";
import { appendAuditLog } from "../utils/auditLog.js";

/**
 * Bill and payment-allocation read tools.
 *
 * These complement get_billing_summary (aggregate) with per-record access and
 * event-level payment detection. Pagination matches the house style: single
 * page per call with page_token for continuation, limit 1-200 default 25.
 */

const BILL_LIST_FIELDS =
  "id,number,issued_at,due_at,created_at,updated_at,balance,total,state,kind,matter{id,display_number,client{id,name}}";

const BILL_DETAIL_FIELDS =
  "id,number,issued_at,due_at,created_at,updated_at,balance,subtotal,tax_sum,total,paid,state,kind,status,memo,matter{id,display_number,client{id,name}}";

const ALLOCATION_LIST_FIELDS =
  "id,amount,date,created_at,allocatable_type,bill{id,number,state,balance,total,matter{id,display_number,client{id,name}}},matter{id,display_number,client{id,name}},transaction{id,type,source}";

const BILL_STATES = [
  "draft",
  "pending",
  "awaiting_payment",
  "paid",
  "paid_in_full",
  "unpaid",
  "overdue",
  "voided",
] as const;

const ALLOCATION_TYPES = [
  "PaymentAllocation",
  "CreditMemoAllocation",
  "InterestAllocation",
] as const;

function shapeBill(b: any) {
  return {
    id: b.id,
    number: b.number ?? null,
    state: b.state ?? null,
    kind: b.kind ?? null,
    issued_at: b.issued_at ?? null,
    due_at: b.due_at ?? null,
    created_at: b.created_at ?? null,
    updated_at: b.updated_at ?? null,
    total: b.total ?? null,
    balance: b.balance ?? null,
    paid: b.total != null && b.balance != null ? +(b.total - b.balance).toFixed(2) : null,
    matter: b.matter
      ? {
          id: b.matter.id,
          display_number: b.matter.display_number,
          client: b.matter.client ? { id: b.matter.client.id, name: b.matter.client.name } : null,
        }
      : null,
  };
}

function shapeBillDetail(b: any) {
  return {
    ...shapeBill(b),
    subtotal: b.subtotal ?? null,
    tax_sum: b.tax_sum ?? null,
    status: b.status ?? null,
    memo: b.memo ?? null,
  };
}

function shapeAllocation(a: any) {
  return {
    id: a.id,
    amount: a.amount ?? null,
    date: a.date ?? null,
    created_at: a.created_at ?? null,
    allocatable_type: a.allocatable_type ?? null,
    bill: a.bill
      ? {
          id: a.bill.id,
          number: a.bill.number ?? null,
          state: a.bill.state ?? null,
          total: a.bill.total ?? null,
          balance: a.bill.balance ?? null,
          matter: a.bill.matter
            ? {
                id: a.bill.matter.id,
                display_number: a.bill.matter.display_number,
                client: a.bill.matter.client
                  ? { id: a.bill.matter.client.id, name: a.bill.matter.client.name }
                  : null,
              }
            : null,
        }
      : null,
    matter: a.matter
      ? {
          id: a.matter.id,
          display_number: a.matter.display_number,
          client: a.matter.client ? { id: a.matter.client.id, name: a.matter.client.name } : null,
        }
      : null,
    transaction: a.transaction
      ? {
          id: a.transaction.id,
          type: a.transaction.type ?? null,
          source: a.transaction.source ?? null,
        }
      : null,
  };
}

export function registerBillTools(server: McpServer): void {
  // list_bills — per-bill access with filters for state, update time, matter, client, and attorneys.
  server.registerTool(
    "list_bills",
    {
      description:
        "List bills from Clio. Filter by state (paid, awaiting_payment, overdue, ...), " +
        "updated_since timestamp, matter, client, or the matter's responsible/originating attorney. " +
        "Returns up to limit records with a next_page_token when there are more.",
      inputSchema: {
        state: z
          .array(z.enum(BILL_STATES))
          .optional()
          .describe("Filter by bill state(s). Common: 'paid' / 'paid_in_full' for closed, 'awaiting_payment' / 'overdue' for open."),
        updated_since: z
          .string()
          .datetime({ offset: true })
          .optional()
          .describe("ISO-8601 timestamp. Return only bills whose state or balance changed after this time."),
        matter_id: z.number().int().positive().optional().describe("Filter to one matter."),
        client_id: z.number().int().positive().optional().describe("Filter to one client contact."),
        responsible_attorney_id: z.number().int().positive().optional().describe("Filter to bills whose matter has this responsible attorney."),
        originating_attorney_id: z.number().int().positive().optional().describe("Filter to bills whose matter has this originating attorney."),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)."),
        page_token: z.string().optional().describe("Cursor from a previous list_bills response to fetch the next page."),
      },
    },
    async (args) => {
      const {
        state,
        updated_since,
        matter_id,
        client_id,
        responsible_attorney_id,
        originating_attorney_id,
        limit,
        page_token,
      } = args;
      try {
        const params: Record<string, string> = {
          fields: BILL_LIST_FIELDS,
          limit: String(limit),
        };
        if (state && state.length > 0) params["state"] = state.join(",");
        if (updated_since) params["updated_since"] = updated_since;
        if (matter_id) params["matter_id"] = String(matter_id);
        if (client_id) params["client_id"] = String(client_id);
        if (responsible_attorney_id) params["responsible_attorney_id"] = String(responsible_attorney_id);
        if (originating_attorney_id) params["originating_attorney_id"] = String(originating_attorney_id);
        if (page_token) params["page_token"] = page_token;

        const data = await clioGet("/bills.json", params);
        const bills = (data.data as any[]).map(shapeBill);
        const nextPageToken = bills.length >= limit ? extractNextPageToken(data.meta) : null;

        await appendAuditLog({
          tool: "list_bills",
          args,
          outcome: "success",
          result_count: bills.length,
        });

        return {
          content: [{ type: "text", text: JSON.stringify({ bills, next_page_token: nextPageToken }, null, 2) }],
        };
      } catch (err: any) {
        await appendAuditLog({ tool: "list_bills", args, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // get_bill — single bill detail.
  server.registerTool(
    "get_bill",
    {
      description: "Get full detail for a single bill by ID, including subtotal, tax, memo, and matter/client linkage.",
      inputSchema: {
        bill_id: z.number().int().positive().describe("The Clio bill ID"),
      },
    },
    async ({ bill_id }) => {
      try {
        const data = await clioGet(`/bills/${bill_id}.json`, { fields: BILL_DETAIL_FIELDS });
        const result = shapeBillDetail(data.data);

        await appendAuditLog({ tool: "get_bill", args: { bill_id }, outcome: "success" });

        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        if (err instanceof ClioApiError && err.statusCode === 404) {
          await appendAuditLog({ tool: "get_bill", args: { bill_id }, outcome: "not_found" });
          return { content: [{ type: "text", text: `Bill ${bill_id} not found.` }] };
        }
        await appendAuditLog({ tool: "get_bill", args: { bill_id }, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // list_payment_allocations — payment events against bills; the primary query for payment-reactive agents.
  server.registerTool(
    "list_payment_allocations",
    {
      description:
        "List payment-allocation events from Clio: discrete payments applied against bills. " +
        "Filter by created_since to pick up payments since the last run — the primary query for " +
        "payment-reactive agents (e.g. hourly MOA payment notifier). Each allocation links back " +
        "to its bill, matter, and client, with amount, date, and current bill balance/state.",
      inputSchema: {
        created_since: z
          .string()
          .datetime({ offset: true })
          .optional()
          .describe("ISO-8601 timestamp. Return only allocations created after this time."),
        date_since: z
          .string()
          .date()
          .optional()
          .describe("YYYY-MM-DD. Return allocations with payment date on or after this date (may differ from created_at if backdated)."),
        bill_id: z.number().int().positive().optional().describe("Filter to allocations against one bill."),
        matter_id: z.number().int().positive().optional().describe("Filter to allocations against bills on one matter."),
        type: z
          .enum(ALLOCATION_TYPES)
          .optional()
          .describe("Allocation type. Default returns all; pass 'PaymentAllocation' to exclude credit-memo and interest allocations."),
        limit: z.number().int().min(1).max(200).default(25).describe("Max results to return (1-200)."),
        page_token: z.string().optional().describe("Cursor from a previous response to fetch the next page."),
      },
    },
    async (args) => {
      const { created_since, date_since, bill_id, matter_id, type, limit, page_token } = args;
      try {
        const params: Record<string, string> = {
          fields: ALLOCATION_LIST_FIELDS,
          limit: String(limit),
        };
        if (created_since) params["created_since"] = created_since;
        if (date_since) params["date"] = date_since;
        if (bill_id) params["bill_id"] = String(bill_id);
        if (matter_id) params["matter_id"] = String(matter_id);
        if (type) params["type"] = type;
        if (page_token) params["page_token"] = page_token;

        const data = await clioGet("/allocations.json", params);
        const allocations = (data.data as any[]).map(shapeAllocation);
        const nextPageToken = allocations.length >= limit ? extractNextPageToken(data.meta) : null;

        await appendAuditLog({
          tool: "list_payment_allocations",
          args,
          outcome: "success",
          result_count: allocations.length,
        });

        return {
          content: [{ type: "text", text: JSON.stringify({ allocations, next_page_token: nextPageToken }, null, 2) }],
        };
      } catch (err: any) {
        await appendAuditLog({ tool: "list_payment_allocations", args, outcome: "error", error_message: err.message });
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}
