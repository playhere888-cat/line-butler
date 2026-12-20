# AI 會診機器人（Telegram）

你在 Telegram 問一題 → ChatGPT、Gemini（要的話加 Grok）同時回答 → Claude 比較各家答案、寫最終答案 → 全部傳回 Telegram，最後附這題花了多少錢。

跟 line-butler 同一個 repo，但是**另一個獨立的 Cloudflare Worker**（Root directory = `ai-council`）。合併這個 PR 不會部署它，也不會改到 line-butler 的 `worker.js`。

## 用法

| 打什麼 | 做什麼 |
|---|---|
| 直接打字，或 `/all 問題` | 會診：幾家一起回答，Claude 整合 |
| `/gpt 問題`、`/gemini 問題`、`/grok 問題`、`/claude 問題` | 只問一家 |
| `/help`、`/start` | 說明 |

只回 `ALLOWED_CHAT_ID` 這個對話，別人傳的訊息直接忽略、不花錢。

## 部署前你要準備的（只有你能做）

1. **OpenRouter 帳號＋API key**：openrouter.ai 註冊 → 儲值（例如 US$10，儲值時另收 5.5% 手續費）→ Keys 建一把 key。只儲小額，外洩時損失有上限。
2. **新的 Telegram 機器人**：在 Telegram 找 @BotFather → `/newbot` → 拿到 bot token。建議跟爬蟲推播的機器人分開。
3. **你的 chat id**：先傳一句話給新機器人，再用瀏覽器開 `https://api.telegram.org/bot<你的 token>/getUpdates`，找 `"chat":{"id":…}` 那串數字。（設好 webhook 後這招就不能用了，所以先查。）
4. **webhook 密碼**：自己產生一組長隨機字串，只能用英數、`_`、`-`，例如在終端機跑 `openssl rand -hex 32`。

四樣都**只貼進 Cloudflare 後台**，不要貼進聊天、不要寫進 repo。

## 部署步驟（你點頭後才做）

1. Cloudflare 後台 → Workers & Pages → Create → Import repository → 選 `line-butler`。
2. **Root directory 填 `ai-council`**，部署指令用預設 `npx wrangler deploy`。
3. 部署好後，Worker → Settings → Variables and Secrets，新增四個 **Secret**：
   - `OPENROUTER_API_KEY`
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_WEBHOOK_SECRET`
   - `ALLOWED_CHAT_ID`
4. 開 `https://<worker 網址>/health`，應該回 `{"ok":true}`。
5. 在自己電腦的終端機設定 webhook（`<…>` 換成你的值）：

   ```sh
   curl -s "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d url="https://<worker 網址>/webhook" \
     -d secret_token="<WEBHOOK_SECRET>" \
     -d 'allowed_updates=["message"]'
   ```

   回 `"ok":true` 就成功。
6. 實測：傳 `/gpt 你好` → 會先收到「收到，問 ChatGPT 中…」再收到答案；再傳一題一般問題，確認兩家答案和「Claude 整合」都有送到。

## 設定（`wrangler.toml` 的 `[vars]`，不是秘密）

- `ANSWERERS`：會診時一起回答的 AI，預設 `chatgpt,gemini`；加 Grok 改成 `chatgpt,gemini,grok`。
- `MODEL_*`：各家用的 OpenRouter 模型 ID。**部署前請到 openrouter.ai/models 確認拼法**：`openai/gpt-6-luna` 已在 OpenRouter 頁面確認，另外三個是照 OpenRouter 的命名規則寫的，還沒逐一確認。拼錯的那家會回「沒有回答：…」，其他家照常。
- `MODEL_CLAUDE`：裁判，也是 `/claude` 用的模型，預設 Haiku；要更準可換 Sonnet，每題約多 US$0.011。
- `*_MAX_TOKENS`、`*_TIMEOUT_MS`：答案長度與等待上限。

## 費用與限制

- 每天 20 題、兩家回答＋Claude 整合，API 約每月 US$1；加 Grok 約 US$2.6。Cloudflare Workers 免費方案和 Telegram 都不收錢。
- Cloudflare 免費方案回覆 Telegram 後，背景工作最多約 30 秒。所以每家答案限 15 秒、裁判限 12 秒；裁判來不及時會說「請直接看上面的答案」。
- 每題結尾的花費是 OpenRouter 回報的 `usage.cost`。

## 測試

```sh
node --test test/worker.test.mjs
```

離線測試涵蓋：webhook 密碼、只認你的 chat id、會診與單問、某家失敗或裁判超時、指令解析、長訊息切段、花費顯示。
