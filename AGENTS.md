# LINE 管家 — 專案規則

版本：2026-12-20。開工前先讀全域偏好，再讀本檔；衝突時本檔優先。

## 專案
- 官方帳號「大拇哥管家」@350nrqny；Worker repo：playhere888-cat/line-butler（Workers Builds 部署）。
- 家人在 LINE @ 管家交代事項，Worker 驗簽、過濾、佇列，AI 處理後推播回覆。

## 鐵則
- **免費額度以不超過為主**：寧可回覆慢一點維持節流，不付費升級、不部署未經使用者點頭的修法。設計輪詢先算每日額度（KV list 上限、LINE 推播 200 則／月、群組推播乘人數）。
- 群組非 @ 訊息直接丟棄、不儲存（隱私）。
- 回覆優先用 reply token（免費），推播省著用，一次一則。
- 購買、對外訊息、刪除、公開發文：先問使用者，不直接執行。
- Channel secret／access token／queue token 只放 Cloudflare secret 與本機 .env（chmod 600），不進聊天、不進 repo、不進規則檔。
- 部署走 Git 連動，不貼程式碼到主控台編輯器。

## 驗證
- 改 Worker 後實測：1:1 訊息進佇列、回覆送達、佇列清空，才算完成。

## AI 會診子專案（2026-12-20）
- `ai-council/`：獨立的第二個 Worker（Telegram AI 會診機器人），Workers Builds 的 Root directory 填 `ai-council`；跟根目錄的 LINE Worker 分開部署、分開 secrets。
- 改它跑 `node --test ai-council/test/worker.test.mjs`；秘密（OpenRouter key、bot token、webhook 密碼、chat id）只放 Cloudflare secret。

## 共通 skills（2026-12-20）
- `skills/verify-before-claim/SKILL.md`：宣稱完成前附證據，分清備好／推送／上線。
- `skills/systematic-debugging/SKILL.md`：先找根源附數字，不從查不到推論。
- `skills/plan-first/SKILL.md`：多步驟先列計畫、驗證方式與紅線。
