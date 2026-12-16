async function fetchGeminiWithFallback(keys, prompt) {
  const models = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-2.5-flash-lite"];
  let lastReason = "";

  for (const rawKey of keys) {
    const key = rawKey.trim();
    const isAQKey = key.startsWith("AQ.");

    // Coba generativelanguage dulu (aktif di free-tier/AI Studio), baru aiplatform jika AQ.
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
            const parts = data?.candidates?.[0]?.content?.parts || [];
            const text = parts
              .filter(p => !p.thought && typeof p.text === "string")
              .map(p => p.text)
              .join("")
              .trim();
            if (text) return text;
            lastReason = `[${model}] respons kosong`;
          } else {
            const msg = data?.error?.message || `HTTP ${res.status}`;
            lastReason = `[${model}] ${msg}`;
            // Jika endpoint ini tidak aktif/key ditolak, langsung pindah ke endpoint berikutnya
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
