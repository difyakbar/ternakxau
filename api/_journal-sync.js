// api/_journal-sync.js
// Sinkronisasi posisi/deal dari MetaApi (akun MT5 Exness) ke tabel Supabase journal_trades.
// Awalan "_" = bukan endpoint Vercel.

const TABLE = "journal_trades";
const STATE_TABLE = "journal_sync_state";
const OVERLAP_MS = 6 * 3600 * 1000;   // tumpang tindih agar tidak ada deal yang terlewat
const MAX_RECONCILE = 40;             // batas posisi yang di-fetch per sinkronisasi
const EPS = 1e-9;

/* ---------- MetaApi ---------- */
function clientBase() {
  if (process.env.METAAPI_CLIENT_BASE_URL) return process.env.METAAPI_CLIENT_BASE_URL.replace(/\/+$/, "");
  const region = process.env.METAAPI_REGION || "new-york";
  return `https://mt-client-api-v1.${region}.agiliumtrade.ai`;
}

export function hasJournalConfig() {
  return Boolean(
    process.env.METAAPI_TOKEN && process.env.METAAPI_ACCOUNT_ID &&
    process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

async function mapi(path) {
  const id = encodeURIComponent(process.env.METAAPI_ACCOUNT_ID.trim());
  const res = await fetch(`${clientBase()}/users/current/accounts/${id}${path}`, {
    headers: { "auth-token": process.env.METAAPI_TOKEN.trim() },
    signal: AbortSignal.timeout(12000)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`MetaApi ${path.split("?")[0]}: ${data?.message || `HTTP ${res.status}`}`);
  return data;
}

const asList = d => (Array.isArray(d) ? d : Array.isArray(d?.deals) ? d.deals : []);

async function fetchDealsInWindow(from, to) {
  const all = [];
  for (let offset = 0; offset <= 5000; offset += 1000) {
    const data = await mapi(`/history-deals/time/${from.toISOString()}/${to.toISOString()}?offset=${offset}&limit=1000`);
    const deals = asList(data);
    all.push(...deals);
    if (deals.length < 1000) break;
  }
  return all;
}

const fetchDealsOfPosition = async id => asList(await mapi(`/history-deals/position/${encodeURIComponent(id)}`));

/* ---------- Supabase (PostgREST lewat fetch, tanpa dependensi) ---------- */
function sbHeaders(extra = {}) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY.trim();
  const h = { apikey: key, "Content-Type": "application/json", ...extra };
  if (key.startsWith("eyJ")) h.Authorization = `Bearer ${key}`; // key JWT lama; key "sb_secret_" cukup via apikey
  return h;
}

export async function sb(path, { method = "GET", body, prefer } = {}) {
  const res = await fetch(`${process.env.SUPABASE_URL.trim().replace(/\/+$/, "")}/rest/v1/${path}`, {
    method,
    headers: sbHeaders(prefer ? { Prefer: prefer } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(12000)
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`Supabase ${method} ${path.split("?")[0]}: ${data?.message || `HTTP ${res.status}`}`);
  return data;
}

const upsert = (rows) =>
  rows.length
    ? sb(`${TABLE}?on_conflict=account_id,position_id`, {
        method: "POST", body: rows, prefer: "resolution=merge-duplicates,return=minimal"
      })
    : null;

export async function getLastSyncedAt() {
  const acct = encodeURIComponent(process.env.METAAPI_ACCOUNT_ID.trim());
  const r = await sb(`${STATE_TABLE}?account_id=eq.${acct}&select=last_synced_at`);
  return r?.[0]?.last_synced_at ? new Date(r[0].last_synced_at) : null;
}

/* ---------- Logika jurnal ---------- */
const num = v => (v === undefined || v === null || v === "" ? null : Number(v));
const sum = (arr, f) => arr.reduce((a, d) => a + (Number(f(d)) || 0), 0);
const wavg = (arr) => {
  const v = sum(arr, d => d.volume);
  return v > 0 ? sum(arr, d => d.volume * d.price) / v : Number(arr[0]?.price);
};

// Bangun satu baris jurnal dari semua deal sebuah posisi. Hanya untuk posisi yang sudah tertutup penuh.
export function buildClosedTrade(accountId, positionId, deals) {
  const trading = deals.filter(d => /^DEAL_TYPE_(BUY|SELL)$/.test(d.type));
  const ins = trading.filter(d => d.entryType === "DEAL_ENTRY_IN");
  const outs = trading.filter(d => ["DEAL_ENTRY_OUT", "DEAL_ENTRY_OUT_BY", "DEAL_ENTRY_INOUT"].includes(d.entryType));
  if (!ins.length || !outs.length) return null;

  const inVol = sum(ins, d => d.volume);
  const outVol = sum(outs, d => d.volume);
  if (outVol < inVol - EPS) return null; // masih partial close, biarkan tercatat sebagai open

  const byTime = (a, b) => new Date(a.time) - new Date(b.time);
  const first = ins.slice().sort(byTime)[0];
  const lastOut = outs.slice().sort(byTime).at(-1);

  return {
    account_id: accountId,
    position_id: String(positionId),
    symbol: first.symbol,
    direction: first.type === "DEAL_TYPE_BUY" ? "buy" : "sell",
    volume: inVol,
    open_time: first.time,
    open_price: wavg(ins),
    close_time: lastOut.time,
    close_price: wavg(outs),
    commission: sum(trading, d => d.commission),
    swap: sum(trading, d => d.swap),
    profit: sum(trading, d => d.profit),
    status: "closed",
    magic: num(first.magic),
    comment: first.comment || null
  };
}

export function buildOpenTrade(accountId, p) {
  return {
    account_id: accountId,
    position_id: String(p.id),
    symbol: p.symbol,
    direction: p.type === "POSITION_TYPE_BUY" ? "buy" : "sell",
    volume: Number(p.volume),
    open_time: p.time,
    open_price: Number(p.openPrice),
    sl: num(p.stopLoss),
    tp: num(p.takeProfit),
    commission: Number(p.commission) || 0,
    swap: Number(p.swap) || 0,
    profit: Number(p.profit) || 0,
    status: "open",
    magic: num(p.magic),
    comment: p.comment || null
  };
}

async function inChunks(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

export async function syncJournal({ days } = {}) {
  const accountId = process.env.METAAPI_ACCOUNT_ID.trim();
  const acct = encodeURIComponent(accountId);
  const now = new Date();

  let from;
  if (days) from = new Date(now - Number(days) * 86400000);
  else {
    const last = await getLastSyncedAt();
    from = last
      ? new Date(last.getTime() - OVERLAP_MS)
      : new Date(now - (Number(process.env.SYNC_DAYS_BACK) || 7) * 86400000);
  }

  const [positions, windowDeals, staleRows] = await Promise.all([
    mapi("/positions").then(asList),
    fetchDealsInWindow(from, new Date(now.getTime() + 60000)),
    sb(`${TABLE}?account_id=eq.${acct}&status=eq.open&select=position_id`)
  ]);

  const openIds = new Set(positions.map(p => String(p.id)));

  // kelompokkan deal per posisi
  const grouped = new Map();
  for (const d of windowDeals) {
    if (!d.positionId) continue; // deposit/withdraw/balance
    const k = String(d.positionId);
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(d);
  }

  // posisi yang perlu dicek: ada deal keluar di jendela waktu, atau tercatat open di DB tapi sudah tidak open
  const candidates = new Set();
  for (const [id, ds] of grouped) {
    if (!openIds.has(id) && ds.some(d => d.entryType && d.entryType !== "DEAL_ENTRY_IN")) candidates.add(id);
  }
  for (const r of staleRows || []) if (!openIds.has(r.position_id)) candidates.add(r.position_id);

  const needFetch = [];
  const closedRows = [];
  for (const id of candidates) {
    const ds = grouped.get(id) || [];
    if (ds.some(d => d.entryType === "DEAL_ENTRY_IN")) {
      const row = buildClosedTrade(accountId, id, ds);
      if (row) closedRows.push(row);
    } else needFetch.push(id);
  }

  // deal masuk berada di luar jendela waktu -> ambil lengkap per posisi
  const fetched = await inChunks(needFetch.slice(0, MAX_RECONCILE), 5, async id => {
    try { return buildClosedTrade(accountId, id, await fetchDealsOfPosition(id)); }
    catch { return null; }
  });
  closedRows.push(...fetched.filter(Boolean));

  const openRows = positions.map(p => buildOpenTrade(accountId, p));

  await upsert(openRows);
  await upsert(closedRows);
  await sb(`${STATE_TABLE}?on_conflict=account_id`, {
    method: "POST",
    body: [{ account_id: accountId, last_synced_at: now.toISOString() }],
    prefer: "resolution=merge-duplicates,return=minimal"
  });

  return {
    from: from.toISOString(),
    to: now.toISOString(),
    open: openRows.length,
    closed: closedRows.length,
    skipped: Math.max(0, needFetch.length - MAX_RECONCILE)
  };
}
