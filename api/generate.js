
const crypto = require("crypto");

// ============================================
// QUIZZAM AI - GEMINI SMART KEY LOAD BALANCER
// ============================================

const GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-3-flash-preview";

const BANGUNWEB_MODEL =
  process.env.BANGUNWEB_MODEL || "bw-swift";

const COOLDOWN_SECONDS = 60;
const LEASE_SECONDS = 180;

// ============================================
// REDIS HELPER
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
// GEMINI KEY POOL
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
// ATOMIC LOAD BALANCER
// Memilih key dengan request aktif terendah.
// Redis Lua menjamin pemilihan secara atomik.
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

    local best = 0
    local minimum = math.huge

    local cursor = redis.call("INCR", KEYS[2])

    for offset = 0, n - 1 do
      local i = ((cursor + offset - 1) % n) + 1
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
    ...keys.map(item => "quizzam:lb:active:" + item.id)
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

  return {
    ...keys[index - 1],
    activeRedisKey:
      "quizzam:lb:active:" + keys[index - 1].id
  };
}

// ============================================
// RELEASE REQUEST SLOT
// ============================================

async function releaseGeminiKey(selected, requestId) {
  if (!selected) return;

  const script = `
    redis.call("ZREM", KEYS[1], ARGV[1])
    return 1
  `;

  await redisCommand([
    "EVAL",
    script,
    "1",
    selected.activeRedisKey,
    requestId
  ]);
}

// ============================================
// COOLDOWN KEY
// ============================================

async function cooldownGeminiKey(id) {
  const until =
    Math.floor(Date.now() / 1000) + COOLDOWN_SECONDS;

  await redisCommand([
    "HSET",
    "quizzam:lb:cooldown",
    id,
    String(until)
  ]);
}

// ============================================
// CONVERT GEMINI -> OPENAI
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
// CONVERT OPENAI -> GEMINI
// ============================================

function convertToGeminiResponse(result) {
  const choice = result?.choices?.[0];
  const content = choice?.message?.content;

  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter(item => item.type === "text" || item.text)
            .map(item => item.text || "")
            .join("")
        : "";

  if (!text.trim()) {
    throw new Error(
      "BangunWeb tidak mengembalikan konten teks yang valid"
    );
  }

  return {
    candidates: [
      {
        content: {
          role: "model",
          parts: [{ text }]
        },
        finishReason: "STOP"
      }
    ],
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
    // RATE LIMIT REDIS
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
    // GEMINI SMART LOAD BALANCER
    // ========================================

    const requestId = crypto.randomUUID();

    const pendingKeys = [...geminiKeys];

    let geminiStatus = null;

    while (pendingKeys.length > 0) {
      const selected = await acquireGeminiKey(
        pendingKeys,
        requestId
      );

      // Semua key sedang cooldown
      if (!selected) {
        console.log("Semua Gemini key sedang tidak tersedia");
        break;
      }

      const selectedIndex = pendingKeys.findIndex(
        item => item.id === selected.id
      );

      if (selectedIndex !== -1) {
        pendingKeys.splice(selectedIndex, 1);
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

        if (response.status === 429) {
          await cooldownGeminiKey(selected.id);
        }

        const retryable =
          response.status === 408 ||
          response.status === 429 ||
          response.status === 401 ||
          response.status === 403 ||
          response.status >= 500;

        if (!retryable) {
          return res.status(response.status).send(
            responseText
          );
        }

      } catch (error) {
        console.error(
          "Gemini connection error:",
          error.message
        );

      } finally {
        // Slot selalu dilepaskan setelah request selesai.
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
      "Semua Gemini key gagal. Menggunakan BangunWeb."
    );

    const messages =
      convertToOpenAIMessages(payload);

    const generation =
      payload.generationConfig || {};

    const backupPayload = {
      model: BANGUNWEB_MODEL,
      messages,
      max_tokens:
        generation.maxOutputTokens || 4096,
      temperature:
        generation.temperature ?? 0.7,
      top_p:
        generation.topP ?? 1
    };

    if (
      generation.responseMimeType === "application/json"
    ) {
      backupPayload.response_format = {
        type: "json_object"
      };
    }

    const backupResponse = await fetch(
      "https://router.bangunweb.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + backupKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(backupPayload)
      }
    );

    const backupText = await backupResponse.text();

    if (!backupResponse.ok) {
      console.error(
        "BangunWeb error:",
        backupResponse.status
      );

      return res.status(502).json({
        error: "Gemini dan BangunWeb gagal",
        primaryStatus: geminiStatus,
        backupStatus: backupResponse.status
      });
    }

    let backupResult;

    try {
      backupResult = JSON.parse(backupText);
    } catch {
      throw new Error(
        "Respons BangunWeb bukan JSON yang valid"
      );
    }

    const geminiFormat =
      convertToGeminiResponse(backupResult);

    console.log("BangunWeb fallback berhasil");

    return res.status(200).json(geminiFormat);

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
