import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest, parseCommand, splitMessage, answererList, formatCost, HELP_TEXT } from "../worker.js";

const SECRET = "test-webhook-secret";
const CHAT = 111222333;

function env(extra = {}) {
  return {
    OPENROUTER_API_KEY: "test-or-key",
    TELEGRAM_BOT_TOKEN: "test-bot-token",
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    ALLOWED_CHAT_ID: String(CHAT),
    ...extra,
  };
}

// 假的 fetch：OpenRouter 依模型回答案，Telegram 記錄送出的文字
function mockFetch({ fail = {}, slowJudge = false } = {}) {
  const sent = [];
  const asked = [];
  const fetchImpl = async (url, opts) => {
    if (url.startsWith("https://api.telegram.org/")) {
      sent.push(JSON.parse(opts.body).text);
      return new Response('{"ok":true}', { status: 200 });
    }
    if (url === "https://openrouter.ai/api/v1/chat/completions") {
      const body = JSON.parse(opts.body);
      asked.push(body);
      assert.equal(opts.headers.Authorization, "Bearer test-or-key");
      if (fail[body.model]) {
        return new Response(JSON.stringify({ error: { message: fail[body.model] } }), { status: 400 });
      }
      if (slowJudge && body.model.startsWith("anthropic/")) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `${body.model} 的答案` } }],
          usage: { cost: 0.001 },
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetchImpl, sent, asked };
}

function webhookRequest(text, { secret = SECRET, chatId = CHAT } = {}) {
  const update = { update_id: 1, message: { message_id: 5, chat: { id: chatId, type: "private" }, text } };
  const headers = { "Content-Type": "application/json" };
  if (secret !== null) headers["X-Telegram-Bot-Api-Secret-Token"] = secret;
  return new Request("https://worker.example/webhook", { method: "POST", headers, body: JSON.stringify(update) });
}

test("health 回 ok", async () => {
  const res = await handleRequest(new Request("https://worker.example/health"), env(), null, async () => {
    throw new Error("不該呼叫外部");
  });
  assert.deepEqual(await res.json(), { ok: true });
});

test("webhook 密碼錯或沒帶：401，不呼叫任何 API", async () => {
  const m = mockFetch();
  for (const secret of ["wrong", null]) {
    const res = await handleRequest(webhookRequest("你好", { secret }), env(), null, m.fetchImpl);
    assert.equal(res.status, 401);
  }
  assert.equal(m.sent.length + m.asked.length, 0);
});

test("沒設定 webhook secret 時一律拒絕", async () => {
  const m = mockFetch();
  const res = await handleRequest(webhookRequest("你好"), env({ TELEGRAM_WEBHOOK_SECRET: "" }), null, m.fetchImpl);
  assert.equal(res.status, 401);
});

test("別人的對話：回 200 但不回覆、不花錢", async () => {
  const m = mockFetch();
  const res = await handleRequest(webhookRequest("你好", { chatId: 999 }), env(), null, m.fetchImpl);
  assert.equal(res.status, 200);
  assert.equal(m.sent.length + m.asked.length, 0);
});

test("會診：預設兩家回答，Claude 整合，附花費", async () => {
  const m = mockFetch();
  const res = await handleRequest(webhookRequest("台北明天會下雨嗎"), env(), null, m.fetchImpl);
  assert.equal(res.status, 200);
  assert.deepEqual(
    m.asked.map((a) => a.model),
    ["openai/gpt-6-luna", "google/gemini-2.5-flash-lite", "anthropic/claude-haiku-5.5"],
  );
  assert.equal(m.sent[0], "收到，2 家 AI 思考中…");
  assert.match(m.sent[1], /^【ChatGPT】\n/);
  assert.match(m.sent[2], /^【Gemini】\n/);
  assert.match(m.sent[3], /^【Claude 整合】\n/);
  assert.match(m.sent[3], /US\$0\.0030/);
  // 裁判收到的答案包在 <answers> 裡
  const judgeUser = m.asked[2].messages[1].content;
  assert.match(judgeUser, /<answer from="ChatGPT">/);
  assert.match(judgeUser, /<answer from="Gemini">/);
  assert.equal(m.asked[0].max_tokens, 800);
});

test("ANSWERERS 加上 grok 就三家一起問", async () => {
  const m = mockFetch();
  await handleRequest(webhookRequest("/all 問題"), env({ ANSWERERS: "chatgpt,gemini,grok" }), null, m.fetchImpl);
  assert.deepEqual(m.asked.map((a) => a.model).slice(0, 3), [
    "openai/gpt-6-luna",
    "google/gemini-2.5-flash-lite",
    "x-ai/grok-4.3",
  ]);
  assert.equal(m.sent[0], "收到，3 家 AI 思考中…");
});

test("一家失敗：照樣整合其他家，並說明失敗原因", async () => {
  const m = mockFetch({ fail: { "google/gemini-2.5-flash-lite": "model not found" } });
  await handleRequest(webhookRequest("問題"), env(), null, m.fetchImpl);
  assert.equal(m.sent[2], "【Gemini】沒有回答：model not found");
  const judgeUser = m.asked[2].messages[1].content;
  assert.doesNotMatch(judgeUser, /Gemini/);
  assert.match(m.sent[3], /^【Claude 整合】\n/);
});

test("全部失敗：不呼叫裁判", async () => {
  const m = mockFetch({ fail: { "openai/gpt-6-luna": "x", "google/gemini-2.5-flash-lite": "y" } });
  await handleRequest(webhookRequest("問題"), env(), null, m.fetchImpl);
  assert.equal(m.asked.length, 2);
  assert.match(m.sent.at(-1), /每一家都沒回答/);
});

test("裁判超時：告訴你直接看上面的答案", async () => {
  const m = mockFetch({ slowJudge: true });
  await handleRequest(webhookRequest("問題"), env(), null, m.fetchImpl);
  assert.match(m.sent.at(-1), /【Claude 整合】沒有完成：超過 12 秒沒回/);
});

test("/gpt 只問一家", async () => {
  const m = mockFetch();
  await handleRequest(webhookRequest("/gpt@MyCouncilBot 寫一句早安"), env(), null, m.fetchImpl);
  assert.deepEqual(m.asked.map((a) => a.model), ["openai/gpt-6-luna"]);
  assert.equal(m.asked[0].messages[1].content, "寫一句早安");
  assert.match(m.sent[1], /^【ChatGPT】\n/);
});

test("/help 和 /start 只回說明，不花錢", async () => {
  const m = mockFetch();
  await handleRequest(webhookRequest("/start"), env(), null, m.fetchImpl);
  await handleRequest(webhookRequest("/gpt"), env(), null, m.fetchImpl);
  assert.deepEqual(m.sent, [HELP_TEXT, HELP_TEXT]);
  assert.equal(m.asked.length, 0);
});

test("模型可在 vars 換掉", async () => {
  const m = mockFetch();
  await handleRequest(webhookRequest("/claude 問題"), env({ MODEL_CLAUDE: "anthropic/claude-sonnet-5.5" }), null, m.fetchImpl);
  assert.deepEqual(m.asked.map((a) => a.model), ["anthropic/claude-sonnet-5.5"]);
});

test("用 waitUntil 時先回 200，工作交給背景", async () => {
  const m = mockFetch();
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const res = await handleRequest(webhookRequest("問題"), env(), ctx, m.fetchImpl);
  assert.equal(res.status, 200);
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal(m.sent.length, 4);
});

test("parseCommand", () => {
  assert.deepEqual(parseCommand("  你好 "), { kind: "council", question: "你好" });
  assert.deepEqual(parseCommand("/all 你好"), { kind: "council", question: "你好" });
  assert.deepEqual(parseCommand("/GEMINI 你好"), { kind: "single", provider: "gemini", question: "你好" });
  assert.deepEqual(parseCommand("/unknown x"), { kind: "help" });
  assert.deepEqual(parseCommand(""), { kind: "empty" });
});

test("answererList 過濾不認得的名字和重複，裁判不算回答者", () => {
  assert.deepEqual(answererList({ ANSWERERS: "chatgpt, grok,foo,claude,grok" }), ["chatgpt", "grok"]);
  assert.deepEqual(answererList({}), ["chatgpt", "gemini"]);
});

test("長訊息切段，每段不超過上限", () => {
  const long = ("一二三四五六七八九十\n").repeat(1000);
  const parts = splitMessage(long, 4000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 4000));
  assert.equal(parts.join("\n").replace(/\n+/g, ""), long.replace(/\n+/g, ""));
});

test("formatCost", () => {
  assert.equal(formatCost(0.0034), "這題花費約 US$0.0034（OpenRouter 計）");
  assert.equal(formatCost(0.0123), "這題花費約 US$0.012（OpenRouter 計）");
  assert.match(formatCost(0), /沒回報/);
});
