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
  if (prices.length <= period) return 50;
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

async function fetchTwelveDataWithFallback(keys, outputsize = 1500) {
  let lastErr = "Kuota API Twelve Data habis atau key belum valid.";
  for (const key of keys) {
    try {
      const res = await fetch(
        `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=1h&outputsize=${outputsize}&apikey=${key.trim()}`,
        { signal: AbortSignal.timeout(6000) }
      );
      const data = await res.json();
      if (data && Array.isArray(data.values) && data.values.length > 0) {
        return data.values;
      }
      if (data && data.message) lastErr = data.message;
    } catch (e) {
      lastErr = e.message;
    }
  }
  throw new Error(lastErr);
}

async function fetchGeminiWithFallback(keys, prompt) {
  const models = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-2.5-flash-lite"];
  let lastReason = "";

  for (const rawKey of keys) {
    const key = rawKey.trim();
    const isAQKey = key.startsWith("AQ.");

    const endpoints = isAQKey
      ? [
          { baseUrl: "https://generativelanguage.googleapis.com/v1beta", useQueryKey: false },
          { baseUrl: "https://aiplatform.googleapis.com/v1/publishers/google", useQueryKey: true }
        ]
      : [
          { baseUrl: "https://generativelanguage.googleapis.com/v1beta", useQueryKey: false }
        ];

    for (const ep of endpoints) {
      for (const model of models) {
        const url = ep.useQueryKey
          ? `${ep.baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(key)}`
          : `${ep.baseUrl}/models/${model}:generateContent`;
        const headers = ep.useQueryKey
          ? { "Content-Type": "application/json" }
          : { "Content-Type": "application/json", "x-goog-api-key": key };

        const generationConfig = {
          maxOutputTokens: 2048,
          temperature: 0.4
        };
        if (model.startsWith("gemini-2.5")) {
          generationConfig.thinkingConfig = { thinkingBudget: 0 };
        }

        try {
          const res = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: prompt }] }],
              generationConfig
            }),
            signal: AbortSignal.timeout(8000)
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
            const text = parts
              .filter(p => !p.thought && typeof p.text === "string")
              .map(p => p.text)
              .join("")
              .trim();
            if (text) return text;
            lastReason = `[${model}] respons kosong`;
          } else {
            const msg = (data && data.error && data.error.message) || `HTTP ${res.status}`;
            lastReason = `[${model}] ${msg}`;
            if (/has not been used in project|is disabled|API_KEY_INVALID/i.test(msg)) break;
          }
        } catch (err) {
          lastReason = `[${model}] ${err.message}`;
        }
      }
    }
  }

  throw new Error(`Gemini API gagal (${lastReason || "Tidak ada respons"}).`);
}

function keysOf(name) {
  return (process.env[name] || "").split(",").map(k => k.trim()).filter(Boolean);
}

async function fetchClaudeWithFallback(keys, prompt) {
  const models = process.env.CLAUDE_MODEL
    ? [process.env.CLAUDE_MODEL]
    : ["claude-haiku-4-5-20251001", "claude-3-5-haiku-latest"];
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
            max_tokens: 1500,
            messages: [{ role: "user", content: prompt }]
          }),
          signal: AbortSignal.timeout(8000)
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
          lastReason = `[${model}] ${(data && data.error && data.error.message) || `HTTP ${res.status}`}`;
        }
      } catch (err) {
        lastReason = `[${model}] ${err.message}`;
      }
    }
  }
  throw new Error(`Claude API gagal (${lastReason || "Tidak ada respons"}).`);
}

async function fetchDeepSeekWithFallback(keys, prompt) {
  const models = process.env.DEEPSEEK_MODEL
    ? [process.env.DEEPSEEK_MODEL]
    : ["deepseek-chat"];
  let lastReason = "";

  for (const key of keys) {
    for (const model of models) {
      try {
        const res = await fetch("https://api.deepseek.com/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key}`
          },
          body: JSON.stringify({
            model,
            max_tokens: 1500,
            messages: [{ role: "user", content: prompt }]
          }),
          signal: AbortSignal.timeout(8000)
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
            ? data.choices[0].message.content.trim()
            : "";
          if (text) return text;
          lastReason = `[${model}] respons kosong`;
        } else {
          lastReason = `[${model}] ${(data && data.error && data.error.message) || `HTTP ${res.status}`}`;
        }
      } catch (err) {
        lastReason = `[${model}] ${err.message}`;
      }
    }
  }
  throw new Error(`DeepSeek API gagal (${lastReason || "Tidak ada respons"}).`);
}

const AI_PROVIDERS = {
  gemini:   { label: "Gemini",   env: "GEMINI_API_KEYS",    run: fetchGeminiWithFallback },
  claude:   { label: "Claude",   env: "ANTHROPIC_API_KEYS", run: fetchClaudeWithFallback },
  deepseek: { label: "DeepSeek", env: "DEEPSEEK_API_KEYS",  run: fetchDeepSeekWithFallback }
};

module.exports = async function handler(req, res) {
  try {
    const twelveKeys = keysOf("TWELVE_DATA_KEYS");
    if (!twelveKeys.length) {
      return res.status(500).json({ error: "TWELVE_DATA_KEYS belum diisi di Environment Variables Vercel." });
    }

    const query = req.query || {};
    const available = Object.keys(AI_PROVIDERS).filter(id => keysOf(AI_PROVIDERS[id].env).length);
    const withAI = query.withAI === "true";
    const lite = query.lite === "1";
    const requested = String(query.provider || "gemini").toLowerCase();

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

    const rawCandles = await fetchTwelveDataWithFallback(twelveKeys, lite ? 500 : 1500);
    const ordered = rawCandles.slice().reverse();
    const closes = ordered.map(c => parseFloat(c.close));

    const ema50Series = calculateEMASeries(closes, 50);
    const ema200Series = calculateEMASeries(closes, 200);

    const price  = closes[closes.length - 1];
    const ema50  = ema50Series[ema50Series.length - 1] !== null ? ema50Series[ema50Series.length - 1] : price;
    const ema200 = ema200Series[ema200Series.length - 1] !== null ? ema200Series[ema200Series.length - 1] : price;
    const rsi14  = calculateRSI(closes, 14);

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

    if (!lite) {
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
    }

    let aiAnalysis = null;
    let aiResults = null;
    if (withAI) {
      const prompt = [
        `Analis teknikal XAUUSD (Smart Money & Price Action), timeframe H1:`,
        `- Bias Sistem: ${bias}`,
        `- Harga Close H1: $${price.toFixed(2)} | EMA 50: $${ema50.toFixed(2)} | EMA 200: $${ema200.toFixed(2)} | RSI(14): ${rsi14.toFixed(2)}`,
        `- Range 30 Hari: Low $${low30d.toFixed(2)} – High $${high30d.toFixed(2)}`,
        `- Range Data (${ordered.length} bar H1): Low $${low90d.toFixed(2)} – High $${high90d.toFixed(2)}`,
        ``,
        `Aturan output: Langsung tulis 4 poin analisa singkat dalam bahasa Indonesia (maksimal 180 kata) tanpa kalimat pembuka/penutup:`,
        `1. Struktur Market Macro & H1 (posisi harga terhadap range & EMA 200)`,
        `2. Momentum & Kondisi RSI`,
        `3. Skenario Utama (Continuation / Pullback ke area liquidity atau EMA)`,
        `4. Batas Invalidasi & Area Likuiditas Kunci`
      ].join("\n");

      const targets = requested === "all" ? available : [requested];
      const settled = await Promise.allSettled(
        targets.map(id => AI_PROVIDERS[id].run(keysOf(AI_PROVIDERS[id].env), prompt))
      );
      aiResults = settled.map((r, i) => ({
        provider: targets[i],
        label: AI_PROVIDERS[targets[i]].label,
        ...(r.status === "fulfilled" ? { text: r.value } : { error: (r.reason && r.reason.message) || "Gagal" })
      }));
      if (targets.length === 1 && aiResults[0].error) throw new Error(aiResults[0].error);
      const okItem = aiResults.find(r => r.text);
      aiAnalysis = okItem ? okItem.text : null;
    }

    if (withAI) {
      res.setHeader("Cache-Control", "no-store");
    } else {
      res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=60");
    }

    return res.status(200).json({
      price,
      ema50,
      ema200,
      rsi14,
      bias,
      status,
      totalBars: ordered.length,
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
    return res.status(500).json({ error: (error && error.message) || "Terjadi kesalahan pada server." });
  }
};
