
module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      error: "API Key belum dipasang di Vercel"
    });
  }

  const payload = req.body;

  if (!payload || !Array.isArray(payload.contents)) {
    return res.status(400).json({
      error: "Request tidak valid"
    });
  }

  try {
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
console.log("Gemini response:", result);

    return res.status(response.status).send(result);

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      error: "Koneksi Gemini gagal"
    });
  }
};
