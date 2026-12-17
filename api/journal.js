// api/journal.js
// GET   /api/journal            -> daftar trade (+ sinkron otomatis jika data sudah > 60 detik)
// PATCH /api/journal?id=<uuid>  -> ubah kolom manual (setup, emotion, notes, rating, tags, screenshot_url)
// Opsional: isi JOURNAL_VIEW_KEY di Vercel untuk mewajibkan header "x-journal-key".
import { hasJournalConfig, syncJournal, getLastSyncedAt, sb } from "./_journal-sync.js";

export const config = { maxDuration: 30 };

const MIN_AUTO_SYNC_MS = 60 * 1000;
const EDITABLE = ["setup", "emotion", "notes", "rating", "tags", "screenshot_url"];

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (process.env.JOURNAL_VIEW_KEY && req.headers["x-journal-key"] !== process.env.JOURNAL_VIEW_KEY) {
    return res.status(401).json({ error: "Tidak diizinkan." });
  }
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: "Isi SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY di Vercel." });
  }
  // Opsional: batasi ke satu akun MT5 (isi JOURNAL_ACCOUNT_ID dengan nomor login MT5). Kosong = semua akun.
  const acctId = (process.env.JOURNAL_ACCOUNT_ID || "").trim();
  const acctQ = acctId ? `account_id=eq.${encodeURIComponent(acctId)}` : "";

  try {
    if (req.method === "PATCH") {
      const id = String(req.query.id || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "id tidak valid." });
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
      const patch = {};
      for (const k of EDITABLE) if (k in body) patch[k] = body[k];
      if (!Object.keys(patch).length) return res.status(400).json({ error: "Tidak ada kolom yang boleh diubah." });
      const rows = await sb(`journal_trades?id=eq.${id}${acctQ ? `&${acctQ}` : ""}`, {
        method: "PATCH", body: patch, prefer: "return=representation"
      });
      return res.status(200).json({ ok: true, trade: rows?.[0] || null });
    }

    if (req.method !== "GET") return res.status(405).json({ error: "Method tidak didukung." });

    // sinkron otomatis saat jurnal dibuka (dibatasi maksimal 1x per 60 detik)
    let sync = { skipped: true };
    if (hasJournalConfig()) {
      const last = await getLastSyncedAt().catch(() => null);
      if (!last || Date.now() - last.getTime() > MIN_AUTO_SYNC_MS) {
        sync = await syncJournal().catch(err => ({ error: err.message }));
      } else {
        sync = { skipped: true, lastSyncedAt: last.toISOString() };
      }
    } else {
      // mode EA: data didorong oleh EA MT5, tampilkan waktu push terakhir
      const st = await sb("journal_sync_state?select=account_id,last_synced_at&order=last_synced_at.desc&limit=1").catch(() => null);
      sync = { mode: "ea", lastPushAt: st?.[0]?.last_synced_at || null };
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
    const q = [];
    if (acctQ) q.push(acctQ);
    if (["open", "closed"].includes(req.query.status)) q.push(`status=eq.${req.query.status}`);
    q.push("order=open_time.desc", `limit=${limit}`);
    const trades = await sb(`journal_trades?${q.join("&")}`);
    return res.status(200).json({ trades, sync });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
