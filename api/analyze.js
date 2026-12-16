// api/analyze.js
function calculateEMA(prices, period) {
  const k = 2 / (period + 1);
  let ema = prices.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < prices.length; i++) {
    ema = prices[i] * k + ema * (1 - k);
  }
  return ema;
}

function calculateRSI(prices, period = 14) {
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = prices[i] - prices[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < prices.length; i++) {
    const diff = prices[i] - prices[i - 1];
    avgGain = (avgGain * (period - 1) + (diff >= 0 ? diff : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

async function fetchTwelveDataWithFallback(keys) {
  for (const key of keys) {
    const res = await fetch(
      `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=1h&outputsize=220&apikey=${key.trim()}`
    );
    const data = await res.json();
    if (data && Array.isArray(data.values)) return data.values;
  }
  throw new Error("Kuota API Twelve Data habis atau key belum valid.");
}

async function fetchGeminiWithFallback(keys, prompt) {
  for (const rawKey of keys) {
    const key = rawKey.trim();
    const endpoints = key.startsWith("AQ.")
      ? [
          `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=${key}`,
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${key}`
        ]
      : [
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${key}`
        ];

    for (const url of endpoints) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
      });
      if (res.ok) {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return text;
      }
    }
  }
  throw new Error("Kuota Gemini API sedang penuh atau format key tidak dikenali.");
}

export default async function handler(req, res) {
  const twelveKeys = (process.env.TWELVE_DATA_KEYS || "").split(",").filter(Boolean);
  const geminiKeys = (process.env.GEMINI_API_KEYS || "").split(",").filter(Boolean);

  if (!twelveKeys.length || !geminiKeys.length) {
    return res.status(500).json({ error: "API Key belum diisi di Environment Variables Vercel." });
  }

  try {
    const rawCandles = await fetchTwelveDataWithFallback(twelveKeys);
    const ordered = rawCandles.slice().reverse();
    const closes = ordered.map(c => parseFloat(c.close));

    const price  = closes[closes.length - 1];
    const ema50  = calculateEMA(closes, 50);
    const ema200 = calculateEMA(closes, 200);
    const rsi14  = calculateRSI(closes, 14);

    let bias = "NETRAL / SIDEWAYS";
    let status = "neutral";

    if (price > ema50 && ema50 > ema200 && rsi14 > 52) {
      bias = "POTENSIAL BULLISH";
      status = "bullish";
    } else if (price < ema50 && ema50 < ema200 && rsi14 < 48) {
      bias = "POTENSIAL BEARISH";
      status = "bearish";
    }

    // Format 160 candle H1 terakhir untuk grafik Lightweight Charts (WIB)
    const chartCandles = ordered.slice(-160).map(c => {
      const ts = Math.floor(new Date(c.datetime.replace(" ", "T") + "Z").getTime() / 1000) + 7 * 3600;
      return {
        time: ts,
        open: parseFloat(c.open),
        high: parseFloat(c.high),
        low: parseFloat(c.low),
        close: parseFloat(c.close)
      };
    });

    let aiAnalysis = null;
    if (req.query.withAI === "true") {
      const prompt = `
        Bertindaklah sebagai analis teknikal XAUUSD profesional.
        Analisa kondisi market XAUUSD pada timeframe H1 saat ini:
        - Bias Sistem: ${bias}
        - Harga Penutupan H1: $${price.toFixed(2)}
        - EMA 50 (H1): $${ema50.toFixed(2)}
        - EMA 200 (H1): $${ema200.toFixed(2)}
        - RSI (14): ${rsi14.toFixed(2)}

        Berikan analisa ringkas dalam bahasa Indonesia (maksimal 4 poin singkat):
        1. Struktur Tren H1
        2. Momentum & Kondisi RSI
        3. Skenario Utama (Continuation / Pullback)
        4. Batas Invalidasi (Level EMA kunci)
      `;
      aiAnalysis = await fetchGeminiWithFallback(geminiKeys, prompt);
    }

    res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=60");

    return res.status(200).json({
      price,
      ema50,
      ema200,
      rsi14,
      bias,
      status,
      candles: chartCandles,
      aiAnalysis
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
