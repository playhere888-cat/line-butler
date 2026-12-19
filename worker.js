// LINE 私人管家 — Cloudflare Worker 接線生
// 職責：驗證 LINE webhook 簽章 → 只收「1:1 訊息」或「群組/聊天室中有 @ 自己」的文字訊息
//       → 存入 KV 佇列（TTL 24 小時）→ 用 replyToken 秒回（不扣 LINE 額度）。
// 沒 @ 的群組訊息直接丟棄、不儲存（隱私）。
// 另外提供受 Bearer 保護的 /queue、/ack、/push 給本機 poller 與提醒推播用。
//
// Secrets（在 Cloudflare 後台填，不要寫進程式或聊天）：
//   LINE_CHANNEL_SECRET        LINE Developers Console 的 Channel secret
//   LINE_CHANNEL_ACCESS_TOKEN  Channel access token (long-lived)
//   QUEUE_TOKEN                自訂長隨機字串，本機 poller 用同一組
// KV binding：QUEUE

const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";
const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const QUEUE_TTL_SECONDS = 24 * 60 * 60;
const ACK_TEXT = "收到，我先記下來";

// ---------- 簽章驗證 ----------
export async function verifySignature(channelSecret, bodyText, signatureB64) {
  if (!channelSecret || !signatureB64) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(channelSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(bodyText));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return timingSafeEqual(expected, signatureB64);
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- mention 過濾 ----------
// 只收文字訊息；1:1 全收；群組/聊天室必須有 @ 自己（mentionee.isSelf === true）。
export function shouldAccept(event) {
  if (!event || event.type !== "message") return false;
  if (!event.message || event.message.type !== "text") return false;
  const sourceType = event.source && event.source.type;
  if (sourceType === "user") return true;
  if (sourceType === "group" || sourceType === "room") {
    const mentionees =
      (event.message.mention && event.message.mention.mentionees) || [];
    return mentionees.some((m) => m && m.isSelf === true);
  }
  return false;
}

export function queueKey(event) {
  const ts = event.timestamp || Date.now();
  const id = (event.message && event.message.id) || "noid";
  return `${ts}-${id}`;
}

export function toQueueRecord(event) {
  const source = event.source || {};
  return {
    text: event.message.text,
    userId: source.userId || null,
    groupId: source.groupId || null,
    roomId: source.roomId || null,
    sourceType: source.type || null,
    replyToken: event.replyToken || null,
    timestamp: event.timestamp || null,
    messageId: event.message.id || null,
  };
}

// ---------- 授權 ----------
function isAuthorized(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return Boolean(env.QUEUE_TOKEN) && timingSafeEqual(token, env.QUEUE_TOKEN);
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------- 主處理（fetchImpl 可注入供測試） ----------
export async function handleRequest(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/health" && request.method === "GET") {
    return jsonResponse({ ok: true });
  }

  if (path === "/webhook" && request.method === "POST") {
    const bodyText = await request.text();
    const signature = request.headers.get("X-Line-Signature");
    const valid = await verifySignature(env.LINE_CHANNEL_SECRET, bodyText, signature);
    if (!valid) return jsonResponse({ error: "invalid signature" }, 401);

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return jsonResponse({ error: "invalid json" }, 400);
    }
    const events = Array.isArray(payload.events) ? payload.events : [];
    let accepted = 0;
    for (const event of events) {
      if (!shouldAccept(event)) continue; // 沒 @ 的群組訊息：丟棄、不儲存
      const key = queueKey(event);
      await env.QUEUE.put(key, JSON.stringify(toQueueRecord(event)), {
        expirationTtl: QUEUE_TTL_SECONDS,
      });
      accepted++;
      // 秒回（reply 不扣額度）；失敗不影響已存佇列
      if (event.replyToken && env.LINE_CHANNEL_ACCESS_TOKEN) {
        try {
          await fetchImpl(LINE_REPLY_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
            },
            body: JSON.stringify({
              replyToken: event.replyToken,
              messages: [{ type: "text", text: ACK_TEXT }],
            }),
          });
        } catch {
          // 忽略：訊息已進佇列，之後由 poller 處理
        }
      }
    }
    return jsonResponse({ ok: true, accepted });
  }

  if (path === "/queue" && request.method === "GET") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    const listed = await env.QUEUE.list();
    const messages = [];
    for (const { name } of listed.keys) {
      const raw = await env.QUEUE.get(name);
      if (raw == null) continue;
      let record;
      try {
        record = JSON.parse(raw);
      } catch {
        record = { text: raw };
      }
      messages.push({ key: name, ...record });
    }
    messages.sort((a, b) => a.key.localeCompare(b.key));
    return jsonResponse({ ok: true, count: messages.length, messages });
  }

  if (path === "/ack" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json" }, 400);
    }
    const keys = Array.isArray(body.keys) ? body.keys : [];
    for (const key of keys) {
      if (typeof key === "string" && key) await env.QUEUE.delete(key);
    }
    return jsonResponse({ ok: true, deleted: keys.length });
  }

  if (path === "/push" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json" }, 400);
    }
    if (!body.to || !body.text) {
      return jsonResponse({ error: "to and text are required" }, 400);
    }
    // push 扣 LINE 額度（群組以人數乘算），只用於提醒/確認
    const res = await fetchImpl(LINE_PUSH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        to: body.to,
        messages: [{ type: "text", text: String(body.text) }],
      }),
    });
    const resultText = await res.text();
    let result;
    try {
      result = JSON.parse(resultText);
    } catch {
      result = { raw: resultText };
    }
    return jsonResponse({ ok: res.ok, status: res.status, line: result }, res.ok ? 200 : 502);
  }

  return jsonResponse({ error: "not found" }, 404);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
