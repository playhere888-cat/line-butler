# LINE 私人管家 Worker

Cloudflare Worker 接線生：接 LINE webhook、只收 1:1 或群組 @ 自己的文字訊息、存 KV 佇列、秒回「收到，我先記下來」（reply 不扣額度）。沒 @ 的群組訊息直接丟棄不儲存。

## 端點

| 端點 | 授權 | 用途 |
|---|---|---|
| `POST /webhook` | LINE 簽章 `X-Line-Signature` | LINE 平台呼叫；驗證失敗回 401 |
| `GET /queue` | Bearer `QUEUE_TOKEN` | 列出佇列訊息（不刪除） |
| `POST /ack` | Bearer `QUEUE_TOKEN` | body `{keys:[...]}` 刪除已處理訊息 |
| `POST /push` | Bearer `QUEUE_TOKEN` | body `{to, text}` 推播（扣額度，群組人數乘算） |
| `GET /health` | 無 | 回 `{ok:true}` |

佇列訊息欄位：`key`、`text`、`userId`、`groupId`、`roomId`、`sourceType`、`replyToken`、`timestamp`、`messageId`；KV TTL 24 小時。

## 部署（不要在 Cloudflare 後台貼上程式碼）

貼上程式碼到後台編輯器先前實測不可行，部署走 **Workers Builds Git 連動**。本目錄內容可直接作為 GitHub repo 根目錄（`worker.js`、`wrangler.toml`、`README.md`、`test/`），不需 build 指令。

1. GitHub 建 repo（建議名稱 `line-butler`；公開或私人皆可，私人需授權 Cloudflare GitHub App 存取），把本目錄內容推到 repo 根目錄。
2. Cloudflare 後台 → Workers & Pages → Create → Import repository，選該 repo；Root directory 留空（repo 根目錄就是 Worker）；部署指令用預設 `npx wrangler deploy`。
3. KV 不用先建：`wrangler.toml` 的 `[[kv_namespaces]]` 只寫 `binding = "QUEUE"`、不寫 id，首次部署時 Wrangler 自動建立 namespace 並綁定（Cloudflare automatic provisioning；GitHub 連動部署時 id 只存在後台、不寫回 repo）。部署後到 Worker → Settings → Bindings 確認 `QUEUE` 已綁 KV。若自動建立失敗：後台 Storage & Databases → KV 手動建 namespace（例如 `line-butler-queue`），把 id 加回 `wrangler.toml` 的 binding 區塊再重新部署（id 不是 secret）。
4. Worker → Settings → Variables and Secrets，新增三個 **Secret**（值直接貼進後台，不要經聊天、不要寫進任何檔案）：
   - `LINE_CHANNEL_SECRET`：manager.line.biz → 設定 → Messaging API 頁的 Channel secret，直接複製貼上
   - `LINE_CHANNEL_ACCESS_TOKEN`：LINE Developers Console → channel → Messaging API 分頁最底 Channel access token (long-lived) → Issue 後複製貼上
   - `QUEUE_TOKEN`：使用者自己想一組長隨機字串（例如 32 字以上英數混合）；Cloudflare secret 與本機 `~/workspace/line-notify/.env` 用同一組，之後由主聊天引導填寫，不要把值寫進 repo 或聊天
5. 填完 secret 後重新部署（或等自動部署），開 `https://<worker 網址>/health` 應回 `{"ok":true}`；workers.dev 網址在 Worker 頁面頂部。

## LINE 後台設定

1. Messaging API 已啟用（官方帳號「大拇哥管家」@350nrqny，2026-12-19）。
2. 部署取得 workers.dev 網址後，回 manager.line.biz → 設定 → Messaging API：Webhook 網址填 `https://<worker 網址>/webhook` 並啟用 webhook（Developers Console 的 Messaging API 分頁也可填，按 Verify 應成功、開啟 Use webhook）。
3. LINE Developers Console → channel → Messaging API 分頁：Allow bot to join group chats 開啟（要進家人群組必須開）。
4. 關閉「自動回應訊息」與「加入好友的歡迎訊息」（manager.line.biz 回應設定，或 Developers Console 連結過去關），避免跟管家回覆打架。
5. 個人 LINE 已加 @350nrqny 好友，先 1:1 傳一句測試；再把官方帳號拉進家人群組，@ 它交代一句測試。

## 額度注意

- reply 秒回不扣額度；`/push` 推播扣每月 200 則免費額度，**群組以人數乘算**（5 人群組推一則算 5 則）。
- 設計原則：確認盡量用 reply，push 只留給到點提醒與重要通知。

## 測試

```sh
node --test test/worker.test.mjs
```

離線測試涵蓋簽章驗證、mention 過濾、佇列存取、ack 刪除、push 授權、health。
