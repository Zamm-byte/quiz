
const crypto = require("crypto");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!apiKey) {
    return res.status(500).json({
      error: "API Key belum dipasang di Vercel"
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

    // Jalankan Redis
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

    let redisResult;

    try {
      redisResult = JSON.parse(redisText);
    } catch (e) {
      throw new Error("Respons Redis bukan JSON valid");
    }

    if (!redisResponse.ok || redisResult.error) {
      throw new Error("Redis gagal memproses batas penggunaan");
    }

    const count = Number(redisResult.result);

    if (!Number.isFinite(count)) {
      throw new Error("Hasil perhitungan Redis tidak valid");
    }

    if (count > 10) {
      return res.status(429).json({
        error: "Batas penggunaan AI tercapai. Coba lagi satu jam kemudian."
      });
    }

    // Kirim request ke Gemini
    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=" +
      encodeURIComponent(apiKey);

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    const result = await response.text();

    console.log("Gemini status:", response.status);

    return res
      .status(response.status)
      .send(result);

  } catch (error) {
    console.error("Server error:", error);

    return res.status(500).json({
      error: "Terjadi kesalahan pada server AI"
    });
  }
};
