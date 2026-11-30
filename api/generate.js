
const crypto = require("crypto");

// Ubah format Gemini menjadi format OpenAI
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
    const role = item.role === "model" ? "assistant" : "user";

    const parts = (item.parts || []).map(part => {
      if (part.text) {
        return { type: "text", text: part.text };
      }

      if (part.inline_data || part.inlineData) {
        const data = part.inline_data || part.inlineData;
        return {
          type: "image_url",
          image_url: {
            url: `data:${data.mime_type || data.mimeType};base64,${data.data}`
          }
        };
      }

      return null;
    }).filter(Boolean);

    const content = parts.every(p => p.type === "text")
      ? parts.map(p => p.text).join("\n")
      : parts;

    messages.push({ role, content });
  }

  return messages;
}

// Ubah respons OpenAI menjadi format Gemini
function convertToGeminiResponse(result) {
  const choice = result.choices?.[0];
  const content = choice?.message?.content;

  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map(item => item.text || "").join("")
      : "";

  if (!choice || !text) {
    throw new Error("Respons model cadangan tidak valid");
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

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const backupKey = process.env.BANGUNWEB_API_KEY;

  if (!apiKey || !backupKey) {
    return res.status(500).json({
      error: "Konfigurasi API AI belum lengkap"
    });
  }

  if (!redisUrl || !redisToken) {
    return res.status(500).json({
      error: "Koneksi Redis belum dikonfigurasi"
    });
  }

  const payload = req.body;

  if (!payload || !Array.isArray(payload.contents)) {
    return res.status(400).json({
      error: "Request tidak valid"
    });
  }

  try {
    // Identifikasi IP pengunjung
    const realIp = req.headers["x-real-ip"];
    const forwarded = req.headers["x-forwarded-for"];

    const ip = realIp ||
      (forwarded ? forwarded.split(",").pop().trim() : "");

    if (!ip) {
      return res.status(503).json({
        error: "Tidak dapat mengenali IP pengunjung"
      });
    }

    // Hash IP
    const ipHash = crypto
      .createHash("sha256")
      .update(ip)
      .digest("hex");

    const redisKey = "quizzam:limit:" + ipHash;

    // Redis rate limit
    const script = `
      local count = redis.call("INCR", KEYS[1])

      if count == 1 then
        redis.call("EXPIRE", KEYS[1], ARGV[1])
      end

      if count <= 10 then
        redis.call("INCR", "quizzam:stats:total")

        local dailyKey = "quizzam:stats:daily:" .. ARGV[2]
        local daily = redis.call("INCR", dailyKey)

        if daily == 1 then
          redis.call("EXPIRE", dailyKey, 172800)
        end
      end

      return count
    `;

    const redisResponse = await fetch(redisUrl, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + redisToken,
        "Content-Type": "application/json"
      },
      body: JSON.stringify([
        "EVAL",
        script,
        "1",
        redisKey,
        "3600",
        new Date().toISOString().slice(0, 10)
      ])
    });

    const redisText = await redisResponse.text();
    const redisResult = JSON.parse(redisText);

    if (!redisResponse.ok || redisResult.error) {
      throw new Error("Redis gagal memproses batas penggunaan");
    }

    const count = Number(redisResult.result);

    if (!Number.isFinite(count)) {
      throw new Error("Hasil Redis tidak valid");
    }

    if (count > 10) {
      return res.status(429).json({
        error: "Batas penggunaan AI tercapai. Coba lagi satu jam kemudian."
      });
    }

    // =================================
    // 1. COBA GEMINI SEBAGAI AI UTAMA
    // =================================

    const geminiUrl =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=" +
      encodeURIComponent(apiKey);

    let geminiStatus = null;
    let shouldFallback = false;

    try {
      const geminiResponse = await fetch(geminiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });

      geminiStatus = geminiResponse.status;

      if (geminiResponse.ok) {
        const result = await geminiResponse.text();

        console.log("AI utama berhasil:", geminiStatus);

        return res.status(200).send(result);
      }

      // Fallback untuk limit atau gangguan server
      shouldFallback =
        geminiStatus === 408 ||
        geminiStatus === 429 ||
        geminiStatus >= 500;

      if (!shouldFallback) {
        const errorText = await geminiResponse.text();

        console.error("Gemini request error:", geminiStatus);

        return res.status(geminiStatus).send(errorText);
      }

      console.log("Gemini gagal, mencoba AI cadangan:", geminiStatus);

    } catch (error) {
      shouldFallback = true;
      console.error("Gemini connection error:", error.message);
    }

    // =================================
    // 2. COBA BANGUNWEB SEBAGAI CADANGAN
    // =================================

    if (shouldFallback) {
      const messages = convertToOpenAIMessages(payload);
      const generation = payload.generationConfig || {};

      const backupPayload = {
        model: "bw-swift",
        messages,
        max_tokens: generation.maxOutputTokens || 4096,
        temperature: generation.temperature ?? 0.7,
        top_p: generation.topP ?? 1
      };

      if (generation.responseMimeType === "application/json") {
        backupPayload.response_format = {
          type: "json_object"
        };
      }

      const backupResponse = await fetch(
        "https://router.bangunweb.com/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + backupKey,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(backupPayload)
        }
      );

      const backupText = await backupResponse.text();

      if (!backupResponse.ok) {
        console.error("BangunWeb error:", backupResponse.status);

        return res.status(502).json({
          error: "AI utama dan AI cadangan gagal memproses permintaan",
          primaryStatus: geminiStatus,
          backupStatus: backupResponse.status
        });
      }

      const backupResult = JSON.parse(backupText);
      const geminiFormat = convertToGeminiResponse(backupResult);

      console.log("AI cadangan berhasil digunakan");

      return res.status(200).json(geminiFormat);
    }

  } catch (error) {
    console.error("Server error:", error.message);

    return res.status(500).json({
      error: "Terjadi kesalahan pada server AI"
    });
  }
};
