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
// KV 節流（2026-12-26 修）：舊版每次 /queue 都 list，110 秒 poll＝785 list/日，
// 逼近免費 list 1,000/日（12/26 00:19 50% 警告主因）。改旗標：有訊息才寫
// pending，poll 先 get 旗標（read 額度 10 萬/日），沒訊息不 list；
// ?full=1 每小時強制 list 自我修復（24/日）。
const PENDING_KEY = "__pending__";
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


// ---------- 關鍵字即時回覆層 ----------
// 精確關鍵字用 replyToken 秒回固定內容：不進 KV 佇列、不耗推播額度。
// 其餘訊息照舊進佇列由 AI 處理。群組仍須 @ 自己才會到這裡（shouldAccept 先過濾）。
export const KEYWORD_REPLIES = {
  "功能": "我可以幫你：\n・提醒：打「明天早上8點提醒我出門」\n・查詢：打「查清單」看交代過的事\n・取消：打「取消剛才的提醒」\n・說明：打「說明」看用法\n其他事直接打字交代就好，我會記下來處理。",
  "說明": "用法很簡單，直接打字交代：\n・「明天早上8點提醒我出門」\n・「查清單」看目前交代的事\n・「取消剛才的提醒」\n關鍵字秒回：功能／清單／額度／撿漏／補貨。群組裡記得 @ 我，沒 @ 的訊息我看不到、也不會存。",
  "提醒": "要設提醒，直接打時間＋事情，例如「明天早上8點提醒我出門」「下午3點提醒我打電話」。我收到會確認，到點推播提醒你。",
  "查詢": "想查什麼直接打，例如「查清單」「我交代過什麼」。打「功能」看我能做什麼。",
  "清單": "查你交代過的提醒和事項，打「查清單」我幫你整理回覆。新增就直接打字交代，例如「明天早上8點提醒我出門」。",
  "額度": "LINE 推播免費額度每月 200 則（群組以人數乘算），關鍵字秒回和即時回覆不扣額度。實際已用多少我這邊查不到即時數字，打「查額度」我幫你確認。",
  "撿漏": "二手精品撿漏監測目前在 Telegram／Discord 通知，LINE 這邊還沒開放訂閱，不先承諾。想試用打「撿漏試用」留一句，我記下來，開放時通知你。",
  "補貨": "SKYLRK 補貨監測目前以 Discord 和聊天通知為主，LINE 補貨推播還沒開放，不先承諾。想收到打「補貨通知」留一句，我記下來，開放時通知你。",
};

// 快速回覆按鈕：點了送出固定關鍵字（走同一層秒回，不耗推播）
export const QUICK_REPLY = {
  items: ["提醒", "清單", "查詢", "說明"].map((label) => ({
    type: "action",
    action: { type: "message", label, text: label },
  })),
};

// 正規化：去頭尾空白、去掉群組 @ 提及前綴（如「@大拇哥管家 功能」→「功能」）
export function normalizeKeyword(text) {
  if (typeof text !== "string") return "";
  return text.trim().replace(/^@\S+\s*/, "").trim();
}

export function keywordReply(text) {
  const key = normalizeKeyword(text);
  return Object.prototype.hasOwnProperty.call(KEYWORD_REPLIES, key)
    ? KEYWORD_REPLIES[key]
    : null;
}


// ---------- Flex 提醒卡片 ----------
// 額度區分：reply 卡片（關鍵字/按鈕回覆）不耗推播額度；
// /push 卡片與純文字推播一樣耗 1 則（群組乘人數），只是版面不同。
// 按鈕走 postback webhook（不耗推播），動作進 KV 佇列由 AI 處理，
// Worker 不直接改提醒狀態（提醒資料在 AI/poller 端，Worker 無從得知）。
export function reminderCard({ title, detail = "", id = "" } = {}) {
  const safeTitle = String(title || "提醒").slice(0, 60);
  const safeDetail = String(detail || "").slice(0, 200);
  const safeId = String(id || "").slice(0, 64);
  const body = [
    { type: "text", text: "⏰ " + safeTitle, weight: "bold", size: "lg", wrap: true },
  ];
  if (safeDetail) body.push({ type: "text", text: safeDetail, size: "sm", color: "#666666", wrap: true, margin: "md" });
  return {
    type: "flex",
    altText: safeDetail ? `${safeTitle}：${safeDetail}` : safeTitle, // 純文字 fallback（通知列/舊版）
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: body },
      footer: {
        type: "box", layout: "horizontal", spacing: "sm",
        contents: [
          { type: "button", style: "primary", height: "sm",
            action: { type: "postback", label: "完成", data: `action=done&id=${encodeURIComponent(safeId)}`, displayText: "完成" } },
          { type: "button", style: "secondary", height: "sm",
            action: { type: "postback", label: "延後一天", data: `action=snooze&id=${encodeURIComponent(safeId)}`, displayText: "延後一天" } },
        ],
      },
    },
  };
}

// 清單關鍵字卡片（reply，不耗額度）：Worker 沒有清單資料，卡片引導查清單進佇列
export function listCard() {
  return {
    type: "flex",
    altText: KEYWORD_REPLIES["清單"],
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: [
        { type: "text", text: "📋 你的清單", weight: "bold", size: "lg" },
        { type: "text", text: "點下面「查清單」我整理回覆；新增直接打字交代，例如「明天早上8點提醒我出門」。", size: "sm", color: "#666666", wrap: true, margin: "md" },
      ]},
      footer: { type: "box", layout: "horizontal", spacing: "sm", contents: [
        { type: "button", style: "primary", height: "sm", action: { type: "message", label: "查清單", text: "查清單" } },
        { type: "button", style: "secondary", height: "sm", action: { type: "message", label: "新增提醒", text: "提醒" } },
      ]},
    },
  };
}

// postback 解析：只認自家格式 action=done|snooze&id=...
export function parsePostback(data) {
  if (typeof data !== "string") return null;
  const params = new URLSearchParams(data);
  const action = params.get("action");
  if (action !== "done" && action !== "snooze") return null;
  return { action, id: (params.get("id") || "").slice(0, 64) };
}

export function postbackQueueRecord(event, parsed) {
  const source = event.source || {};
  const label = parsed.action === "done" ? "完成" : "延後一天";
  return {
    type: "postback",
    action: parsed.action,
    reminderId: parsed.id || null,
    // 合成文字讓既有 poller/AI 不用改就能懂
    text: `【按鈕】${label}提醒${parsed.id ? "（id=" + parsed.id + "）" : ""}`,
    userId: source.userId || null,
    groupId: source.groupId || null,
    roomId: source.roomId || null,
    sourceType: source.type || null,
    replyToken: event.replyToken || null,
    timestamp: event.timestamp || null,
    messageId: null,
  };
}

async function sendReplyMessages(fetchImpl, env, replyToken, messages) {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) return;
  try {
    await fetchImpl(LINE_REPLY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
      body: JSON.stringify({ replyToken, messages }),
    });
  } catch { /* 秒回失敗不影響佇列 */ }
}

async function sendReply(fetchImpl, env, replyToken, text, withQuickReply = false) {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) return;
  const message = { type: "text", text };
  if (withQuickReply) message.quickReply = QUICK_REPLY;
  try {
    await fetchImpl(LINE_REPLY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({ replyToken, messages: [message] }),
    });
  } catch {
    // 忽略：秒回失敗不影響佇列流程
  }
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
      // Flex 按鈕 postback：不耗推播；動作進佇列由 AI 處理，reply 秒回確認（不耗額度）
      if (event && event.type === "postback") {
        const parsed = parsePostback(event.postback && event.postback.data);
        if (!parsed) continue; // 非自家格式丟棄
        const key = `${event.timestamp || Date.now()}-pb-${parsed.action}-${parsed.id || "noid"}`;
        await env.QUEUE.put(key, JSON.stringify(postbackQueueRecord(event, parsed)), {
          expirationTtl: QUEUE_TTL_SECONDS,
        });
        await env.QUEUE.put(PENDING_KEY, "1", { expirationTtl: QUEUE_TTL_SECONDS });
        accepted++;
        const label = parsed.action === "done" ? "完成" : "延後一天";
        await sendReply(fetchImpl, env, event.replyToken, `好，記下了：${label}。我處理完再跟你確認。`, true);
        continue;
      }
      if (!shouldAccept(event)) continue; // 沒 @ 的群組訊息：丟棄、不儲存
      const kw = keywordReply(event.message.text);
      if (kw) {
        // 關鍵字秒回：不進佇列、不耗推播額度；清單改 Flex 卡片（reply 卡片不耗額度）
        if (normalizeKeyword(event.message.text) === "清單") {
          await sendReplyMessages(fetchImpl, env, event.replyToken, [listCard()]);
        } else {
          await sendReply(fetchImpl, env, event.replyToken, kw, true);
        }
        accepted++;
        continue;
      }
      const key = queueKey(event);
      await env.QUEUE.put(key, JSON.stringify(toQueueRecord(event)), {
        expirationTtl: QUEUE_TTL_SECONDS,
      });
      await env.QUEUE.put(PENDING_KEY, "1", { expirationTtl: QUEUE_TTL_SECONDS });
      accepted++;
      // 秒回（reply 不扣額度）＋快速回覆按鈕；失敗不影響已存佇列
      await sendReply(fetchImpl, env, event.replyToken, ACK_TEXT, true);
    }
    return jsonResponse({ ok: true, accepted });
  }

  if (path === "/queue" && request.method === "GET") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    if (url.searchParams.get("full") !== "1") {
      const pending = await env.QUEUE.get(PENDING_KEY);
      if (pending !== "1") return jsonResponse({ ok: true, count: 0, messages: [] });
    }
    const listed = await env.QUEUE.list();
    const messages = [];
    for (const { name } of listed.keys) {
      if (name === PENDING_KEY) continue;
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
    if (messages.length === 0) await env.QUEUE.delete(PENDING_KEY);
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
      if (typeof key === "string" && key && key !== PENDING_KEY) await env.QUEUE.delete(key);
    }
    const listed = await env.QUEUE.list();
    if (!listed.keys.some(({ name }) => name !== PENDING_KEY))
      await env.QUEUE.delete(PENDING_KEY);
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
    // push 扣 LINE 額度（群組以人數乘算），只用於提醒/確認。
    // 帶 card:{title,detail,id} 改送 Flex 卡片（同樣耗 1 則，altText=純文字 fallback）；
    // card 格式不對就退回純文字，不讓提醒送不出去。
    const pushMessage = (body.card && typeof body.card === "object" && body.card.title)
      ? reminderCard({ title: body.card.title, detail: body.card.detail || body.text, id: body.card.id || "" })
      : { type: "text", text: String(body.text) };
    const res = await fetchImpl(LINE_PUSH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        to: body.to,
        messages: [pushMessage],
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
