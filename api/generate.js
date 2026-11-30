
const redisResponse = await fetch(
  redisUrl,
  {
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
  }
);
