// 建立 LINE 圖文選單（提醒/清單/查詢/說明）並設為預設。
// 用法（token 只放環境變數，不要貼聊天、不要寫進檔案）：
//   LINE_CHANNEL_ACCESS_TOKEN=xxx node setup-rich-menu.mjs
// 步驟：POST /v2/bot/richmenu → POST /v2/bot/richmenu/{id}/content（上傳圖）
//       → POST /v2/bot/user/all/richmenu/{id}（設為全體預設）
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
if (!token) {
  console.error("缺 LINE_CHANNEL_ACCESS_TOKEN 環境變數（從 LINE Developers Console 取得，不要貼聊天）");
  process.exit(1);
}
const headers = { Authorization: `Bearer ${token}` };
const labels = ["提醒", "清單", "查詢", "說明"];
const menu = {
  size: { width: 2500, height: 843 },
  selected: true,
  name: "大拇哥管家選單",
  chatBarText: "管家選單",
  areas: labels.map((label, i) => ({
    bounds: { x: i * 625, y: 0, width: 625, height: 843 },
    action: { type: "message", label, text: label },
  })),
};

const createRes = await fetch("https://api.line.me/v2/bot/richmenu", {
  method: "POST",
  headers: { ...headers, "Content-Type": "application/json" },
  body: JSON.stringify(menu),
});
const created = await createRes.json().catch(() => ({}));
if (!createRes.ok || !created.richMenuId) {
  console.error("建立選單失敗", createRes.status, JSON.stringify(created));
  process.exit(1);
}
const id = created.richMenuId;
console.log("richMenuId:", id);

const imgPath = join(dirname(fileURLToPath(import.meta.url)), "rich-menu.png");
const img = await readFile(imgPath);
const upRes = await fetch(`https://api-data.line.me/v2/bot/richmenu/${id}/content`, {
  method: "POST",
  headers: { ...headers, "Content-Type": "image/png" },
  body: img,
});
if (!upRes.ok) {
  console.error("上傳圖片失敗", upRes.status, await upRes.text());
  process.exit(1);
}
console.log("圖片上傳完成");

const defRes = await fetch(`https://api.line.me/v2/bot/user/all/richmenu/${id}`, {
  method: "POST",
  headers,
});
if (!defRes.ok) {
  console.error("設為預設失敗", defRes.status, await defRes.text());
  process.exit(1);
}
console.log("已設為全體預設圖文選單");
