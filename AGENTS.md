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

## 共通 skills（2026-12-20）
- `skills/verify-before-claim/SKILL.md`：宣稱完成前附證據，分清備好／推送／上線。
- `skills/systematic-debugging/SKILL.md`：先找根源附數字，不從查不到推論。
- `skills/plan-first/SKILL.md`：多步驟先列計畫、驗證方式與紅線。

## Token 用量（2026-12-21）
- 排程／輪詢先算每日 AI 輪數與免費額度，套用「腳本先擋、AI 後判」；監控與降低方法見同步包 `02-token用量監控與降低使用.md`，不複製全文到本檔。

## 跨 AI 交接（2026-12-22）
- 與其他 AI 接力用任務包格式：目標、負責 AI、輸入、限制、交付、驗收、回寫；詳見同步包 `03-跨AI交接格式.md`，不複製全文到本檔。接手先 pull 最新版、結果寫回任務包、驗收方實測才算完成。
