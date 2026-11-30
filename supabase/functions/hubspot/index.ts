// Success Plan Builder: the HubSpot helper (a Supabase Edge Function).
//
// READ-ONLY. It can do exactly six things with HubSpot, and nothing else:
//   searchCompanies, getCompany, companyDeals, searchContacts, getOwner, listOwners
// plus one setup-only read (listFields, to pick which money fields to show),
// plus one Slack post (slack). It never creates, changes or deletes anything in HubSpot.
// Plus one read of FactorLab's shared pricing calculator (price): see "Price this deal" below.
//
// Safety:
// - The HubSpot key is read from the Supabase secret HUBSPOT_SECRET_KEY. It is never
//   sent back, printed, logged or put in an error message.
// - Every request must come from someone signed in with a @factorlab.com Google account.
// - Only requests from the live tool's web address are answered.
// - It stores nothing, and it never logs customer data (only an action name and a status).
// - The pricing robot's key is read from the Supabase secret GOOGLE_SA_KEY, the same way. The robot is a
//   Viewer on the calculator and asks Google for read-only access, so it can't change the sheet.

import { HyperFormula } from "npm:hyperformula@2.7.1";

const ALLOWED_ORIGINS = ["https://treyfact.github.io"];
const HUBSPOT = "https://api.hubapi.com";
const DOMAIN = "@factorlab.com";

// Which company and deal fields come back. MONEY_* stay empty until Trey picks them (step 3).
const COMPANY_FIELDS = ["name", "domain", "city", "state", "hubspot_owner_id"];
const MONEY_COMPANY_FIELDS: string[] = [];
const DEAL_FIELDS = ["dealname", "dealstage", "closedate", "pipeline"];
const MONEY_DEAL_FIELDS: string[] = [];
const CONTACT_FIELDS = ["firstname", "lastname", "email", "jobtitle"];

function cors(origin: string | null) {
  const ok = origin && ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin! : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
function reply(origin: string | null, status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(origin), "Content-Type": "application/json" } });
}

// Is this a signed-in FactorLab person? Asks Supabase who the sign-in token belongs to.
async function signedInEmail(req: Request): Promise<string | null> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/auth/v1/user", {
    headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "" },
  });
  if (!r.ok) return null;
  const u = await r.json();
  const email = String(u?.email || "").toLowerCase();
  return email.endsWith(DOMAIN) && u?.email_confirmed_at ? email : null;
}

// One read from HubSpot. GET for reads; POST only for HubSpot's search endpoints, which read.
async function hs(path: string, search?: unknown) {
  const key = Deno.env.get("HUBSPOT_SECRET_KEY");
  if (!key) throw new Error("not set up");
  const r = await fetch(HUBSPOT + path, {
    method: search ? "POST" : "GET",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: search ? JSON.stringify(search) : undefined,
  });
  if (!r.ok) throw new Error("hubspot " + r.status);   // the status number only, never HubSpot's reply text
  return r.json();
}
const digits = (v: unknown) => /^\d{1,20}$/.test(String(v || "")) ? String(v) : null;
const words = (v: unknown, max = 80) => String(v || "").trim().slice(0, max);
const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map(k => [k, o?.[k] ?? ""]));

/* ---------- Price this deal (Trey, Nov 30, 2026) ----------
   Runs the shared calculator's own formulas without touching the sheet: it reads both tabs (the formulas and
   the prices, as Viewer), loads them into a spreadsheet engine in memory, types the rep's numbers into that
   copy, reads the answers and throws the copy away. Prices and formulas are read live (kept 5 minutes), so a
   change in the sheet shows up here on its own. Cells are found by their labels, not their addresses, and
   every read first re-runs the sheet as it stands and compares with Google's own answers: if the engine and
   Google ever disagree, or a label is missing, it says so instead of giving a number. */
const PRICE_SHEET = "1V8XsM0tcuym6nZGYLHUZqmqR04yiJsa9saZUA-RxyCQ";   // FactorLab's shared calculator (only factorlab.com can open it)
const PRICE_TABS = ["Calculator", "Template"];
const PRICE_HOW = "https://www.googleapis.com/auth/spreadsheets.readonly";
let gToken: { value: string; until: number } | null = null;
let priceBook: { at: number; read: string; tabs: Record<string, unknown[][]>; seen: Record<string, unknown[][]> } | null = null;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = (t: string) => b64url(new TextEncoder().encode(t));
// The robot signs a short note with its key, and Google trades it for a one-hour, read-only pass.
async function googleToken(): Promise<string> {
  if (gToken && gToken.until > Date.now() + 60000) return gToken.value;
  const raw = Deno.env.get("GOOGLE_SA_KEY"); if (!raw) throw new Error("pricing: Pricing isn't set up yet.");
  let sa: { client_email: string; private_key: string; token_uri?: string };
  try { sa = JSON.parse(raw); } catch { throw new Error("pricing: Pricing isn't set up yet."); }
  const now = Math.floor(Date.now() / 1000), aud = sa.token_uri || "https://oauth2.googleapis.com/token";
  const unsigned = b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64urlText(JSON.stringify({ iss: sa.client_email, scope: PRICE_HOW, aud, iat: now, exp: now + 3600 }));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const r = await fetch(aud, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + b64url(sig) }) });
  if (!r.ok) throw new Error("pricing: Google didn't let the pricing robot in (" + r.status + ").");
  const j = await r.json();
  gToken = { value: j.access_token, until: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return gToken.value;
}
// Both tabs as grids: what each cell holds (a number, words or a formula) and what Google shows in it now.
async function readPriceBook() {
  if (priceBook && Date.now() - priceBook.at < 5 * 60 * 1000) return priceBook;
  const token = await googleToken();
  const q = PRICE_TABS.map(t => "ranges=" + encodeURIComponent(t + "!A1:Z80")).join("&");
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${PRICE_SHEET}?includeGridData=true&${q}&fields=sheets(properties(title),data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue))))`,
    { headers: { Authorization: "Bearer " + token } });
  if (!r.ok) throw new Error("pricing: Couldn't read the calculator (" + r.status + "). Open it and price by hand.");
  const j = await r.json(), tabs: Record<string, unknown[][]> = {}, seen: Record<string, unknown[][]> = {};
  for (const sh of j.sheets || []) {
    const title = sh.properties.title, rows = (sh.data?.[0]?.rowData || []) as any[];
    tabs[title] = rows.map(row => (row.values || []).map((c: any) => {
      const u = c.userEnteredValue || {};
      return u.formulaValue ?? u.numberValue ?? u.stringValue ?? u.boolValue ?? null;
    }));
    seen[title] = rows.map(row => (row.values || []).map((c: any) => {
      const e = c.effectiveValue || {};
      return e.numberValue ?? e.stringValue ?? e.boolValue ?? (e.errorValue ? "#ERROR" : null);
    }));
  }
  if (!PRICE_TABS.every(t => tabs[t])) throw new Error("pricing: The calculator's tabs have changed. Open it and price by hand.");
  priceBook = { at: Date.now(), read: new Date().toISOString(), tabs, seen };
  return priceBook;
}
function priceEngine(tabs: Record<string, unknown[][]>) {
  const width = Math.max(...Object.values(tabs).flatMap(g => g.map(r => r.length)), 1);
  const sheets = Object.fromEntries(Object.entries(tabs).map(([t, g]) => [t, g.map(r => Array.from({ length: width }, (_, i) => r[i] ?? null))]));
  return HyperFormula.buildFromSheets(sheets as any, { licenseKey: "gpl-v3", useArrayArithmetic: true });
}
const near = (a: unknown, b: unknown) => typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 1e-9) : String(a ?? "") === String(b ?? "");

const ACTIONS: Record<string, (b: Record<string, unknown>) => Promise<unknown>> = {
  // 1. Search companies by name, for the Account name dropdown.
  async searchCompanies(b) {
    const q = words(b.q); if (q.length < 2) return { results: [] };
    const r = await hs("/crm/v3/objects/companies/search", { query: q, limit: 8, properties: ["name", "domain", "city", "state"] });
    return { results: (r.results || []).map((c: any) => ({ id: c.id, ...pick(c.properties, ["name", "domain", "city", "state"]) })) };
  },
  // 2. Read one company, by its exact HubSpot ID.
  async getCompany(b) {
    const id = digits(b.id); if (!id) throw new Error("bad id");
    const props = COMPANY_FIELDS.concat(MONEY_COMPANY_FIELDS);
    const c = await hs(`/crm/v3/objects/companies/${id}?properties=${props.join(",")}`);
    return { id: c.id, ...pick(c.properties, props) };
  },
  // 3. Read that company's deals.
  async companyDeals(b) {
    const id = digits(b.id); if (!id) throw new Error("bad id");
    const props = DEAL_FIELDS.concat(MONEY_DEAL_FIELDS);
    const r = await hs("/crm/v3/objects/deals/search", {
      filterGroups: [{ filters: [{ propertyName: "associations.company", operator: "EQ", value: id }] }],
      properties: props, limit: 20,
    });
    return { results: (r.results || []).map((d: any) => ({ id: d.id, ...pick(d.properties, props) })) };
  },
  // 4. Search that company's contacts only, for the Who I'm working with dropdown.
  async searchContacts(b) {
    const id = digits(b.companyId); if (!id) throw new Error("bad id");
    const q = words(b.q);
    const r = await hs("/crm/v3/objects/contacts/search", {
      ...(q ? { query: q } : {}),
      filterGroups: [{ filters: [{ propertyName: "associations.company", operator: "EQ", value: id }] }],
      properties: CONTACT_FIELDS, limit: 10,
    });
    return { results: (r.results || []).map((c: any) => ({ id: c.id, ...pick(c.properties, CONTACT_FIELDS) })) };
  },
  // 5. Read an owner's name (the company's HubSpot owner).
  async getOwner(b) {
    const id = digits(b.id); if (!id) throw new Error("bad id");
    const o = await hs(`/crm/v3/owners/${id}`);
    return { id: o.id, name: [o.firstName, o.lastName].filter(Boolean).join(" ") };
  },
  // 6. FactorLab's people (HubSpot owners: name and email only), for the CSM, Backup and other FactorLab name boxes.
  async listOwners() {
    const out: { id: string; name: string; email: string }[] = []; let after = "";
    for (let i = 0; i < 5; i++) {
      const r = await hs(`/crm/v3/owners?limit=100&archived=false${after ? "&after=" + encodeURIComponent(after) : ""}`);
      for (const o of r.results || []) out.push({ id: String(o.id), name: [o.firstName, o.lastName].filter(Boolean).join(" "), email: String(o.email || "") });
      after = r.paging?.next?.after || ""; if (!after) break;
    }
    return { results: out.filter(o => o.name || o.email) };
  },
  // Setup only (step 3): the names of company and deal fields, so Trey can pick the money ones.
  async listFields(b) {
    const obj = b.object === "deals" ? "deals" : "companies";
    const r = await hs(`/crm/v3/properties/${obj}`);
    return { results: (r.results || []).map((p: any) => ({ name: p.name, label: p.label, type: p.type })) };
  },
  // Price this deal: the shared calculator's own answer for these numbers. Reads only; the sheet never changes.
  async price(b) {
    const num = (v: unknown, lo: number, hi: number) => { const n = Number(v ?? 0); if (!Number.isFinite(n) || n < lo || n > hi) throw new Error("pricing: Check the numbers you typed."); return n; };
    const ins = { users: num(b.users, 1, 1e7), bi: num(b.bi, 0, 1e7), impl: num(b.impl, 0, 1e5), svc: num(b.svc, 0, 1e5), disc: num(b.disc, 0, 100) / 100 };
    const book = await readPriceBook(), calc = book.tabs.Calculator, hf = priceEngine(book.tabs), sid = hf.getSheetId("Calculator")!;
    // 1. The self-check: the sheet as it stands must come out the same here as in Google.
    for (let r = 0; r < calc.length; r++) for (let c = 0; c < calc[r].length; c++) {
      if (typeof calc[r][c] !== "string" || !String(calc[r][c]).startsWith("=")) continue;
      const want = book.seen.Calculator[r]?.[c], got = hf.getCellValue({ sheet: sid, row: r, col: c });
      if (want === "#ERROR" || (typeof got === "object" && got !== null && want == null)) continue;
      if (!near(got, want)) throw new Error("pricing: The calculator uses something this tool can't run yet. Open it and price by hand.");
    }
    // 2. Find the boxes by their labels: the cell just right of each label.
    const find = (re: RegExp, formula: boolean | null) => {
      for (let r = 0; r < calc.length; r++) for (let c = 0; c + 1 < (calc[r] || []).length; c++) {
        if (typeof calc[r][c] !== "string" || !re.test(String(calc[r][c]).trim())) continue;
        const v = calc[r][c + 1], isF = typeof v === "string" && v.startsWith("=");
        if (formula === null || isF === formula) return { row: r, col: c + 1, label: String(calc[r][c]).trim().replace(/:$/, "") };
      }
      throw new Error("pricing: The calculator's layout has changed. Open it and price by hand.");
    };
    const at = {
      users: find(/^users$/i, false), bi: find(/^bi users$/i, false), impl: find(/^implementation hours$/i, false),
      svc: find(/^service hours \(annual\)$/i, false), disc: find(/^applied discount:?$/i, false),
      tier: find(/^tier$/i, true), perUser: find(/^user\/month$/i, true), base: find(/^base$/i, true),
      total: find(/^total annual$/i, true), monthly: find(/^total monthly$/i, true), setup: find(/^implementation$/i, true),
      hours: find(/^service hours \(annual\)$/i, true),
    };
    // The discount limits: every "... Max (N%)" line, whoever's name it carries.
    const caps: { row: number; col: number; label: string }[] = [];
    for (let r = 0; r < calc.length; r++) for (let c = 0; c + 1 < (calc[r] || []).length; c++)
      if (typeof calc[r][c] === "string" && /max \(\d+%\)$/i.test(String(calc[r][c]).trim())) caps.push({ row: r, col: c + 1, label: String(calc[r][c]).trim() });
    // 3. Type their numbers into the copy in memory, then read the answers.
    for (const k of ["users", "bi", "impl", "svc", "disc"] as const) hf.setCellContents({ sheet: sid, row: at[k].row, col: at[k].col }, [[ins[k]]]);
    const get = (k: keyof typeof at) => { const v = hf.getCellValue({ sheet: sid, row: at[k].row, col: at[k].col }); return typeof v === "object" && v !== null ? null : v; };
    const limits = caps.map(x => { const v = hf.getCellValue({ sheet: sid, row: x.row, col: x.col }); return { label: x.label, annual: typeof v === "number" ? v : null }; });
    const out: Record<string, unknown> = { read: book.read, tier: get("tier"), perUser: get("perUser"), base: get("base"), total: get("total"), monthly: get("monthly"),
      setup: get("setup"), hours: get("hours"), limits, discLabel: at.disc.label };
    // The Calculator page (b.full): the rest of the sheet, all found by labels, so the page can lay it out in full.
    if (b.full) {
      const val = (r: number, c: number) => { const v = hf.getCellValue({ sheet: sid, row: r, col: c }); return typeof v === "object" && v !== null ? null : v; };
      const opt = (re: RegExp, formula: boolean | null) => { try { return find(re, formula); } catch { return null; } };
      const jsa = opt(/^monthly jsa/i, true), days = opt(/^days\/month$/i, false), rate = opt(/^prepaid hours rate$/i, false), cost = opt(/^cost of hours$/i, true);
      // Discount authority: the rows under its header, each with a year and a month.
      const auth: { label: string; annual: unknown; monthly: unknown }[] = []; let authHead: string[] = [];
      const ah = opt(/^discount authority:?$/i, null);
      if (ah) {
        authHead = [calc[ah.row][ah.col], calc[ah.row][ah.col + 1]].map(x => String(x ?? ""));
        for (let r = ah.row + 1; r < calc.length; r++) {
          const l = calc[r]?.[ah.col - 1]; if (typeof l !== "string" || !l.trim() || !String(calc[r][ah.col] ?? "").startsWith("=")) break;
          auth.push({ label: l.trim(), annual: val(r, ah.col), monthly: val(r, ah.col + 1) });
        }
      }
      // The tier table: the header row above "Users (Up To)", then every labeled row under it.
      let table: { head: string[]; rows: { label: string; cells: unknown[] }[] } | null = null;
      const tu = opt(/^users \(up to\)$/i, null);
      if (tu) {
        const lc = tu.col - 1, head: string[] = [];
        for (let c = tu.col; calc[tu.row - 1]?.[c] != null && String(calc[tu.row - 1][c]).trim(); c++) head.push(String(hf.getCellValue({ sheet: sid, row: tu.row - 1, col: c })));
        const rows: { label: string; cells: unknown[] }[] = [];
        for (let r = tu.row; r < calc.length; r++) {
          const l = calc[r]?.[lc]; if (typeof l !== "string" || !l.trim() || l.trim().startsWith("*")) break;
          rows.push({ label: l.trim(), cells: head.map((_, i) => val(r, tu.col + i)) });
        }
        table = { head, rows };
      }
      const notes = calc.flat().filter(x => typeof x === "string" && x.trim().startsWith("*")).map(x => String(x).trim());
      // The starting numbers, from the hidden Template tab the sheet's own Reset uses.
      const tpl = book.tabs.Template, dv = (k: keyof typeof at) => { const v = tpl?.[at[k].row]?.[at[k].col]; return typeof v === "number" ? v : 0; };
      Object.assign(out, {
        sheet: {
          users: ins.users, jsa: jsa ? val(jsa.row, jsa.col) : null, jsaLabel: jsa?.label, days: days ? val(days.row, days.col) : null,
          rate: rate ? val(rate.row, rate.col) : null, cost: cost ? val(cost.row, cost.col) : null,
          authHead, auth, table, notes,
          defaults: { users: dv("users"), bi: dv("bi"), impl: dv("impl"), svc: dv("svc"), disc: Math.round(dv("disc") * 10000) / 100 },
        },
      });
    }
    hf.destroy();
    return out;
  },
  // Slack: account name, who built it and the HubSpot link. Never money. Skipped until the webhook secret exists.
  async slack(b) {
    const hook = Deno.env.get("SLACK_WEBHOOK_URL"); if (!hook) return { skipped: true };
    const id = digits(b.companyId);
    const link = id ? `https://app-na2.hubspot.com/contacts/246468046/record/0-2/${id}` : "";
    const text = `New success plan: *${words(b.account, 120)}*, built by ${words(b.by, 80)}${link ? `\n${link}` : ""}`;
    const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
    return { posted: r.ok };
  },
};

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST" || !origin || !ALLOWED_ORIGINS.includes(origin)) return reply(origin, 403, { error: "Not allowed" });
  const email = await signedInEmail(req);
  if (!email) return reply(origin, 401, { error: "Sign in with your FactorLab Google account" });
  let body: Record<string, unknown>;
  try {
    const text = await req.text();
    if (text.length > 2000) return reply(origin, 413, { error: "Too long" });
    body = JSON.parse(text);
  } catch { return reply(origin, 400, { error: "Bad request" }); }
  const action = ACTIONS[String(body.action)];
  if (!action) return reply(origin, 400, { error: "Not allowed" });
  try {
    return reply(origin, 200, await action(body));
  } catch (e) {
    const m = String((e as Error).message || "");
    console.log(String(body.action), m.startsWith("hubspot ") ? m : m.startsWith("pricing: ") ? "pricing" : "failed");   // action and status only
    if (m.startsWith("pricing: ")) return reply(origin, 502, { error: m.slice(9) });
    return reply(origin, 502, { error: m === "not set up" ? "HubSpot isn't set up yet" : m.startsWith("hubspot 403") ? "HubSpot said no (missing permission)" : "HubSpot didn't answer. Type it in by hand." });
  }
});
