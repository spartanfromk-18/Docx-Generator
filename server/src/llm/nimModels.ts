import { listNimModelIds } from "./nim.js";

const apiKey = process.env.NVIDIA_API_KEY?.trim() || process.env.NIM_API_KEY?.trim() || "";
if (!apiKey) {
  console.error("[nim:models] NVIDIA_API_KEY is not set.");
  process.exit(1);
}

try {
  const ids = await listNimModelIds({
    apiKey,
    baseUrl: process.env.NIM_BASE_URL,
    timeoutMs: Number(process.env.NIM_TIMEOUT_MS) || undefined,
  });
  for (const id of ids) console.log(id);
} catch (error) {
  console.error(`[nim:models] ${error instanceof Error ? error.message : "request failed"}`);
  process.exit(1);
}
