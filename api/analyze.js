// api/analyze.js
function calculateEMASeries(prices, period) {
  const k = 2 / (period + 1);
  const result = new Array(prices.length).fill(null);
  if (prices.length < period) return result;
  let ema = prices.slice(0, period).reduce((a, b) => a + b, 0) / period;
  result[period - 1] = ema;
  for (let i = period; i < prices.length; i++) {
    ema = prices[i] * k + ema * (1 - k);
    result[i] = ema;
  }
  return result;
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
      `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=1h&outputsize=1500&apikey=${key.trim()}`
    );
    const data = await res.json();
    if (data && Array.isArray(data.values)) return data.values;
  }
  throw new Error("Kuota API Twelve Data habis atau key belum valid.");
}

async function discoverGeminiModel(key, baseUrl, useQueryKey) {
  const url = useQueryKey
    ? `${baseUrl}/models?key=${encodeURIComponent(key)}`
    : `${baseUrl}/models`;
  const headers = useQueryKey ? {} : { "x-goog-api-key": key };
  const res = await fetch(url, { headers });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  const list = Array.isArray(data?.models) ? data.models : [];
  return list
    .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map(m => m.name.replace(/^models\//, ""))
    .filter(name => /gemini/i.test(name) && !/embedding|imagen|veo|aqa/i.test(name));
}

async function fetchGeminiWithFallback(keys, prompt) {
  const fallbackModels = [
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.5-pro",
    "gemini-2.0-flash",
    "gemini-2.0-flash-lite"
  ];
  let lastReason = "";

  for (const rawKey of keys) {
    const key = rawKey.trim();
    const isAQKey = key.startsWith("AQ.");

    const endpoints = isAQKey
      ? [
          {
            baseUrl: "https://aiplatform.googleapis.com/v1/publishers/google",
            useQueryKey: true
          },
          {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            useQueryKey: false
          }
        ]
      : [
          {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            useQueryKey: false
          }
        ];

    for (const ep of endpoints) {
      const discovered = await discoverGeminiModel(key, ep.baseUrl, ep.useQueryKey).catch(() => []);
      const modelsToTry = discovered.length
        ? [
            ...discovered.filter(m => /flash/i.test(m)),
            ...discovered.filter(m => !/flash/i.test(m))
          ]
        : fallbackModels;

      for (const model of modelsToTry) {
        const url = ep.useQueryKey
          ? `${ep.baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(key)}`
          : `${ep.baseUrl}/models/${model}:generateContent`;
        const headers = ep.useQueryKey
          ? { "Content-Type": "application/json" }
          : { "Content-Type": "application/json", "x-goog-api-key": key };

        try {
          const res = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: prompt }] }]
            })
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) return text;
          } else {
            lastReason = `[${model}] ${data?.error?.message || `HTTP ${res.status}`}`;
          }
        } catch (err) {
          lastReason = `[${model}] ${err.message}`;
        }
      }
    }
  }

  throw new Error(
    `Gemini API gagal (${lastReason || "Tidak ada respons"}). Pastikan API Key sudah aktif dan billing/free-tier tersedia.`
  );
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

    const ema50Series = calculateEMASeries(closes, 50);
    const ema200Series = calculateEMASeries(closes, 200);

    const price  = closes[closes.length - 1];
    const ema50  = ema50Series[ema50Series.length - 1];
    const ema200 = ema200Series[ema200Series.length - 1];
    const rsi14  = calculateRSI(closes, 14);

    // Macro swing ranges (~30 days = 500 H1 bars, ~90 days = 1500 H1 bars)
    const slice30d = ordered.slice(-500);
    const high30d = Math.max(...slice30d.map(c => parseFloat(c.high)));
    const low30d  = Math.min(...slice30d.map(c => parseFloat(c.low)));

    const high90d = Math.max(...ordered.map(c => parseFloat(c.high)));
    const low90d  = Math.min(...ordered.map(c => parseFloat(c.low)));

    let bias = "NETRAL / SIDEWAYS";
    let status = "neutral";

    if (price > ema50 && ema50 > ema200 && rsi14 > 52) {
      bias = "POTENSIAL BULLISH";
      status = "bullish";
    } else if (price < ema50 && ema50 < ema200 && rsi14 < 48) {
      bias = "POTENSIAL BEARISH";
      status = "bearish";
    }

    const chartCandles = [];
    const ema50Line = [];
    const ema200Line = [];

    for (let i = 0; i < ordered.length; i++) {
      const c = ordered[i];
      const ts = Math.floor(new Date(c.datetime.replace(" ", "T") + "Z").getTime() / 1000) + 7 * 3600;
      chartCandles.push({
        time: ts,
        open: parseFloat(c.open),
        high: parseFloat(c.high),
        low: parseFloat(c.low),
        close: parseFloat(c.close)
      });
      if (ema50Series[i] !== null) {
        ema50Line.push({ time: ts, value: +ema50Series[i].toFixed(2) });
      }
      if (ema200Series[i] !== null) {
        ema200Line.push({ time: ts, value: +ema200Series[i].toFixed(2) });
      }
    }

    let aiAnalysis = null;
    if (req.query.withAI === "true") {
      const prompt = `
        Bertindaklah sebagai analis teknikal XAUUSD profesional (Smart Money & Price Action).
        Analisa struktur market XAUUSD pada timeframe H1 berdasarkan ${ordered.length} candle historis (~3 bulan):
        - Bias Sistem: ${bias}
        - Harga Penutupan H1 Saat Ini: $${price.toFixed(2)}
        - EMA 50 (H1): $${ema50.toFixed(2)}
        - EMA 200 (H1): $${ema200.toFixed(2)}
        - RSI (14): ${rsi14.toFixed(2)}
        - Swing High / Low 30 Hari: $${high30d.toFixed(2)} / $${low30d.toFixed(2)}
        - Swing High / Low 90 Hari (~3 Bulan): $${high90d.toFixed(2)} / $${low90d.toFixed(2)}

        Berikan analisa ringkas dalam bahasa Indonesia (maksimal 4 poin singkat & padat):
        1. Struktur Market Macro & H1 (posisi harga terhadap range 30-90 hari & EMA 200)
        2. Momentum & Kondisi RSI
        3. Skenario Utama (Continuation / Pullback ke area liquidity atau EMA)
        4. Batas Invalidasi & Area Likuiditas Kunci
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
      totalBars: chartCandles.length,
      high30d,
      low30d,
      high90d,
      low90d,
      candles: chartCandles,
      ema50Line,
      ema200Line,
      aiAnalysis
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
