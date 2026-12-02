const crypto = require("crypto");

// ============================================
// QUIZZAM AI BACKEND V6 - DKEY DIAGNOSTICS
// DKey -> BangunWeb -> Gemini
// ============================================

const BUILD_ID = "QUIZZAM-V6-DKEY-DIAG-20261202-B";
console.error("[QUIZZAM BOOT]", BUILD_ID);

const DKEY_MODEL = (process.env.DKEY_MODEL || "dkey/dk/deepseek-v4.1-flash-1017").trim();
const BANGUNWEB_MODEL = (process.env.BANGUNWEB_MODEL || "bw-swift").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3-flash-preview").trim();

const LEASE_SECONDS = 300;
const DEFAULT_COOLDOWN = 60;
const MAX_OUTPUT_TOKENS = 16384;

// ============================================
// REDIS
// ============================================

async function redisCommand(commands) {
  const response = await fetch(process.env.UPSTASH_REDIS_REST_URL, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + process.env.UPSTASH_REDIS_REST_TOKEN,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(commands)
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.error) {
    throw new Error("Redis command failed: " + (data.error || response.status));
  }

  return data.result;
}

// ============================================
// API KEYS
// ============================================

function getGeminiKeys() {
  return [
    process.env.GEMINI_API_KEY_1,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
    process.env.GEMINI_API_KEY_5
  ]
    .map((key, index) => ({
      id: "key" + (index + 1),
      key: (key || "").trim()
    }))
    .filter(item => item.key);
}

// ============================================
// GEMINI LOAD BALANCER
// ============================================

async function acquireGeminiKey(keys, requestId) {
  if (!keys.length) return null;

  const now = Math.floor(Date.now() / 1000);
  const expires = now + LEASE_SECONDS;

  const script = `
    local n = #KEYS - 2
    if n <= 0 then return 0 end

    local now = tonumber(ARGV[1])
    local expires = tonumber(ARGV[2])
    local requestId = ARGV[3]

    local cursor = redis.call("INCR", KEYS[2])
    local start = (cursor - 1) % n

    local best = 0
    local minimum = math.huge

    for offset = 0, n - 1 do
      local i = ((start + offset) % n) + 1
      local id = ARGV[3 + i]

      local cooldown = tonumber(
        redis.call("HGET", KEYS[1], id) or "0"
      )

      if cooldown <= now then
        local activeKey = KEYS[2 + i]

        redis.call(
          "ZREMRANGEBYSCORE",
          activeKey,
          "-inf",
          now
        )

        local active = redis.call("ZCARD", activeKey)

        if active < minimum then
          minimum = active
          best = i
        end
      end
    end

    if best == 0 then return 0 end

    redis.call(
      "ZADD",
      KEYS[2 + best],
      expires,
      requestId
    )

    return best
  `;

  const redisKeys = [
    "quizzam:lb:cooldown",
    "quizzam:lb:cursor",
    ...keys.map(item =>
      "quizzam:lb:active:" + item.id
    )
  ];

  const result = await redisCommand([
    "EVAL",
    script,
    String(redisKeys.length),
    ...redisKeys,
    String(now),
    String(expires),
    requestId,
    ...keys.map(item => item.id)
  ]);

  const index = Number(result);

  if (!Number.isInteger(index) || index <= 0 || index > keys.length) {
    return null;
  }

  const selected = keys[index - 1];

  return {
    ...selected,
    activeRedisKey: "quizzam:lb:active:" + selected.id
  };
}

// ============================================
// RELEASE GEMINI SLOT
// ============================================

async function releaseGeminiKey(selected, requestId) {
  if (!selected) return;

  try {
    await redisCommand([
      "ZREM",
      selected.activeRedisKey,
      requestId
    ]);
  } catch (error) {
    console.error("[GEMINI] Gagal melepas slot Redis:", error.message);
  }
}

// ============================================
// GEMINI COOLDOWN
// ============================================

async function isProjectCoolingDown() {
  return Boolean(
    await redisCommand([
      "GET",
      "quizzam:gemini:project_cooldown"
    ])
  );
}

function getRetrySeconds(response, errorData) {
  const retryAfter = Number(
    response.headers.get("retry-after")
  );

  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.ceil(retryAfter), 300);
  }

  for (const item of errorData?.error?.details || []) {
    const match = String(item.retryDelay || "")
      .match(/^(\d+(?:\.\d+)?)s$/);

    if (match) {
      return Math.min(Math.ceil(Number(match[1])), 300);
    }
  }

  return DEFAULT_COOLDOWN;
}

async function setProjectCooldown(seconds) {
  await redisCommand([
    "SET",
    "quizzam:gemini:project_cooldown",
    "1",
    "EX",
    String(seconds)
  ]);
}

// ============================================
// GEMINI FORMAT -> OPENAI FORMAT
// ============================================

function convertToOpenAIMessages(payload) {
  const messages = [];

  if (payload.systemInstruction?.parts) {
    messages.push({
      role: "system",
      content: payload.systemInstruction.parts
        .map(part => part.text || "")
        .join("\n")
    });
  }

  for (const item of payload.contents || []) {
    const role = item.role === "model"
      ? "assistant"
      : "user";

    const parts = (item.parts || [])
      .map(part => {
        if (part.text) {
          return {
            type: "text",
            text: part.text
          };
        }

        const data = part.inline_data || part.inlineData;

        if (data) {
          return {
            type: "image_url",
            image_url: {
              url: `data:${data.mime_type || data.mimeType};base64,${data.data}`
            }
          };
        }

        return null;
      })
      .filter(Boolean);

    const content = parts.every(
      part => part.type === "text"
    )
      ? parts.map(part => part.text).join("\n")
      : parts;

    messages.push({ role, content });
  }

  return messages;
}

// ============================================
// EXTRACT PROVIDER RESPONSE
// ============================================

function extractProviderText(result) {
  const choice = result?.choices?.[0];
  const content = choice?.message?.content;

  if (typeof content === "string" && content.trim()) {
    return content;
  }

  if (Array.isArray(content)) {
    const text = content
      .map(item => {
        if (typeof item === "string") return item;
        return item?.text || item?.content || "";
      })
      .join("");

    if (text.trim()) return text;
  }

  if (content && typeof content === "object") {
    const text = content.text || content.content;

    if (typeof text === "string" && text.trim()) {
      return text;
    }
  }

  for (const item of [
    choice?.text,
    result?.output_text,
    result?.response
  ]) {
    if (typeof item === "string" && item.trim()) {
      return item;
    }
  }

  return "";
}

// ============================================
// OPENAI FORMAT -> GEMINI FORMAT
// ============================================

function convertToGeminiResponse(result) {
  const text = extractProviderText(result);

  if (!text) {
    throw new Error(
      "Provider tidak mengembalikan konten teks yang valid"
    );
  }

  return {
    candidates: [{
      content: {
        role: "model",
        parts: [{ text }]
      },
      finishReason: "STOP"
    }],
    usageMetadata: {
      promptTokenCount: result.usage?.prompt_tokens || 0,
      candidatesTokenCount: result.usage?.completion_tokens || 0,
      totalTokenCount: result.usage?.total_tokens || 0
    }
  };
}

// ============================================
// OPENAI-COMPATIBLE REQUEST + CLOUDFLARE DIAG
// ============================================

async function sendOpenAICompatibleRequest({
  url,
  apiKey,
  model,
  payload,
  providerName
}) {
  const cleanApiKey = (apiKey || "").trim();

  if (!cleanApiKey) {
    throw new Error(providerName + " API key belum dipasang");
  }

  const generation = payload.generationConfig || {};
  const requestedTokens = Number(generation.maxOutputTokens);

  const initialLimit =
    Number.isFinite(requestedTokens) && requestedTokens > 0
      ? Math.min(Math.floor(requestedTokens), MAX_OUTPUT_TOKENS)
      : 4096;

  const requestPayload = {
    model,
    messages: convertToOpenAIMessages(payload),
    max_tokens: initialLimit,
    temperature: generation.temperature ?? 0.7,
    top_p: generation.topP ?? 1
  };

  if (generation.responseMimeType === "application/json") {
    requestPayload.response_format = {
      type: "json_object"
    };
  }

  async function sendRequest() {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + cleanApiKey,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(requestPayload)
    });

    const raw = await response.text();

    // DIAGNOSTIK DKEY
    if (providerName === "DKey") {
      const diagnostic = {
        status: response.status,
        cfMitigated: response.headers.get("cf-mitigated") || null,
        cfRay: response.headers.get("cf-ray") || null,
        server: response.headers.get("server") || null,
        contentType: response.headers.get("content-type") || "",
        isHTML: /^\s*(<!doctype html|<html)/i.test(raw)
      };

      console.error("[DKEY DIAGNOSTIC]", diagnostic);
    }

    if (!response.ok) {
      let detail = "";

      try {
        const errorData = JSON.parse(raw);

        detail =
          errorData?.error?.message ||
          errorData?.message ||
          errorData?.error?.code ||
          "";
      } catch {
        detail = raw.slice(0, 500);
      }

      detail = String(detail).slice(0, 500);

      if (
        providerName === "DKey" &&
        response.status === 403 &&
        response.headers.get("cf-mitigated") === "challenge"
      ) {
        detail =
          "Cloudflare challenge terdeteksi. Periksa konfigurasi keamanan atau allowlist di sisi pengelola DKey.";
      } else if (
        providerName === "DKey" &&
        response.status === 403 &&
        /^\s*(<!doctype html|<html)/i.test(raw)
      ) {
        detail =
          "HTTP 403 dengan respons HTML. Kemungkinan request ditolak Cloudflare/WAF atau halaman proteksi DKey. Periksa cf-ray dan log keamanan DKey.";
      }

      console.error(
        providerName + " HTTP error:",
        response.status,
        detail || "(server tidak memberikan detail error)"
      );

      throw new Error(
        providerName +
        " request gagal: HTTP " +
        response.status +
        " - " +
        (detail || "Tidak ada detail dari server")
      );
    }

    let result;

    try {
      result = JSON.parse(raw);
    } catch {
      throw new Error(
        "Respons " + providerName + " bukan JSON valid"
      );
    }

    return result;
  }

  let result = await sendRequest();

  let finishReason = result?.choices?.[0]?.finish_reason;

  if (
    finishReason === "length" ||
    finishReason === "max_tokens"
  ) {
    const previousLimit = requestPayload.max_tokens;
    const retryLimit = Math.min(
      previousLimit * 2,
      MAX_OUTPUT_TOKENS
    );

    if (retryLimit > previousLimit) {
      console.warn(
        providerName + " output terpotong. Retry max_tokens:",
        retryLimit
      );

      requestPayload.max_tokens = retryLimit;
      result = await sendRequest();

      finishReason = result?.choices?.[0]?.finish_reason;
    }
  }

  if (
    finishReason === "length" ||
    finishReason === "max_tokens"
  ) {
    throw new Error(
      providerName + " output terpotong karena batas token"
    );
  }

  return convertToGeminiResponse(result);
}

// ============================================
// DKEY PRIMARY
// ============================================

async function useDKey(payload, apiKey) {
  const baseUrl = (
    process.env.DKEY_BASE_URL ||
    "https://dkey.my.id/v1"
  ).trim().replace(/\/+$/, "");

  return sendOpenAICompatibleRequest({
    url: baseUrl + "/chat/completions",
    apiKey,
    model: DKEY_MODEL,
    payload,
    providerName: "DKey"
  });
}

// ============================================
// BANGUNWEB BACKUP
// ============================================

async function useBangunWeb(payload, apiKey) {
  return sendOpenAICompatibleRequest({
    url: "https://router-cf.bangunweb.com/v1/chat/completions",
    apiKey,
    model: BANGUNWEB_MODEL,
    payload,
    providerName: "BangunWeb"
  });
}

// ============================================
// GEMINI THIRD FALLBACK
// ============================================

async function useGemini(payload, geminiKeys) {
  if (!geminiKeys.length) {
    throw new Error("Tidak ada Gemini API key aktif");
  }

  if (await isProjectCoolingDown()) {
    throw new Error("Gemini project masih cooldown");
  }

  const requestId = crypto.randomUUID();
  const pendingKeys = [...geminiKeys];

  while (pendingKeys.length > 0) {
    const selected = await acquireGeminiKey(
      pendingKeys,
      requestId
    );

    if (!selected) {
      throw new Error(
        "Semua Gemini key sedang cooldown atau digunakan"
      );
    }

    const index = pendingKeys.findIndex(
      item => item.id === selected.id
    );

    if (index !== -1) {
      pendingKeys.splice(index, 1);
    }

    try {
      console.log("Mencoba Gemini:", selected.id);

      const geminiUrl =
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(selected.key)}`;

      const response = await fetch(geminiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });

      const responseText = await response.text();

      if (response.ok) {
        console.log("Gemini berhasil:", selected.id);

        try {
          return JSON.parse(responseText);
        } catch {
          throw new Error("Respons Gemini bukan JSON valid");
        }
      }

      let errorData = {};

      try {
        errorData = JSON.parse(responseText);
      } catch {}

      console.error(
        "Gemini gagal:",
        selected.id,
        response.status,
        String(
          errorData?.error?.message || responseText || ""
        ).slice(0, 300)
      );

      if (response.status === 429) {
        const cooldown = getRetrySeconds(
          response,
          errorData
        );

        await setProjectCooldown(cooldown);

        throw new Error(
          "Gemini rate limit. Cooldown " + cooldown + " detik"
        );
      }

      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 408 ||
        response.status >= 500
      ) {
        continue;
      }

      throw new Error(
        "Gemini gagal: HTTP " + response.status
      );

    } finally {
      await releaseGeminiKey(selected, requestId);
    }
  }

  throw new Error("Semua Gemini API key gagal");
}

// ============================================
// MAIN HANDLER
// ============================================

module.exports = async function handler(req, res) {
  if (typeof res.setHeader === "function") {
    res.setHeader("X-QuizZam-Build", BUILD_ID);
    res.setHeader("Cache-Control", "no-store");
  }

  console.error("[QUIZZAM ENTRY]", BUILD_ID, {
    method: req.method,
    url: req.url
  });

  // DIAGNOSTIC GET
  if (req.method === "GET") {
    const geminiKeys = getGeminiKeys();

    return res.status(200).json({
      app: "QuizZam AI",
      status: "online",
      build: BUILD_ID,
      route: "/api/generate",
      method: "GET",
      providers: {
        dkey: Boolean((process.env.DKEY_API_KEY || "").trim()),
        bangunweb: Boolean((process.env.BANGUNWEB_API_KEY || "").trim()),
        gemini: geminiKeys.length
      },
      models: {
        dkey: DKEY_MODEL,
        bangunweb: BANGUNWEB_MODEL,
        gemini: GEMINI_MODEL
      },
      redis: {
        url: Boolean(process.env.UPSTASH_REDIS_REST_URL),
        token: Boolean(process.env.UPSTASH_REDIS_REST_TOKEN)
      },
      providerOrder: ["DKey", "BangunWeb", "Gemini"]
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  const dkeyKey = (process.env.DKEY_API_KEY || "").trim();
  const bangunwebKey = (process.env.BANGUNWEB_API_KEY || "").trim();
  const geminiKeys = getGeminiKeys();

  console.error("[PROVIDER CHECK]", BUILD_ID, {
    dkey: Boolean(dkeyKey),
    bangunweb: Boolean(bangunwebKey),
    gemini: geminiKeys.length
  });

  if (!redisUrl || !redisToken) {
    return res.status(500).json({
      error: "Konfigurasi Redis belum lengkap",
      build: BUILD_ID
    });
  }

  if (!dkeyKey && !bangunwebKey && !geminiKeys.length) {
    return res.status(500).json({
      error: "Tidak ada provider AI yang dikonfigurasi",
      build: BUILD_ID
    });
  }

  const payload = req.body;

  if (!payload || !Array.isArray(payload.contents)) {
    return res.status(400).json({
      error: "Request tidak valid",
      build: BUILD_ID
    });
  }

  try {
    // RATE LIMIT
    const realIp = req.headers["x-real-ip"];
    const forwarded = req.headers["x-forwarded-for"];

    const ip = realIp ||
      (forwarded ? forwarded.split(",")[0].trim() : "");

    if (!ip) {
      return res.status(503).json({
        error: "Tidak dapat mengenali IP pengunjung"
      });
    }

    const ipHash = crypto
      .createHash("sha256")
      .update(ip)
      .digest("hex");

    const redisKey = "quizzam:limit:" + ipHash;

    const rateScript = `
      local count = redis.call("INCR", KEYS[1])

      if count == 1 then
        redis.call("EXPIRE", KEYS[1], ARGV[1])
      end

      if count <= 10 then
        redis.call("INCR", "quizzam:stats:total")

        local dailyKey =
          "quizzam:stats:daily:" .. ARGV[2]

        local daily = redis.call("INCR", dailyKey)

        if daily == 1 then
          redis.call("EXPIRE", dailyKey, 172800)
        end
      end

      return count
    `;

    const count = Number(
      await redisCommand([
        "EVAL",
        rateScript,
        "1",
        redisKey,
        "3600",
        new Date().toISOString().slice(0, 10)
      ])
    );

    if (!Number.isFinite(count)) {
      throw new Error("Hasil Redis tidak valid");
    }

    if (count > 10) {
      return res.status(429).json({
        error: "Batas penggunaan AI tercapai. Coba lagi satu jam kemudian."
      });
    }

    // PROVIDER 1: DKEY
    console.error("[QUIZZAM] Masuk ke blok provider");

    if (dkeyKey) {
      try {
        console.error("[QUIZZAM] Mencoba DKey primary.");

        const result = await useDKey(payload, dkeyKey);

        console.error("[QUIZZAM] DKey berhasil.");

        return res.status(200).json(result);

      } catch (error) {
        console.error(
          "[QUIZZAM] DKey gagal:",
          error.message
        );
      }
    } else {
      console.warn("[QUIZZAM] DKey API key belum dipasang. Dilewati.");
    }

    // PROVIDER 2: BANGUNWEB
    if (bangunwebKey) {
      try {
        console.error("[QUIZZAM] Mencoba BangunWeb fallback.");

        const result = await useBangunWeb(payload, bangunwebKey);

        console.error("[QUIZZAM] BangunWeb fallback berhasil.");

        return res.status(200).json(result);

      } catch (error) {
        console.error(
          "[QUIZZAM] BangunWeb gagal:",
          error.message
        );
      }
    } else {
      console.warn("[QUIZZAM] BangunWeb API key belum dipasang. Dilewati.");
    }

    // PROVIDER 3: GEMINI
    if (geminiKeys.length) {
      try {
        console.error("[QUIZZAM] Mencoba Gemini fallback terakhir.");

        const result = await useGemini(payload, geminiKeys);

        console.error("[QUIZZAM] Gemini fallback berhasil.");

        return res.status(200).json(result);

      } catch (error) {
        console.error(
          "[QUIZZAM] Gemini fallback gagal:",
          error.message
        );
      }
    }

    // ALL PROVIDERS FAILED
    console.error("[QUIZZAM] Semua provider AI gagal.");

    return res.status(502).json({
      error: "Semua provider AI gagal memproses permintaan. Silakan coba lagi.",
      build: BUILD_ID
    });

  } catch (error) {
    console.error(
      "[QUIZZAM] QuizZam AI server error:",
      error.message
    );

    return res.status(500).json({
      error: "Terjadi kesalahan pada server AI",
      build: BUILD_ID
    });
  }
};
