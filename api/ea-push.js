// api/ea-push.js
// Menerima kiriman dari EA MT5 (TernakXAU_JournalPush.mq5) dan menyimpannya ke Supabase.
// Auth: header "Authorization: Bearer <EA_PUSH_TOKEN>".
import crypto from "node:crypto";
import { sb } from "./_journal-sync.js";

export const config = { maxDuration: 15 };

const MAX_TRADES = 200;

const num = v => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const px = v => { const n = num(v); return n !== null && n > 0 ? n : null; };
const iso = v => { const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };

function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function cleanTrade(accountId, t) {
  if (!t || typeof t !== "object") return null;
  const position_id = String(t.position_id ?? "");
  if (!/^\d{1,20}$/.test(position_id)) return null;
  const symbol = String(t.symbol || "");
  if (!/^[\w.#\-]{1,32}$/.test(symbol)) return null;
  const direction = t.direction === "buy" || t.direction === "sell" ? t.direction : null;
  const volume = num(t.volume), open_price = num(t.open_price), open_time = iso(t.open_time);
  if (!direction || !(volume > 0) || open_price === null || !open_time) return null;

  const status = t.status === "closed" ? "closed" : "open";
  const row = {
    account_id: accountId, position_id, symbol, direction, volume, open_time, open_price,
    sl: px(t.sl), tp: px(t.tp),
    commission: num(t.commission) ?? 0, swap: num(t.swap) ?? 0, profit: num(t.profit) ?? 0,
    status, magic: num(t.magic),
    comment: t.comment ? String(t.comment).slice(0, 200) : null
  };
  if (status === "closed") {
    const close_time = iso(t.close_time), close_price = num(t.close_price);
    if (!close_time || close_price === null) return null;
    row.close_time = close_time;
    row.close_price = close_price;
  }
  return row;
}

const upsert = rows =>
  rows.length
    ? sb("journal_trades?on_conflict=account_id,position_id", {
        method: "POST", body: rows, prefer: "resolution=merge-duplicates,return=minimal"
      })
    : null;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Gunakan POST." });

  const token = (process.env.EA_PUSH_TOKEN || "").trim();
  if (token.length < 16) return res.status(500).json({ error: "EA_PUSH_TOKEN belum diisi (min. 16 karakter) di Vercel." });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum diisi di Vercel." });
  }
  const provided = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!safeEqual(provided, token)) return res.status(401).json({ error: "Token salah." });

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const account = String(body.account ?? "");
    if (!/^\d{1,20}$/.test(account)) return res.status(400).json({ error: "account tidak valid." });
    const list = Array.isArray(body.trades) ? body.trades : [];
    if (list.length > MAX_TRADES) return res.status(413).json({ error: `Maksimal ${MAX_TRADES} trade per request.` });

    const cleaned = list.map(t => cleanTrade(account, t));
    const rows = cleaned.filter(Boolean);
    const openRows = rows.filter(r => r.status === "open");
    const closedRows = rows.filter(r => r.status === "closed");

    await upsert(openRows);     // open dulu, lalu closed (agar closed menang jika dua-duanya ada)
    await upsert(closedRows);
    await sb("journal_sync_state?on_conflict=account_id", {
      method: "POST",
      body: [{ account_id: account, last_synced_at: new Date().toISOString() }],
      prefer: "resolution=merge-duplicates,return=minimal"
    });

    return res.status(200).json({
      ok: true, open: openRows.length, closed: closedRows.length, rejected: list.length - rows.length
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
