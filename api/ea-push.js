// api/ea-push.js  (mandiri: tidak butuh file lain)
// Menerima posisi closed dari EA MT5 dan menulisnya ke tabel jurnal_docs milik web jurnal,
// dengan format yang sama seperti hasil "Impor laporan MT5" di index.html.
// Catatan/setup/mood yang sudah kamu isi di jurnal TIDAK ditimpa.
import crypto from "node:crypto";

export const config = { maxDuration: 20 };

const TABLE = "jurnal_docs";
const CHUNK = 1200;       // sama dengan saveImport di index.html
const MAX_TRADES = 200;

/* ---------- Supabase (PostgREST lewat fetch) ---------- */
async function sb(path, { method = "GET", body, prefer } = {}) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY.trim();
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${process.env.SUPABASE_URL.trim().replace(/\/+$/, "")}/rest/v1/${path}`, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`Supabase ${method} ${path.split("?")[0]}: ${data?.message || `HTTP ${res.status}`}`);
  return data;
}

async function loadImportDocs(owner) {
  const out = [];
  for (let offset = 0; ; offset += 100) {
    const data = await sb(`${TABLE}?user_id=eq.${owner}&select=id,body&order=id&limit=100&offset=${offset}`);
    out.push(...data);
    if (data.length < 100) break;
  }
  return out.filter(d => d.body?.kind === "imp");
}

/* ---------- validasi ---------- */
const num = v => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const px = v => { const n = num(v); return n !== null && n > 0 ? n : null; };
const stamp = v => {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 19).replace("T", " ");
};

function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

// baris format jurnal: [pid, buka, tutup, B/S, simbol, lot, entry, exit, sl, tp, fee, profit]
function toRow(t) {
  if (!t || typeof t !== "object" || t.status !== "closed") return null;
  const pid = String(t.position_id ?? "");
  if (!/^\d{1,15}$/.test(pid)) return null;
  const symbol = String(t.symbol || "");
  if (!/^[\w.#\-]{1,32}$/.test(symbol)) return null;
  if (t.direction !== "buy" && t.direction !== "sell") return null;
  const lot = num(t.volume), entry = num(t.open_price), exit = num(t.close_price);
  const open = stamp(t.open_time), close = stamp(t.close_time);
  if (!(lot > 0) || entry === null || exit === null || !open || !close) return null;
  const fee = Math.round(((num(t.commission) ?? 0) + (num(t.swap) ?? 0)) * 100) / 100;
  return [Number(pid), open, close, t.direction === "buy" ? "B" : "S", symbol, lot, entry, exit,
          px(t.sl), px(t.tp), fee, num(t.profit) ?? 0];
}

/* ---------- penggabungan (meniru saveImport di index.html) ---------- */
const rowsOf = d => { try { return JSON.parse(d.body.rows); } catch { return []; } };

function merge(docs, incoming) {
  const incomingIds = new Set(incoming.map(r => r[0]));
  const extra = new Map(), oldLv = new Map(), existing = new Set(), keep = [];
  for (const d of docs) {
    for (const r of rowsOf(d)) {
      existing.add(r[0]);
      if (r[12]) extra.set(r[0], r[12]);
      oldLv.set(r[0], [r[8], r[9]]);
      if (!incomingIds.has(r[0])) keep.push(r);
    }
  }
  const fresh = incoming.map(r => {
    const row = r.slice(), o = oldLv.get(r[0]);
    if (o) { if (row[8] == null && o[0] != null) row[8] = o[0]; if (row[9] == null && o[1] != null) row[9] = o[1]; }
    return extra.has(r[0]) ? [...row, extra.get(r[0])] : row;
  });
  const merged = [...keep, ...fresh]
    .sort((a, b) => a[2].localeCompare(b[2]) || a[0] - b[0]);

  const months = {};
  for (const r of merged) (months[r[2].slice(0, 7)] ||= []).push(r);
  const next = new Map();
  for (const [mo, rows] of Object.entries(months)) {
    for (let i = 0; i * CHUNK < rows.length; i++) {
      next.set(`imp-${mo}-${i}`, JSON.stringify(rows.slice(i * CHUNK, (i + 1) * CHUNK)));
    }
  }
  const before = new Map(docs.map(d => [d.id, d.body.rows]));
  const changed = [...next].filter(([id, json]) => before.get(id) !== json);
  const removed = docs.filter(d => !next.has(d.id)).map(d => d.id);
  const added = incoming.filter(r => !existing.has(r[0])).length;
  return { changed, removed, added, updated: incoming.length - added };
}

/* ---------- handler ---------- */
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Gunakan POST." });

  const token = (process.env.EA_PUSH_TOKEN || "").trim();
  if (token.length < 16) return res.status(500).json({ error: "EA_PUSH_TOKEN belum diisi (min. 16 karakter) di Vercel." });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum diisi di Vercel." });
  }
  const owner = (process.env.JOURNAL_USER_ID || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(owner)) {
    return res.status(500).json({ error: "JOURNAL_USER_ID belum diisi (UUID pemilik jurnal dari Supabase > Authentication > Users)." });
  }
  const provided = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!safeEqual(provided, token)) return res.status(401).json({ error: "Token salah." });

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const list = Array.isArray(body.trades) ? body.trades : [];
    if (list.length > MAX_TRADES) return res.status(413).json({ error: `Maksimal ${MAX_TRADES} trade per request.` });

    const wanted = list.filter(t => t && t.status === "closed");   // posisi open tidak dipakai jurnal
    const incoming = wanted.map(toRow).filter(Boolean);
    if (!incoming.length) {
      return res.status(200).json({ ok: true, received: list.length, added: 0, updated: 0, rejected: wanted.length });
    }

    const docs = await loadImportDocs(owner);     // gagal baca = batal, supaya data lama tidak rusak
    const { changed, removed, added, updated } = merge(docs, incoming);

    if (changed.length) {
      await sb(`${TABLE}?on_conflict=user_id,id`, {
        method: "POST",
        body: changed.map(([id, rows]) => ({ user_id: owner, id, body: { kind: "imp", rows } })),
        prefer: "resolution=merge-duplicates,return=minimal"
      });
    }
    for (const id of removed) await sb(`${TABLE}?user_id=eq.${owner}&id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });

    return res.status(200).json({
      ok: true, received: list.length, added, updated,
      rejected: wanted.length - incoming.length, docsWritten: changed.length
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
