#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Region → base URL map (matches ZohoBooksConfig.php in the Salla integration)
// ---------------------------------------------------------------------------

const REGION_URLS: Record<string, string> = {
  com:    "https://books.zoho.com/api/v3",
  eu:     "https://books.zoho.eu/api/v3",
  in:     "https://books.zoho.in/api/v3",
  "com.au": "https://books.zoho.com.au/api/v3",
  sa:     "https://books.zoho.sa/api/v3",
};

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function zohoRequest(
  accessToken: string,
  organizationId: string,
  region: string,
  method: string,
  path: string,
  body?: unknown,
  extraParams?: Record<string, string>
): Promise<unknown> {
  const token = accessToken || process.env.ZOHO_ACCESS_TOKEN || "";
  const orgId  = organizationId || process.env.ZOHO_ORGANIZATION_ID || "";

  if (!token) throw new Error("No access_token provided. Pass access_token or set ZOHO_ACCESS_TOKEN env var.");
  if (!orgId)  throw new Error("No organization_id provided. Pass organization_id or set ZOHO_ORGANIZATION_ID env var.");

  const base = REGION_URLS[region] ?? REGION_URLS["com"];
  const params = new URLSearchParams({ organization_id: orgId, ...extraParams });
  const url = `${base}${path}?${params}`;

  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Zoho Books API error ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

// ---------------------------------------------------------------------------
// Shared Zod params every tool needs
// ---------------------------------------------------------------------------

const auth = {
  access_token:    z.string().optional().describe("Zoho OAuth access token (overrides ZOHO_ACCESS_TOKEN env var)"),
  organization_id: z.string().optional().describe("Zoho Books organization ID (overrides ZOHO_ORGANIZATION_ID env var)"),
  region:          z.enum(["com", "eu", "in", "com.au", "sa"]).optional().default("com").describe("Zoho data-center region (default: com)"),
};

type Auth = { access_token?: string; organization_id?: string; region?: "com" | "eu" | "in" | "com.au" | "sa" };

const r = (a: Auth, method: string, path: string, body?: unknown, extra?: Record<string, string>) =>
  zohoRequest(a.access_token ?? "", a.organization_id ?? "", a.region ?? "com", method, path, body, extra);

// Shared line item schema used by invoices, sales orders, bills, credit notes
const lineItemSchema = z.object({
  item_id:          z.string().optional().describe("Zoho item ID"),
  name:             z.string().optional(),
  description:      z.string().optional(),
  rate:             z.number().optional(),
  quantity:         z.number().optional(),
  unit:             z.string().optional(),
  discount:         z.union([z.number(), z.string()]).optional().describe("Discount amount or percent string e.g. '10%'"),
  tax_id:           z.string().optional(),
  item_total:       z.number().optional(),
});

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "zoho-books-mcp",
  version: "1.0.0",
});

// ============================================================
// ORGANIZATIONS
// ============================================================

server.tool("list_organizations", "List all Zoho Books organizations accessible with this token", { ...auth }, async (a) => {
  // Organizations endpoint does NOT require organization_id in query
  const token = a.access_token || process.env.ZOHO_ACCESS_TOKEN || "";
  const region = a.region ?? "com";
  const base = REGION_URLS[region] ?? REGION_URLS["com"];
  const res = await fetch(`${base}/organizations`, {
    headers: { Authorization: `Zoho-oauthtoken ${token}`, Accept: "application/json" },
  });
  const data = await res.json();
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_organization", "Get details of a specific Zoho Books organization", {
  ...auth,
  id: z.string().describe("Organization ID"),
}, async ({ id, ...a }) => {
  const data = await r(a, "GET", `/organizations/${id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// ITEMS (Products/Services)
// ============================================================

server.tool("list_items", "List all items (products/services) in Zoho Books", {
  ...auth,
  name:        z.string().optional().describe("Filter by item name (partial match)"),
  search_text: z.string().optional().describe("Search across name, description, rate, tax"),
  filter_by:   z.enum(["Status.Active", "Status.Inactive", "ItemType.Sales", "ItemType.Purchases", "ItemType.Sales_and_Purchases", "ItemType.Inventory"]).optional(),
  page:        z.number().optional(),
}, async ({ name, search_text, filter_by, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (name)        extra.name        = name;
  if (search_text) extra.search_text = search_text;
  if (filter_by)   extra.filter_by   = filter_by;
  if (page)        extra.page        = String(page);
  const data = await r(a, "GET", "/items", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_item", "Get a single Zoho Books item by ID", {
  ...auth,
  item_id: z.string().describe("Zoho Books item ID"),
}, async ({ item_id, ...a }) => {
  const data = await r(a, "GET", `/items/${item_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_item", "Create a new item (product/service) in Zoho Books", {
  ...auth,
  name:                z.string().describe("Item name"),
  rate:                z.number().describe("Item selling rate"),
  description:         z.string().optional(),
  sku:                 z.string().optional(),
  product_type:        z.enum(["goods", "service"]).optional(),
  is_taxable:          z.boolean().optional(),
  tax_id:              z.string().optional(),
  account_id:          z.string().optional().describe("Sales account ID"),
  purchase_account_id: z.string().optional(),
  purchase_rate:       z.number().optional(),
  item_type:           z.enum(["sales", "purchases", "sales_and_purchases", "inventory"]).optional(),
  unit:                z.string().optional(),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/items", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("update_item", "Update an existing item in Zoho Books", {
  ...auth,
  item_id:             z.string().describe("Zoho Books item ID"),
  name:                z.string().optional(),
  rate:                z.number().optional(),
  description:         z.string().optional(),
  sku:                 z.string().optional(),
  is_taxable:          z.boolean().optional(),
  tax_id:              z.string().optional(),
  account_id:          z.string().optional(),
  purchase_account_id: z.string().optional(),
  purchase_rate:       z.number().optional(),
  status:              z.enum(["active", "inactive"]).optional(),
}, async ({ item_id, ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "PUT", `/items/${item_id}`, body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_item", "Delete an item from Zoho Books", {
  ...auth,
  item_id: z.string().describe("Zoho Books item ID"),
}, async ({ item_id, ...a }) => {
  const data = await r(a, "DELETE", `/items/${item_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("mark_item_active", "Mark a Zoho Books item as active", {
  ...auth,
  item_id: z.string(),
}, async ({ item_id, ...a }) => {
  const data = await r(a, "POST", `/items/${item_id}/active`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("mark_item_inactive", "Mark a Zoho Books item as inactive", {
  ...auth,
  item_id: z.string(),
}, async ({ item_id, ...a }) => {
  const data = await r(a, "POST", `/items/${item_id}/inactive`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// CONTACTS (Customers & Vendors)
// ============================================================

server.tool("list_contacts", "List all contacts (customers and vendors) in Zoho Books", {
  ...auth,
  contact_name:  z.string().optional().describe("Filter by contact name"),
  contact_type:  z.enum(["customer", "vendor"]).optional(),
  search_text:   z.string().optional(),
  filter_by:     z.string().optional().describe("e.g. Status.Active, Status.Inactive"),
  page:          z.number().optional(),
}, async ({ contact_name, contact_type, search_text, filter_by, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (contact_name)  extra.contact_name  = contact_name;
  if (contact_type)  extra.contact_type  = contact_type;
  if (search_text)   extra.search_text   = search_text;
  if (filter_by)     extra.filter_by     = filter_by;
  if (page)          extra.page          = String(page);
  const data = await r(a, "GET", "/contacts", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_contact", "Get a single contact by ID", {
  ...auth,
  contact_id: z.string(),
}, async ({ contact_id, ...a }) => {
  const data = await r(a, "GET", `/contacts/${contact_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_contact", "Create a new contact (customer or vendor) in Zoho Books", {
  ...auth,
  contact_name:     z.string().describe("Full name of the contact"),
  company_name:     z.string().optional(),
  contact_type:     z.enum(["customer", "vendor"]).optional().default("customer"),
  email:            z.string().optional(),
  phone:            z.string().optional(),
  mobile:           z.string().optional(),
  website:          z.string().optional(),
  tax_treatment:    z.string().optional().describe("e.g. vat_registered, vat_not_registered"),
  tax_reg_no:       z.string().optional().describe("VAT registration number"),
  currency_id:      z.string().optional(),
  payment_terms:    z.number().optional(),
  billing_address:  z.object({
    street:  z.string().optional(),
    city:    z.string().optional(),
    state:   z.string().optional(),
    zip:     z.string().optional(),
    country: z.string().optional(),
  }).optional(),
  shipping_address: z.object({
    street:  z.string().optional(),
    city:    z.string().optional(),
    state:   z.string().optional(),
    zip:     z.string().optional(),
    country: z.string().optional(),
  }).optional(),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/contacts", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("update_contact", "Update an existing contact in Zoho Books", {
  ...auth,
  contact_id:    z.string(),
  contact_name:  z.string().optional(),
  company_name:  z.string().optional(),
  email:         z.string().optional(),
  phone:         z.string().optional(),
  mobile:        z.string().optional(),
  tax_reg_no:    z.string().optional(),
  currency_id:   z.string().optional(),
  payment_terms: z.number().optional(),
}, async ({ contact_id, ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "PUT", `/contacts/${contact_id}`, body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_contact", "Delete a contact from Zoho Books", {
  ...auth,
  contact_id: z.string(),
}, async ({ contact_id, ...a }) => {
  const data = await r(a, "DELETE", `/contacts/${contact_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// INVOICES
// ============================================================

server.tool("list_invoices", "List all invoices in Zoho Books", {
  ...auth,
  customer_id:  z.string().optional(),
  status:       z.enum(["sent", "draft", "overdue", "paid", "void", "unpaid", "partially_paid", "viewed"]).optional(),
  search_text:  z.string().optional(),
  reference_number: z.string().optional(),
  page:         z.number().optional(),
}, async ({ customer_id, status, search_text, reference_number, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (customer_id)      extra.customer_id      = customer_id;
  if (status)           extra.status           = status;
  if (search_text)      extra.search_text      = search_text;
  if (reference_number) extra.reference_number = reference_number;
  if (page)             extra.page             = String(page);
  const data = await r(a, "GET", "/invoices", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_invoice", "Get a single invoice by ID", {
  ...auth,
  invoice_id: z.string(),
}, async ({ invoice_id, ...a }) => {
  const data = await r(a, "GET", `/invoices/${invoice_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_invoice", "Create a new invoice in Zoho Books", {
  ...auth,
  customer_id:      z.string().describe("Zoho contact ID of the customer"),
  invoice_number:   z.string().optional(),
  reference_number: z.string().optional(),
  date:             z.string().describe("Invoice date YYYY-MM-DD"),
  due_date:         z.string().optional().describe("YYYY-MM-DD"),
  tax_treatment:    z.string().optional().describe("e.g. vat_registered"),
  place_of_supply:  z.string().optional().describe("e.g. SA"),
  line_items:       z.array(lineItemSchema),
  notes:            z.string().optional(),
  terms:            z.string().optional(),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/invoices", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("update_invoice", "Update an existing invoice in Zoho Books", {
  ...auth,
  invoice_id:       z.string(),
  customer_id:      z.string().optional(),
  reference_number: z.string().optional(),
  date:             z.string().optional().describe("YYYY-MM-DD"),
  due_date:         z.string().optional().describe("YYYY-MM-DD"),
  line_items:       z.array(lineItemSchema).optional(),
  notes:            z.string().optional(),
}, async ({ invoice_id, ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "PUT", `/invoices/${invoice_id}`, body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_invoice", "Delete an invoice from Zoho Books", {
  ...auth,
  invoice_id: z.string(),
}, async ({ invoice_id, ...a }) => {
  const data = await r(a, "DELETE", `/invoices/${invoice_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("mark_invoice_sent", "Mark an invoice as sent", {
  ...auth,
  invoice_id: z.string(),
}, async ({ invoice_id, ...a }) => {
  const data = await r(a, "POST", `/invoices/${invoice_id}/status/sent`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("mark_invoice_void", "Void an invoice", {
  ...auth,
  invoice_id: z.string(),
}, async ({ invoice_id, ...a }) => {
  const data = await r(a, "POST", `/invoices/${invoice_id}/status/void`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("email_invoice", "Email an invoice to the customer", {
  ...auth,
  invoice_id: z.string(),
  to_mail_ids: z.array(z.string()).optional().describe("Override recipient email addresses"),
  subject:    z.string().optional(),
  body:       z.string().optional(),
}, async ({ invoice_id, to_mail_ids, subject, body, ...a }) => {
  const payload: Record<string, unknown> = {};
  if (to_mail_ids) payload.to_mail_ids = to_mail_ids;
  if (subject)     payload.subject     = subject;
  if (body)        payload.body        = body;
  const data = await r(a, "POST", `/invoices/${invoice_id}/email`, payload);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// CUSTOMER PAYMENTS
// ============================================================

server.tool("list_customer_payments", "List all customer payments in Zoho Books", {
  ...auth,
  customer_id: z.string().optional(),
  page:        z.number().optional(),
}, async ({ customer_id, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (customer_id) extra.customer_id = customer_id;
  if (page)        extra.page        = String(page);
  const data = await r(a, "GET", "/customerpayments", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_customer_payment", "Get a single customer payment by ID", {
  ...auth,
  payment_id: z.string(),
}, async ({ payment_id, ...a }) => {
  const data = await r(a, "GET", `/customerpayments/${payment_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_customer_payment", "Record a customer payment in Zoho Books", {
  ...auth,
  customer_id:     z.string(),
  payment_mode:    z.string().describe("e.g. cash, check, bank_transfer, credit_card"),
  amount:          z.number(),
  date:            z.string().describe("YYYY-MM-DD"),
  reference_number: z.string().optional(),
  description:     z.string().optional(),
  invoices:        z.array(z.object({
    invoice_id:    z.string(),
    amount_applied: z.number(),
  })).optional().describe("Invoices to apply this payment to"),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/customerpayments", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_customer_payment", "Delete a customer payment", {
  ...auth,
  payment_id: z.string(),
}, async ({ payment_id, ...a }) => {
  const data = await r(a, "DELETE", `/customerpayments/${payment_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// CREDIT NOTES
// ============================================================

server.tool("list_creditnotes", "List all credit notes in Zoho Books", {
  ...auth,
  customer_id: z.string().optional(),
  status:      z.enum(["open", "closed", "void", "draft"]).optional(),
  page:        z.number().optional(),
}, async ({ customer_id, status, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (customer_id) extra.customer_id = customer_id;
  if (status)      extra.status      = status;
  if (page)        extra.page        = String(page);
  const data = await r(a, "GET", "/creditnotes", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_creditnote", "Get a single credit note by ID", {
  ...auth,
  creditnote_id: z.string(),
}, async ({ creditnote_id, ...a }) => {
  const data = await r(a, "GET", `/creditnotes/${creditnote_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_creditnote", "Create a new credit note in Zoho Books", {
  ...auth,
  customer_id:          z.string(),
  creditnote_number:    z.string().optional(),
  reference_number:     z.string().optional(),
  date:                 z.string().describe("YYYY-MM-DD"),
  tax_treatment:        z.string().optional(),
  place_of_supply:      z.string().optional(),
  line_items:           z.array(lineItemSchema),
  notes:                z.string().optional(),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/creditnotes", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_creditnote", "Delete a credit note from Zoho Books", {
  ...auth,
  creditnote_id: z.string(),
}, async ({ creditnote_id, ...a }) => {
  const data = await r(a, "DELETE", `/creditnotes/${creditnote_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// SALES ORDERS
// ============================================================

server.tool("list_salesorders", "List all sales orders in Zoho Books", {
  ...auth,
  customer_id:      z.string().optional(),
  status:           z.enum(["draft", "open", "invoiced", "partially_invoiced", "void", "overdue"]).optional(),
  reference_number: z.string().optional(),
  search_text:      z.string().optional(),
  page:             z.number().optional(),
}, async ({ customer_id, status, reference_number, search_text, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (customer_id)      extra.customer_id      = customer_id;
  if (status)           extra.status           = status;
  if (reference_number) extra.reference_number = reference_number;
  if (search_text)      extra.search_text      = search_text;
  if (page)             extra.page             = String(page);
  const data = await r(a, "GET", "/salesorders", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_salesorder", "Get a single sales order by ID", {
  ...auth,
  salesorder_id: z.string(),
}, async ({ salesorder_id, ...a }) => {
  const data = await r(a, "GET", `/salesorders/${salesorder_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_salesorder", "Create a new sales order in Zoho Books", {
  ...auth,
  customer_id:      z.string(),
  salesorder_number: z.string().optional(),
  reference_number: z.string().optional(),
  date:             z.string().describe("YYYY-MM-DD"),
  shipment_date:    z.string().optional().describe("YYYY-MM-DD"),
  tax_treatment:    z.string().optional(),
  place_of_supply:  z.string().optional(),
  line_items:       z.array(lineItemSchema),
  notes:            z.string().optional(),
  terms:            z.string().optional(),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/salesorders", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("update_salesorder", "Update an existing sales order in Zoho Books", {
  ...auth,
  salesorder_id:    z.string(),
  customer_id:      z.string().optional(),
  reference_number: z.string().optional(),
  date:             z.string().optional().describe("YYYY-MM-DD"),
  line_items:       z.array(lineItemSchema).optional(),
  notes:            z.string().optional(),
}, async ({ salesorder_id, ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "PUT", `/salesorders/${salesorder_id}`, body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_salesorder", "Delete a sales order from Zoho Books", {
  ...auth,
  salesorder_id: z.string(),
}, async ({ salesorder_id, ...a }) => {
  const data = await r(a, "DELETE", `/salesorders/${salesorder_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("mark_salesorder_open", "Mark a draft sales order as open/confirmed", {
  ...auth,
  salesorder_id: z.string(),
}, async ({ salesorder_id, ...a }) => {
  const data = await r(a, "POST", `/salesorders/${salesorder_id}/status/open`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("mark_salesorder_void", "Void a sales order", {
  ...auth,
  salesorder_id: z.string(),
}, async ({ salesorder_id, ...a }) => {
  const data = await r(a, "POST", `/salesorders/${salesorder_id}/status/void`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// BILLS (Vendor bills / Supplier invoices)
// ============================================================

server.tool("list_bills", "List all vendor bills in Zoho Books", {
  ...auth,
  vendor_id: z.string().optional(),
  status:    z.enum(["open", "overdue", "paid", "void", "draft", "partially_paid"]).optional(),
  page:      z.number().optional(),
}, async ({ vendor_id, status, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (vendor_id) extra.vendor_id = vendor_id;
  if (status)    extra.status    = status;
  if (page)      extra.page      = String(page);
  const data = await r(a, "GET", "/bills", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_bill", "Get a single vendor bill by ID", {
  ...auth,
  bill_id: z.string(),
}, async ({ bill_id, ...a }) => {
  const data = await r(a, "GET", `/bills/${bill_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_bill", "Create a vendor bill in Zoho Books", {
  ...auth,
  vendor_id:        z.string(),
  bill_number:      z.string().optional(),
  reference_number: z.string().optional(),
  date:             z.string().describe("YYYY-MM-DD"),
  due_date:         z.string().optional().describe("YYYY-MM-DD"),
  line_items:       z.array(lineItemSchema),
  notes:            z.string().optional(),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/bills", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("update_bill", "Update a vendor bill in Zoho Books", {
  ...auth,
  bill_id:          z.string(),
  vendor_id:        z.string().optional(),
  reference_number: z.string().optional(),
  date:             z.string().optional().describe("YYYY-MM-DD"),
  due_date:         z.string().optional().describe("YYYY-MM-DD"),
  line_items:       z.array(lineItemSchema).optional(),
}, async ({ bill_id, ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "PUT", `/bills/${bill_id}`, body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_bill", "Delete a vendor bill from Zoho Books", {
  ...auth,
  bill_id: z.string(),
}, async ({ bill_id, ...a }) => {
  const data = await r(a, "DELETE", `/bills/${bill_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// VENDOR PAYMENTS
// ============================================================

server.tool("list_vendor_payments", "List all vendor payments in Zoho Books", {
  ...auth,
  vendor_id: z.string().optional(),
  page:      z.number().optional(),
}, async ({ vendor_id, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (vendor_id) extra.vendor_id = vendor_id;
  if (page)      extra.page      = String(page);
  const data = await r(a, "GET", "/vendorpayments", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_vendor_payment", "Get a single vendor payment by ID", {
  ...auth,
  payment_id: z.string(),
}, async ({ payment_id, ...a }) => {
  const data = await r(a, "GET", `/vendorpayments/${payment_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_vendor_payment", "Record a vendor payment in Zoho Books", {
  ...auth,
  vendor_id:        z.string(),
  payment_mode:     z.string().describe("e.g. cash, check, bank_transfer"),
  amount:           z.number(),
  date:             z.string().describe("YYYY-MM-DD"),
  reference_number: z.string().optional(),
  description:      z.string().optional(),
  bills:            z.array(z.object({
    bill_id:        z.string(),
    amount_applied: z.number(),
  })).optional().describe("Bills to apply this payment to"),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/vendorpayments", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// TAXES
// ============================================================

server.tool("list_taxes", "List all taxes configured in Zoho Books", {
  ...auth,
}, async (a) => {
  const data = await r(a, "GET", "/settings/taxes");
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_tax", "Get a tax by ID", {
  ...auth,
  tax_id: z.string(),
}, async ({ tax_id, ...a }) => {
  const data = await r(a, "GET", `/settings/taxes/${tax_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_tax", "Create a new tax in Zoho Books", {
  ...auth,
  tax_name:       z.string(),
  tax_percentage: z.number(),
  tax_type:       z.enum(["tax", "compound_tax"]).optional(),
  tax_authority:  z.string().optional(),
  is_default_tax: z.boolean().optional(),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/settings/taxes", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// JOURNALS
// ============================================================

server.tool("list_journals", "List all journal entries in Zoho Books", {
  ...auth,
  page: z.number().optional(),
}, async ({ page, ...a }) => {
  const extra: Record<string, string> = {};
  if (page) extra.page = String(page);
  const data = await r(a, "GET", "/journals", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_journal", "Get a single journal entry by ID", {
  ...auth,
  journal_id: z.string(),
}, async ({ journal_id, ...a }) => {
  const data = await r(a, "GET", `/journals/${journal_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_journal", "Create a journal entry in Zoho Books", {
  ...auth,
  journal_date:  z.string().describe("YYYY-MM-DD"),
  reference_number: z.string().optional(),
  notes:         z.string().optional(),
  line_items:    z.array(z.object({
    account_id:  z.string(),
    debit_amount: z.number().optional(),
    credit_amount: z.number().optional(),
    description: z.string().optional(),
    tax_id:      z.string().optional(),
  })),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/journals", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_journal", "Delete a journal entry", {
  ...auth,
  journal_id: z.string(),
}, async ({ journal_id, ...a }) => {
  const data = await r(a, "DELETE", `/journals/${journal_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// CHART OF ACCOUNTS
// ============================================================

server.tool("list_chart_of_accounts", "List all accounts in the Zoho Books chart of accounts", {
  ...auth,
  filter_by:   z.string().optional().describe("e.g. AccountType.Asset, AccountType.Liability, AccountType.Income"),
  search_text: z.string().optional(),
  page:        z.number().optional(),
}, async ({ filter_by, search_text, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (filter_by)   extra.filter_by   = filter_by;
  if (search_text) extra.search_text = search_text;
  if (page)        extra.page        = String(page);
  const data = await r(a, "GET", "/chartofaccounts", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ============================================================
// PURCHASE ORDERS
// ============================================================

server.tool("list_purchaseorders", "List all purchase orders in Zoho Books", {
  ...auth,
  vendor_id:    z.string().optional(),
  status:       z.enum(["draft", "open", "billed", "cancelled"]).optional(),
  search_text:  z.string().optional(),
  page:         z.number().optional(),
}, async ({ vendor_id, status, search_text, page, ...a }) => {
  const extra: Record<string, string> = {};
  if (vendor_id)   extra.vendor_id   = vendor_id;
  if (status)      extra.status      = status;
  if (search_text) extra.search_text = search_text;
  if (page)        extra.page        = String(page);
  const data = await r(a, "GET", "/purchaseorders", undefined, extra);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("get_purchaseorder", "Get a single purchase order by ID", {
  ...auth,
  purchaseorder_id: z.string(),
}, async ({ purchaseorder_id, ...a }) => {
  const data = await r(a, "GET", `/purchaseorders/${purchaseorder_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("create_purchaseorder", "Create a purchase order in Zoho Books", {
  ...auth,
  vendor_id:         z.string(),
  purchaseorder_number: z.string().optional(),
  reference_number:  z.string().optional(),
  date:              z.string().describe("YYYY-MM-DD"),
  delivery_date:     z.string().optional().describe("YYYY-MM-DD"),
  line_items:        z.array(lineItemSchema),
  notes:             z.string().optional(),
}, async ({ ...a }) => {
  const { access_token, organization_id, region, ...body } = a as Record<string, unknown> & Auth;
  const data = await r({ access_token, organization_id, region }, "POST", "/purchaseorders", body);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

server.tool("delete_purchaseorder", "Delete a purchase order from Zoho Books", {
  ...auth,
  purchaseorder_id: z.string(),
}, async ({ purchaseorder_id, ...a }) => {
  const data = await r(a, "DELETE", `/purchaseorders/${purchaseorder_id}`);
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  if (!process.env.ZOHO_ACCESS_TOKEN) {
    process.stderr.write(
      "Note: ZOHO_ACCESS_TOKEN env var not set — pass access_token on each tool call.\n"
    );
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("Zoho Books MCP server running on stdio\n");
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err}\n`);
  process.exit(1);
});
