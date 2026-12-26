import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifySignature, shouldAccept, handleRequest } from "../worker.js";

const SECRET = "test-channel-secret";
const QUEUE_TOKEN = "test-queue-token";

function sign(body) {
  return createHmac("sha256", SECRET).update(body).digest("base64");
}

function mockKV() {
  const store = new Map();
  return {
    store,
    async put(k, v) { store.set(k, v); },
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async delete(k) { store.delete(k); },
    async list() { return { keys: [...store.keys()].map((name) => ({ name })) }; },
  };
}

function mockEnv(kv) {
  return {
    QUEUE: kv,
    LINE_CHANNEL_SECRET: SECRET,
    LINE_CHANNEL_ACCESS_TOKEN: "test-access-token",
    QUEUE_TOKEN,
  };
}

function textEvent({ sourceType = "user", mentionees = null, id = "m1", text = "明天早上8點提醒我出門" } = {}) {
  const source = { type: sourceType, userId: "U123" };
  if (sourceType === "group") source.groupId = "G123";
  if (sourceType === "room") source.roomId = "R123";
  const message = { id, type: "text", text };
  if (mentionees) message.mention = { mentionees };
  return { type: "message", timestamp: 1797660000000, replyToken: "reply-token-1", source, message };
}

async function postWebhook(env, events, { signature } = {}) {
  const body = JSON.stringify({ destination: "Uxxx", events });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return new Response("{}", { status: 200 });
  };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": signature ?? sign(body) },
    body,
  });
  const res = await handleRequest(req, env, fetchImpl);
  return { res, calls, body: await res.clone().json().catch(() => null) };
}

test("簽章：正確簽章通過、錯誤簽章拒絕", async () => {
  const body = JSON.stringify({ events: [] });
  assert.equal(await verifySignature(SECRET, body, sign(body)), true);
  assert.equal(await verifySignature(SECRET, body, sign(body + "tamper")), false);
  assert.equal(await verifySignature(SECRET, body, ""), false);
  assert.equal(await verifySignature("", body, sign(body)), false);
});

test("webhook：錯誤簽章回 401 且不存佇列", async () => {
  const kv = mockKV();
  const { res } = await postWebhook(mockEnv(kv), [textEvent()], { signature: "bad-signature" });
  assert.equal(res.status, 401);
  assert.equal(kv.store.size, 0);
});

test("mention 過濾：1:1 保留、群組 @自己保留、群組沒@丟棄、@別人丟棄", () => {
  assert.equal(shouldAccept(textEvent({ sourceType: "user" })), true);
  assert.equal(shouldAccept(textEvent({ sourceType: "group", mentionees: [{ isSelf: true }] })), true);
  assert.equal(shouldAccept(textEvent({ sourceType: "group" })), false);
  assert.equal(shouldAccept(textEvent({ sourceType: "group", mentionees: [{ isSelf: false }] })), false);
  assert.equal(shouldAccept(textEvent({ sourceType: "room", mentionees: [{ isSelf: true }] })), true);
  assert.equal(shouldAccept({ type: "follow", source: { type: "user" } }), false);
  assert.equal(shouldAccept(textEvent({ sourceType: "user" }) && { ...textEvent(), message: { id: "x", type: "image" } }), false);
});

test("webhook：接受的訊息存 KV 並秒回 reply；沒@的群組訊息不儲存", async () => {
  const kv = mockKV();
  const events = [
    textEvent({ sourceType: "group", mentionees: [{ isSelf: true }], id: "m-accept" }),
    textEvent({ sourceType: "group", id: "m-drop" }),
  ];
  const { res, calls, body } = await postWebhook(mockEnv(kv), events);
  assert.equal(res.status, 200);
  assert.equal(body.accepted, 1);
  assert.equal(kv.store.size, 2); // 訊息 + __pending__ 旗標
  const [stored] = [...kv.store.entries()].filter(([k]) => k !== '__pending__').map(([, v]) => JSON.parse(v));
  assert.equal(stored.text, "明天早上8點提醒我出門");
  assert.equal(stored.groupId, "G123");
  assert.equal(stored.sourceType, "group");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.line\.me\/v2\/bot\/message\/reply/);
  assert.equal(JSON.parse(calls[0].opts.body).messages[0].text, "收到，我先記下來");
});

test("/queue 與 /ack：需 Bearer；ack 刪除已處理訊息", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ id: "a" }), textEvent({ id: "b" })]);
  assert.equal(kv.store.size, 3); // 2 訊息 + 旗標

  const noAuth = await handleRequest(new Request("https://w/queue"), env);
  assert.equal(noAuth.status, 401);

  const auth = { headers: { Authorization: `Bearer ${QUEUE_TOKEN}` } };
  const listRes = await handleRequest(new Request("https://w/queue", auth), env);
  const list = await listRes.json();
  assert.equal(list.count, 2);
  assert.equal(kv.store.size, 3); // 列出不刪除

  const ackRes = await handleRequest(
    new Request("https://w/ack", {
      method: "POST",
      headers: { ...auth.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [list.messages[0].key] }),
    }),
    env,
  );
  assert.equal((await ackRes.json()).deleted, 1);
  assert.equal(kv.store.size, 2); // 剩 1 訊息 + 旗標
});

test("/push：需 Bearer，呼叫 LINE push API 並回傳結果", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return new Response("{}", { status: 200 });
  };
  const noAuth = await handleRequest(
    new Request("https://w/push", { method: "POST", body: JSON.stringify({ to: "G1", text: "hi" }) }),
    env, fetchImpl,
  );
  assert.equal(noAuth.status, 401);
  assert.equal(calls.length, 0);

  const res = await handleRequest(
    new Request("https://w/push", {
      method: "POST",
      headers: { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "G123", text: "時間到了" }),
    }),
    env, fetchImpl,
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.line\.me\/v2\/bot\/message\/push/);
  assert.equal(JSON.parse(calls[0].opts.body).to, "G123");
});

test("/health：免授權回 ok，不洩漏設定", async () => {
  const res = await handleRequest(new Request("https://w/health"), mockEnv(mockKV()));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

import { keywordReply, normalizeKeyword } from "../worker.js";

test("關鍵字：精確命中秒回、不進佇列、附快速回覆按鈕", async () => {
  for (const kw of ["功能", "清單", "額度", "撿漏", "補貨", "提醒", "查詢", "說明"]) {
    const kv = mockKV();
    const { res, calls, body } = await postWebhook(mockEnv(kv), [textEvent({ text: kw, id: "kw-" + kw })]);
    assert.equal(res.status, 200);
    assert.equal(body.accepted, 1);
    assert.equal(kv.store.size, 0, kw + " 不應進佇列");
    assert.equal(calls.length, 1);
    const msg = JSON.parse(calls[0].opts.body).messages[0];
    if (kw === "清單") { assert.equal(msg.type, "flex"); }
    else { assert.equal(msg.text, keywordReply(kw)); assert.equal(msg.quickReply.items.length, 4); }
  }
});

test("關鍵字：群組 @自己＋關鍵字命中；沒@的關鍵字仍丟棄", async () => {
  const kv = mockKV();
  const { calls, body } = await postWebhook(mockEnv(kv), [
    textEvent({ sourceType: "group", mentionees: [{ isSelf: true }], text: "@大拇哥管家 功能", id: "g1" }),
    textEvent({ sourceType: "group", text: "功能", id: "g2" }),
  ]);
  assert.equal(body.accepted, 1);
  assert.equal(kv.store.size, 0);
  assert.equal(calls.length, 1);
  assert.match(JSON.parse(calls[0].opts.body).messages[0].text, /提醒/);
});

test("關鍵字：未命中照舊進佇列；正規化去空白與@前綴", async () => {
  assert.equal(normalizeKeyword("  功能  "), "功能");
  assert.equal(normalizeKeyword("@大拇哥管家 額度"), "額度");
  assert.equal(keywordReply("功能介紹"), null);
  const kv = mockKV();
  const { calls, body } = await postWebhook(mockEnv(kv), [textEvent({ text: "明天提醒我", id: "n1" })]);
  assert.equal(body.accepted, 1);
  assert.ok(kv.store.size >= 1);
  assert.equal(JSON.parse(calls[0].opts.body).messages[0].text, "收到，我先記下來");
});

import { reminderCard, listCard, parsePostback } from "../worker.js";

test("Flex：提醒卡片含完成/延後 postback 按鈕與 altText fallback", () => {
  const card = reminderCard({ title: "出門", detail: "早上8點", id: "r1" });
  assert.equal(card.type, "flex");
  assert.match(card.altText, /出門/);
  const btns = card.contents.footer.contents;
  assert.equal(btns[0].action.data, "action=done&id=r1");
  assert.equal(btns[1].action.data, "action=snooze&id=r1");
  assert.equal(parsePostback("action=done&id=r1").action, "done");
  assert.equal(parsePostback("action=hack&id=r1"), null);
  assert.equal(parsePostback("garbage"), null);
  assert.equal(listCard().type, "flex");
});

test("Flex：清單關鍵字回卡片不進佇列；postback 進佇列＋reply確認；假postback丟棄", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const r1 = await postWebhook(env, [textEvent({ text: "清單", id: "list1" })]);
  assert.equal(JSON.parse(r1.calls[0].opts.body).messages[0].type, "flex");
  const pb = { type: "postback", timestamp: 1797660001000, replyToken: "rt-pb",
    source: { type: "user", userId: "U123" }, postback: { data: "action=snooze&id=r9" } };
  const fake = { ...pb, postback: { data: "action=hack" } };
  const r2 = await postWebhook(env, [pb, fake]);
  assert.equal(r2.body.accepted, 1);
  const records = [...kv.store.entries()].filter(([k]) => k !== "__pending__").map(([, v]) => JSON.parse(v));
  assert.equal(records.length, 1);
  assert.equal(records[0].type, "postback");
  assert.match(records[0].text, /延後一天/);
  assert.match(JSON.parse(r2.calls[0].opts.body).messages[0].text, /記下了/);
});

test("/push：帶 card 送 Flex、格式錯退回純文字", async () => {
  const env = mockEnv(mockKV());
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response("{}", { status: 200 }); };
  const mk = (body) => new Request("https://w/push", { method: "POST",
    headers: { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body) });
  await handleRequest(mk({ to: "U1", text: "出門", card: { title: "出門", detail: "8點", id: "r2" } }), env, fetchImpl);
  assert.equal(JSON.parse(calls[0].opts.body).messages[0].type, "flex");
  await handleRequest(mk({ to: "U1", text: "出門", card: { nope: 1 } }), env, fetchImpl);
  assert.equal(JSON.parse(calls[1].opts.body).messages[0].type, "text");
});
