
const FEED = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';

module.exports = async (req, res) => {
  // Hanya izinkan GET
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    let r;
    try {
      r = await fetch(FEED, {
        headers: {
          'User-Agent': 'jurnal-ternakxau'
        },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }

    if (!r.ok) throw new Error('Feed ' + r.status);

    const data = await r.json();

    if (!Array.isArray(data)) {
      throw new Error('Invalid feed format');
    }

    const events = data
      .map(e => ({
        title: String(e.title || ''),
        currency: String(e.country || ''),
        date: String(e.date || ''),
        impact: String(e.impact || '').toLowerCase(),
        forecast: String(e.forecast || ''),
        previous: String(e.previous || ''),
      }))
      .filter(e =>
        e.title &&
        !Number.isNaN(Date.parse(e.date))
      )
      .sort((a, b) =>
        new Date(a.date) - new Date(b.date)
      );

    res.setHeader(
      'Cache-Control',
      'public, s-maxage=3600, stale-while-revalidate=86400'
    );

    return res.status(200).json({
      success: true,
      timezone: 'Asia/Jakarta',
      events,
      updated: new Date().toISOString()
    });

  } catch (err) {
    console.error('Economic Calendar Error:', err.message);

    res.setHeader('Cache-Control', 'no-store');

    return res.status(502).json({
      success: false,
      error: 'Sumber kalender tidak bisa dihubungi'
    });
  }
};
