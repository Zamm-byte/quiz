
const crypto = require("crypto");

// ============================================
// QUIZZAM AI BACKEND V2
// Gemini Smart Load Balancer + BangunWeb
// ============================================

const GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-3-flash-preview";

const BANGUNWEB_MODEL =
  process.env.BANGUNWEB_MODEL || "bw-swift";

const LEASE_SECONDS = 300;
const DEFAULT_COOLDOWN = 60;

// ============================================
// REDIS
// ============================================

async function redisCommand(commands) {
  const response = await fetch(
    process.env.UPSTASH_REDIS_REST_URL,
    {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + process.env.UPSTASH_REDIS_REST_TOKEN,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(commands)
    }
  );

  const data = await response.json();

  if (!response.ok || data.error) {
    throw new Error("Redis command failed");
  }

  return data.result;
}

// ============================================
// GEMINI KEYS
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
      key
    }))
    .filter(item => item.key);
}

// ============================================
// ATOMIC KEY LOAD BALANCER
// ============================================

async function acquireGeminiKey(keys, requestId) {
  if (!keys.length) return null;

  const now = Math.floor(Date.now() / 1000);
  const expires = now + LEASE_SECONDS;

  const script = `
    local n = #KEYS - 2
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

    if best == 0 then
      return 0
    end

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

  if (!Number.isInteger(index) || index <= 0) {
    return null;
  }

  const selected = keys[index - 1];

  return {
    ...selected,
    activeRedisKey:
      "quizzam:lb:active:" + selected.id
  };
}

// ============================================
// RELEASE SLOT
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
    console.error("Gagal melepas slot Redis");
  }
}

// ============================================
// PROJECT COOLDOWN
// ============================================

async function isProjectCoolingDown() {
  const result = await redisCommand([
    "GET",
    "quizzam:gemini:project_cooldown"
  ]);

  return Boolean(result);
}

function getRetrySeconds(response, errorData) {
  const retryAfter = Number(
    response.headers.get("retry-after")
  );

  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.ceil(retryAfter), 300);
  }

  const details = errorData?.error?.details || [];

  for (const item of details) {
    const match = String(item.retryDelay || "")
      .match(/^(\d+(?:\.\d+)?)s$/);

    if (match) {
      return Math.min(
        Math.ceil(Number(match[1])),
        300
      );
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
// GEMINI -> OPENAI MESSAGE FORMAT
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
    const role =
      item.role === "model" ? "assistant" : "user";

    const parts = (item.parts || [])
      .map(part => {
        if (part.text) {
          return {
            type: "text",
            text: part.text
          };
        }

        if (part.inline_data || part.inlineData) {
          const data =
            part.inline_data || part.inlineData;

          return {
            type: "image_url",
            image_url: {
              url:
                `data:${data.mime_type || data.mimeType};base64,${data.data}`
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
// EXTRACT BANGUNWEB TEXT
// ============================================

function extractBackupText(result) {
  const choice = result?.choices?.[0];
  const message = choice?.message;

  const content = message?.content;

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

  if (typeof content === "object" && content !== null) {
    const text = content.text || content.content;

    if (typeof text === "string" && text.trim()) {
      return text;
    }
  }

  const alternatives = [
    choice?.text,
    result?.output_text,
    result?.response
  ];

  for (const item of alternatives) {
    if (typeof item === "string" && item.trim()) {
      return item;
    }
  }

  console.error(
    "BangunWeb response shape:",
    JSON.stringify({
      topLevelKeys: Object.keys(result || {}),
      choicesCount: result?.choices?.length || 0,
      messageKeys: Object.keys(message || {}),
      contentType: typeof content,
      finishReason: choice?.finish_reason || null,
      usageAvailable: Boolean(result?.usage)
    })
  );

  return "";
}

// ============================================
// OPENAI -> GEMINI RESPONSE
// ============================================

function convertToGeminiResponse(result) {
  const text = extractBackupText(result);

  if (!text) {
    throw new Error(
      "BangunWeb tidak mengembalikan konten teks yang valid"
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
      promptTokenCount:
        result.usage?.prompt_tokens || 0,
      candidatesTokenCount:
        result.usage?.completion_tokens || 0,
      totalTokenCount:
        result.usage?.total_tokens || 0
    }
  };
}

// ============================================
// BANGUNWEB FALLBACK - FIXED
// ============================================

async function useBangunWeb(payload) {
  const messages = convertToOpenAIMessages(payload);
  const generation = payload.generationConfig || {};

  const requestedTokens =
    Number(generation.maxOutputTokens) || 4096;

  const backupPayload = {
    model: BANGUNWEB_MODEL,
    messages,
    max_tokens: Math.max(requestedTokens, 8192),
    temperature: generation.temperature ?? 0.7,
    top_p: generation.topP ?? 1
  };

  if (generation.responseMimeType === "application/json") {
    backupPayload.response_format = {
      type: "json_object"
    };
  }

  async function sendBackupRequest() {
    const response = await fetch(
      "https://router-cf.bangunweb.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " + process.env.BANGUNWEB_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(backupPayload)
      }
    );

    const raw = await response.text();

    if (!response.ok) {
      console.error(
        "BangunWeb HTTP error:",
        response.status
      );

      throw new Error(
        "BangunWeb request gagal: HTTP " + response.status
      );
    }

    let result;

    try {
      result = JSON.parse(raw);
    } catch {
      throw new Error(
        "Respons BangunWeb bukan JSON yang valid"
      );
    }

    return result;
  }

  let result = await sendBackupRequest();

  // Coba ulang jika output terpotong karena batas token.
  if (result?.choices?.[0]?.finish_reason === "length") {
    const previousLimit = backupPayload.max_tokens;
    const retryLimit = Math.min(previousLimit * 2, 16384);

    if (retryLimit > previousLimit) {
      console.warn(
        "BangunWeb output terpotong. Mencoba ulang dengan max_tokens:",
        retryLimit
      );

      backupPayload.max_tokens = retryLimit;
      result = await sendBackupRequest();
    }
  }

  if (result?.choices?.[0]?.finish_reason === "length") {
    console.error(
      "BangunWeb masih mencapai batas token output:",
      result?.usage?.completion_tokens || 0
    );

    throw new Error(
      "Respons BangunWeb terpotong karena batas token. Coba kurangi jumlah soal atau panjang materi."
    );
  }

  return convertToGeminiResponse(result);
}

// ============================================
// MAIN HANDLER
// ============================================

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const redisUrl =
    process.env.UPSTASH_REDIS_REST_URL;

  const redisToken =
    process.env.UPSTASH_REDIS_REST_TOKEN;

  const backupKey =
    process.env.BANGUNWEB_API_KEY;

  const geminiKeys = getGeminiKeys();

  if (!redisUrl || !redisToken || !backupKey) {
    return res.status(500).json({
      error: "Konfigurasi server belum lengkap"
    });
  }

  if (!geminiKeys.length) {
    return res.status(500).json({
      error: "Tidak ada Gemini API key aktif"
    });
  }

  const payload = req.body;

  if (!payload || !Array.isArray(payload.contents)) {
    return res.status(400).json({
      error: "Request tidak valid"
    });
  }

  try {
    // ========================================
    // RATE LIMIT
    // ========================================

    const realIp = req.headers["x-real-ip"];
    const forwarded = req.headers["x-forwarded-for"];

    const ip =
      realIp ||
      (forwarded
        ? forwarded.split(",")[0].trim()
        : "");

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
        error:
          "Batas penggunaan AI tercapai. Coba lagi satu jam kemudian."
      });
    }

    // ========================================
    // GEMINI
    // ========================================

    const requestId = crypto.randomUUID();

    let geminiStatus = null;
    let useFallback = false;

    if (await isProjectCoolingDown()) {
      console.log(
        "Gemini project masih cooldown. Menggunakan BangunWeb."
      );

      useFallback = true;
    }

    const pendingKeys = [...geminiKeys];

    while (!useFallback && pendingKeys.length > 0) {
      const selected = await acquireGeminiKey(
        pendingKeys,
        requestId
      );

      if (!selected) {
        console.log(
          "Semua Gemini key sedang cooldown."
        );

        useFallback = true;
        break;
      }

      const index = pendingKeys.findIndex(
        item => item.id === selected.id
      );

      if (index !== -1) {
        pendingKeys.splice(index, 1);
      }

      try {
        console.log(
          "Mencoba Gemini:",
          selected.id
        );

        const geminiUrl =
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(selected.key)}`;

        const response = await fetch(geminiUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify(payload)
        });

        geminiStatus = response.status;

        const responseText = await response.text();

        if (response.ok) {
          console.log(
            "Gemini berhasil:",
            selected.id
          );

          return res.status(200).send(responseText);
        }

        console.error(
          "Gemini gagal:",
          selected.id,
          response.status
        );

        let errorData = {};

        try {
          errorData = JSON.parse(responseText);
        } catch {}

        if (response.status === 429) {
          const cooldown = getRetrySeconds(
            response,
            errorData
          );

          await setProjectCooldown(cooldown);

          console.log(
            "Gemini project cooldown:",
            cooldown,
            "seconds"
          );

          useFallback = true;
          break;
        }

        if (
          response.status === 401 ||
          response.status === 403
        ) {
          continue;
        }

        if (
          response.status === 408 ||
          response.status >= 500
        ) {
          continue;
        }

        return res.status(response.status).send(
          responseText
        );

      } catch (error) {
        console.error(
          "Gemini connection error:",
          error.message
        );

      } finally {
        await releaseGeminiKey(
          selected,
          requestId
        );
      }
    }

    // ========================================
    // BANGUNWEB FALLBACK
    // ========================================

    console.log(
      "Menggunakan BangunWeb fallback."
    );

    try {
      const result = await useBangunWeb(payload);

      console.log(
        "BangunWeb fallback berhasil."
      );

      return res.status(200).json(result);

    } catch (error) {
      console.error(
        "BangunWeb fallback error:",
        error.message
      );

      return res.status(502).json({
        error:
          "Gemini dan BangunWeb gagal memproses permintaan",
        primaryStatus: geminiStatus
      });
    }

  } catch (error) {
    console.error(
      "QuizZam AI server error:",
      error.message
    );

    return res.status(500).json({
      error: "Terjadi kesalahan pada server AI"
    });
  }
};
