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
    "gemini-2.0-flash",
    "gemini-2.0-flash-lite",
    "gemini-2.5-pro"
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

        // Percobaan 1 dengan thinkingBudget: 0 (cepat & token tidak habis untuk thinking),
        // Percobaan 2 tanpa thinkingConfig jika model lama menolak field tersebut.
        for (const disableThinking of [true, false]) {
          const generationConfig = {
            maxOutputTokens: 2048,
            temperature: 0.4
          };
          if (disableThinking) {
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
              signal: AbortSignal.timeout(25000)
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
              const parts = data?.candidates?.[0]?.content?.parts || [];
              const text = parts
                .filter(p => !p.thought && typeof p.text === "string")
                .map(p => p.text)
                .join("")
                .trim();
              if (text) return text;
              lastReason = `[${model}] respons kosong`;
              break;
            } else {
              const msg = data?.error?.message || `HTTP ${res.status}`;
              lastReason = `[${model}] ${msg}`;
              if (!disableThinking || !/thinking/i.test(msg)) break;
            }
          } catch (err) {
            lastReason = `[${model}] ${err.message}`;
            break;
          }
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
            max_tokens: 1500,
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
      for (const nonThinking of [true, false]) {
        try {
          const body = {
            model,
            max_tokens: 1500,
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
  gemini:   { label: "Gemini",   env: "GEMINI_API_KEYS",    run: fetchGeminiWithFallback },
  claude:   { label: "Claude",   env: "ANTHROPIC_API_KEYS", run: fetchClaudeWithFallback },
  deepseek: { label: "DeepSeek", env: "DEEPSEEK_API_KEYS",  run: fetchDeepSeekWithFallback }
};

export const config = {
