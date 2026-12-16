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

function keysOf(name) {
  return (process.env[name] || "").split(",").map(k => k.trim()).filter(Boolean);
}

async function fetchClaudeWithFallback(keys, prompt) {
  const models = process.env.CLAUDE_MODEL
    ? [process.env.CLAUDE_MODEL]
    : ["claude-sonnet-5-5", "claude-haiku-5-5"];
  let lastReason = "";

  for (const key of keys) {
    for (const model of models) {
      try {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": key,
            "anthropic-version": "2023-06-01"
          },
          body: JSON.stringify({
            model,
            max_tokens: 1200,
            messages: [{ role: "user", content: prompt }]
          }),
          signal: AbortSignal.timeout(25000)
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          const text = (data.content || [])
            .filter(b => b.type === "text")
            .map(b => b.text)
            .join("\n")
            .trim();
          if (text) return text;
          lastReason = `[${model}] respons kosong`;
        } else {
          lastReason = `[${model}] ${data?.error?.message || `HTTP ${res.status}`}`;
        }
      } catch (err) {
        lastReason = `[${model}] ${err.message}`;
      }
    }
  }
  throw new Error(`Claude API gagal (${lastReason || "Tidak ada respons"}). Pastikan API Key Anthropic aktif dan saldo kredit tersedia.`);
}

async function fetchDeepSeekWithFallback(keys, prompt) {
  const models = process.env.DEEPSEEK_MODEL
    ? [process.env.DEEPSEEK_MODEL]
    : ["deepseek-v4-flash", "deepseek-v4-pro"];
  let lastReason = "";

  for (const key of keys) {
    for (const model of models) {
      // percobaan 1: mode non-thinking (lebih cepat); percobaan 2: tanpa parameter thinking
      for (const nonThinking of [true, false]) {
        try {
          const body = {
            model,
            max_tokens: 1200,
            messages: [{ role: "user", content: prompt }]
          };
          if (nonThinking) body.thinking = { type: "disabled" };
          const res = await fetch("https://api.deepseek.com/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${key}`
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(25000)
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            const text = data?.choices?.[0]?.message?.content?.trim();
            if (text) return text;
            lastReason = `[${model}] respons kosong`;
            break;
          }
          lastReason = `[${model}] ${data?.error?.message || `HTTP ${res.status}`}`;
          if (!nonThinking || res.status === 401 || res.status === 402) break;
        } catch (err) {
          lastReason = `[${model}] ${err.message}`;
          break;
        }
      }
    }
  }
  throw new Error(`DeepSeek API gagal (${lastReason || "Tidak ada respons"}). Pastikan API Key DeepSeek aktif dan saldo tersedia.`);
}

const AI_PROVIDERS = {
  gemini:   { label: "Gemini",   env: "GEMINI_API_KEYS",   run: fetchGeminiWithFallback },
  claude:   { label: "Claude",   env: "ANTHROPIC_API_KEYS", run: fetchClaudeWithFallback },
  deepseek: { label: "DeepSeek", env: "DEEPSEEK_API_KEYS", run: fetchDeepSeekWithFallback }
};

export const config = { maxDuration: 30 };

export default async function handler(req, res) {
  const twelveKeys = keysOf("TWELVE_DATA_KEYS");
  if (!twelveKeys.length) {
    return res.status(500).json({ error: "TWELVE_DATA_KEYS belum diisi di Environment Variables Vercel." });
  }

  const available = Object.keys(AI_PROVIDERS).filter(id => keysOf(AI_PROVIDERS[id].env).length);
  const withAI = req.query.withAI === "true";
  const requested = String(req.query.provider || "gemini").toLowerCase();

  if (withAI) {
    if (!available.length) {
      return res.status(500).json({ error: "Belum ada API Key AI (GEMINI_API_KEYS / ANTHROPIC_API_KEYS / DEEPSEEK_API_KEYS)." });
    }
    if (requested !== "all" && !AI_PROVIDERS[requested]) {
      return res.status(400).json({ error: `Provider "${requested}" tidak dikenal.` });
    }
    if (requested !== "all" && !available.includes(requested)) {
      return res.status(400).json({ error: `${AI_PROVIDERS[requested].label} belum aktif: isi ${AI_PROVIDERS[requested].env} di Environment Variables Vercel.` });
    }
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
    let aiResults = null;
    if (withAI) {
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
      const targets = requested === "all" ? available : [requested];
      const settled = await Promise.allSettled(
        targets.map(id => AI_PROVIDERS[id].run(keysOf(AI_PROVIDERS[id].env), prompt))
      );
      aiResults = settled.map((r, i) => ({
        provider: targets[i],
        label: AI_PROVIDERS[targets[i]].label,
        ...(r.status === "fulfilled" ? { text: r.value } : { error: r.reason?.message || "Gagal" })
      }));
      if (targets.length === 1 && aiResults[0].error) throw new Error(aiResults[0].error);
      aiAnalysis = aiResults.find(r => r.text)?.text || null;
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
      aiAnalysis,
      aiResults,
      availableProviders: available.map(id => ({ id, label: AI_PROVIDERS[id].label }))
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
