// Vercel Function: kalender ekonomi minggu ini dari feed Forex Factory.
// LOKASI FILE HARUS: api/calendar.js  (URL-nya jadi /api/calendar)
// Hasil di-cache Vercel 1 jam karena feed membatasi jumlah unduhan (HTTP 429).
const FEED = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';

// Salinan terakhir yang berhasil, dipakai bila feed sedang 429/down (selama instance masih hidup).
let lastGood = null;

async function pull() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(FEED, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; jurnal-ternakxau)', Accept: 'application/json' },
      signal: ctl.signal,
    });
    if (!r.ok) throw new Error('feed ' + r.status);
    const data = await r.json();
    if (!Array.isArray(data)) throw new Error('format');
    return data
      .map(e => ({
        title: String(e.title || ''),
        currency: String(e.country || ''),
        date: String(e.date || ''),
        impact: String(e.impact || ''),
        forecast: String(e.forecast || ''),
        previous: String(e.previous || ''),
      }))
      .filter(e => e.title && !Number.isNaN(Date.parse(e.date)));
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async (req, res) => {
  try {
    const events = await pull();
    lastGood = { events, updated: new Date().toISOString() };
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.status(200).json(lastGood);
  } catch (err) {
    console.error('calendar:', err && err.message);
    if (lastGood) {
      res.setHeader('Cache-Control', 'public, s-maxage=120');
      return res.status(200).json(lastGood);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: 'Sumber kalender tidak bisa dihubungi' });
  }
};
