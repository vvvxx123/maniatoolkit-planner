# 🎹 ManiaToolkit 4K 實時刷分＆開字母猜歌儀表板（Cloudflare Pages 版）

純前端靜態網頁 ＋ 兩個超輕量唯讀雲端代理（無需資料庫、無需下載執行檔，所有個人數值皆儲存在各自瀏覽器的 `localStorage`）。

## 主要功能
- **📊 面板＆外設＆天賦**：九維實力雷達圖、估值 vs 彩比懸崖曲線圖、逐級 TP 前三最賺順位與外設 CP 值推薦
- **🗺️ 4K 高 Δ 圖庫**：內建 265+ 張 Verified Ranked 4K 高 Δ 圖，依目前能力與天賦即時算預估 PP、浮動範圍與加權總 PP 淨增；支援一鍵從 ManiaFarmer 同步最新圖
- **📥 貼上 DC 結算**：順序隨意、自動過濾重複；支援修練狀態面板、修練面板、外設商店、天賦面板、成就圖鑑、單場／多連遊玩結算與段位結算
- **🏆 段位模擬＆備份**：LN 13~15 段＆常規 13~18 段對位模擬、最便宜通關 TP 方案（含外設省 TP 建議）與 JSON 匯出／還原
- **🏅 成就攻略**：即時依數值診斷各成就可行性（🟢 立即可解／🟡 近期控數值／🔴 數值不足）與建議做法
- **🔤 開字母猜歌＆4K/7K 搜尋**：內建全歷史 8,533 套 4K/7K Ranked + Loved 歌名題庫，整段貼上 DC 題目板即可毫秒破題並一鍵複製答題

---

## 🚀 3 步驟免費部署到 Cloudflare Pages

1. **上傳到 GitHub**：
   - 在 [GitHub](https://github.com) 建立一個新的 **Public** Repository（例如 `maniatoolkit-helper`）。
   - 將此資料夾內的所有檔案（`index.html`、`mania_titles.json`、`README.md` 與 `functions/` 整個資料夾）上傳到 Repo 根目錄。
2. **連動 Cloudflare Pages**：
   - 登入 [Cloudflare Dashboard](https://dash.cloudflare.com/)（免費註冊，免綁信用卡）。
   - 左側點 **Workers & Pages** → **Create** → 切到 **Pages** → **Connect to Git** → 選取剛建好的 GitHub Repo。
3. **部署設定（零建置指令）**：
   - **Framework preset**：`None`
   - **Build command**：留空
   - **Build output directory**：`/`（或留空）
   - 按 **Save and Deploy**，約 30 秒後即可拿到專屬 HTTPS 網址（例如 `https://maniatoolkit-helper.pages.dev`），直接分享網址給群友即可！
