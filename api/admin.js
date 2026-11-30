
const crypto = require("crypto");

const COOKIE_NAME = "qz_admin_session";
const SESSION_DURATION = 8 * 60 * 60;

function createSignature(timestamp, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(String(timestamp))
    .digest("hex");
}

function verifySession(req, secret) {
  const cookies = (req.headers.cookie || "")
    .split(";")
    .map(item => item.trim());

  const sessionCookie = cookies.find(item =>
    item.startsWith(COOKIE_NAME + "=")
  );

  if (!sessionCookie) return false;

  const token = sessionCookie.slice(COOKIE_NAME.length + 1);
  const parts = token.split(".");

  if (parts.length !== 2) return false;

  const [timestampText, signature] = parts;
  const timestamp = Number(timestampText);
  const now = Math.floor(Date.now() / 1000);

  if (!Number.isFinite(timestamp)) return false;
  if (timestamp > now || now - timestamp > SESSION_DURATION) {
    return false;
  }

  const expected = createSignature(timestampText, secret);

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);

  return a.length === b.length &&
    crypto.timingSafeEqual(a, b);
}

async function redisGet(url, token, key) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(["GET", key])
  });

  const result = await response.json();

  if (!response.ok || result.error) {
    throw new Error("Redis read failed");
  }

  return Number(result.result || 0);
}

module.exports = async function handler(req, res) {
  const password = process.env.ADMIN_PASSWORD;
  const secret = process.env.ADMIN_SESSION_SECRET;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!password || !secret) {
    return res.status(500).json({
      error: "Admin belum dikonfigurasi"
    });
  }

  if (req.method === "POST") {
    const submitted = req.body && req.body.password;

    if (typeof submitted !== "string") {
      return res.status(400).json({
        error: "Password wajib diisi"
      });
    }

    const a = Buffer.from(submitted);
    const b = Buffer.from(password);

    const valid = a.length === b.length &&
      crypto.timingSafeEqual(a, b);

    if (!valid) {
      return res.status(401).json({
        error: "Password admin salah"
      });
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createSignature(timestamp, secret);
    const token = timestamp + "." + signature;

    res.setHeader("Set-Cookie",
      COOKIE_NAME + "=" + token +
      "; HttpOnly; Secure; SameSite=Strict; Path=/api/admin; Max-Age=" +
      SESSION_DURATION
    );

    return res.status(200).json({
      success: true,
      message: "Login berhasil"
    });
  }

  if (req.method === "GET") {
    if (!verifySession(req, secret)) {
      return res.status(401).json({
        error: "Silakan login sebagai admin"
      });
    }

    if (!redisUrl || !redisToken) {
      return res.status(500).json({
        error: "Redis belum dikonfigurasi"
      });
    }

    try {
      const date = new Date().toISOString().slice(0, 10);

      const [total, today] = await Promise.all([
        redisGet(redisUrl, redisToken, "quizzam:stats:total"),
        redisGet(redisUrl, redisToken, "quizzam:stats:daily:" + date)
      ]);

      return res.status(200).json({
        totalRequests: total,
        todayRequests: today,
        date: date
      });
    } catch (error) {
      console.error("Admin stats error:", error);

      return res.status(500).json({
        error: "Gagal mengambil statistik"
      });
    }
  }

  return res.status(405).json({
    error: "Method not allowed"
  });
};
    
