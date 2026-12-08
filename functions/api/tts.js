// Cloudflare Pages Function: /api/tts
// 安全代理呼叫 Google Cloud Text-to-Speech API，並透過 Cloudflare Edge Cache 快取音檔

const ALLOWED_VOICE_PATTERN = /^en-(US|GB|AU|CA|IN)-(Neural2|Wavenet|Standard|Studio|Chirp3-HD)-[A-Za-z0-9-]+$/;

function base64ToUint8Array(base64) {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

function isAllowedOrigin(request, env) {
  const requestUrl = new URL(request.url);
  const originHeader = request.headers.get("Origin");
  const refererHeader = request.headers.get("Referer");

  // 若環境變數有額外指定白名單網域（逗號分隔），則列入允許
  const extraOrigins = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);

  const checkUrlHost = (urlStr) => {
    try {
      const parsed = new URL(urlStr);
      if (parsed.host === requestUrl.host) return true;
      if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") return true;
      if (extraOrigins.some(allowed => urlStr.startsWith(allowed) || parsed.host === allowed)) return true;
    } catch (_) {}
    return false;
  };

  if (originHeader) return checkUrlHost(originHeader);
  if (refererHeader) return checkUrlHost(refererHeader);
  return false;
}

export async function onRequestOptions(context) {
  const origin = context.request.headers.get("Origin") || "*";
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400"
    }
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const apiKey = env.GOOGLE_TTS_API_KEY;

  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "GOOGLE_TTS_API_KEY 未設定，請於 Cloudflare Pages 環境變數新增。" }),
      { status: 503, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  if (!isAllowedOrigin(request, env)) {
    return new Response(
      JSON.stringify({ error: "Forbidden origin" }),
      { status: 403, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch (_) {
    return new Response(
      JSON.stringify({ error: "Invalid JSON body" }),
      { status: 400, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  const text = String(body?.text || "").trim();
  const voiceName = String(body?.voiceName || "en-US-Neural2-F").trim();
  const languageCode = String(body?.languageCode || "en-US").trim();
  const speakingRate = Math.min(1.5, Math.max(0.6, Number(body?.speakingRate) || 1.0));

  if (!text) {
    return new Response(
      JSON.stringify({ error: "Text is required" }),
      { status: 400, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  if (text.length > 600) {
    return new Response(
      JSON.stringify({ error: "Text exceeds 600 characters limit" }),
      { status: 400, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  if (!ALLOWED_VOICE_PATTERN.test(voiceName)) {
    return new Response(
      JSON.stringify({ error: "Unsupported voiceName" }),
      { status: 400, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  // 1. 檢查 Cloudflare Edge Cache（相同語音 + 語速 + 句子直接秒回，不消耗 Google TTS 額度）
  const cache = caches.default;
  const cacheKeyUrl = new URL(request.url);
  cacheKeyUrl.pathname = "/__tts_cache__";
  cacheKeyUrl.searchParams.set("v", voiceName);
  cacheKeyUrl.searchParams.set("r", String(speakingRate));
  cacheKeyUrl.searchParams.set("t", text);
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

  const cachedResponse = await cache.match(cacheKey);
  if (cachedResponse) {
    const hitHeaders = new Headers(cachedResponse.headers);
    hitHeaders.set("X-TTS-Cache", "HIT");
    return new Response(cachedResponse.body, {
      status: 200,
      headers: hitHeaders
    });
  }

  // 2. 呼叫 Google Cloud Text-to-Speech REST API
  const googleEndpoint = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(apiKey)}`;
  const googleRes = await fetch(googleEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      input: { text },
      voice: {
        languageCode,
        name: voiceName
      },
      audioConfig: {
        audioEncoding: "MP3",
        speakingRate
      }
    })
  });

  if (!googleRes.ok) {
    const errText = await googleRes.text();
    return new Response(
      JSON.stringify({ error: "Google Cloud TTS API 呼叫失敗", detail: errText }),
      { status: googleRes.status, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  const googleData = await googleRes.json();
  if (!googleData?.audioContent) {
    return new Response(
      JSON.stringify({ error: "No audioContent returned from Google Cloud TTS" }),
      { status: 502, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  const audioBytes = base64ToUint8Array(googleData.audioContent);
  const audioResponse = new Response(audioBytes, {
    status: 200,
    headers: {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "public, max-age=604800",
      "X-TTS-Cache": "MISS"
    }
  });

  context.waitUntil(cache.put(cacheKey, audioResponse.clone()));
  return audioResponse;
}
