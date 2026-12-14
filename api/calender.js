// Vercel Function: mengambil kalender ekonomi minggu ini dari feed Forex Factory.
// Hasilnya disimpan di cache Vercel 1 jam, karena feed membatasi jumlah unduhan.
const FEED = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';

module.exports = async (req, res) => {
  try {
    const r = await fetch(FEED, { headers: { 'User-Agent': 'jurnal-ternakxau' } });
    if (!r.ok) throw new Error('feed ' + r.status);
    const data = await r.json();
    if (!Array.isArray(data)) throw new Error('format');
    const events = data
      .map(e => ({
        title: String(e.title || ''),
        currency: String(e.country || ''),
        date: String(e.date || ''),
        impact: String(e.impact || ''),
        forecast: String(e.forecast || ''),
        previous: String(e.previous || ''),
      }))
      .filter(e => e.title && !Number.isNaN(Date.parse(e.date)));
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.status(200).json({ events, updated: new Date().toISOString() });
  } catch (err) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: 'Sumber kalender tidak bisa dihubungi' });
  }
};
