# ChatGPT Export Markdown

把一整段 ChatGPT 對話匯成 Markdown，格式仿 SpecStory 的 chat history，
目的是**貼給 coding agent**（Claude Code / Codex / Cursor…）當作前情提要。

- **生效網站**：`https://chatgpt.com/*`
- **安裝**：[點這裡安裝](https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/userscripts/chatgpt-export-markdown/chatgpt-export-markdown.user.js)（需先裝好 Tampermonkey / Violentmonkey）
- **原始碼**：[`chatgpt-export-markdown.user.js`](./chatgpt-export-markdown.user.js)

## 它做了什麼

右下角一顆 **⇩ Export MD**，提供五個快速匯出動作：

| 動作 | 輸出 |
| --- | --- |
| Copy Markdown | 完整 transcript（YAML frontmatter + `_**User**_` / `_**Assistant**_`）進剪貼簿 |
| Copy Agent Handoff | 同上，但前面多一段給 agent 的指示（把已定案的決策當既有前提、不要重開已解決的問題） |
| Download .md | 同 transcript，存成 `chatgpt-<標題>-<時間>.md` |
| Download .zip (含圖片) | 同 transcript，加上 `images/` 裡你上傳的圖片；Markdown 改用相對路徑 |
| Download .json | 原始對話 JSON，之後要重新 render / 建索引用 |

另有 **瀏覽／選取…**，開啟獨立的對話樹瀏覽模式。一般快速匯出始終使用目前網頁的
完整所選路徑；瀏覽模式的勾選、匯入檔案與顯示設定不會影響它，也不會切換網站本身的分支。

外加三個開關（預設關，會記住）：**含 thinking / reasoning**、**含工具呼叫與搜尋結果**、
**含 Deep Research 計畫／狀態**。Deep Research 的最終報告不必開任何選項就會匯出；
第三個開關只控制研究狀態、起訖時間與 plan steps。預設輸出就是最乾淨的問答本文。

按鈕**可以直接拖到畫面上任何位置**（滑鼠、觸控都行），位置會記住；
面板會自動判斷該往上還是往下開。想放回右下角就用選單的 `Reset button position`。

同樣的動作在 manager 的選單裡也各有一個，另外多一個 `Export from share URL…`：
貼上**任何** public share URL 就能匯出，不必先切過去那一頁。

典型用法：

```bash
pbpaste > /tmp/chat-context.md
claude
# > Read @/tmp/chat-context.md first. Treat the decisions there as project context.
```

## 為什麼不是「抓 DOM 轉 Markdown」就好

網路上的 console snippet 幾乎都長這樣：

```js
document.querySelectorAll('[data-message-author-role]'); // ← 這條路是死的
```

實測一段 **44 則**訊息的對話，DOM 裡同時只存在 **4 個** `[data-message-author-role]`——
ChatGPT 的訊息列表是 virtualized 的，捲過去的訊息會被回收。
所以 DOM 那條路先天就殘缺，而且 Markdown 是從已渲染的 HTML 反推回來的，
code fence、表格、citation 都可能失真。

這支腳本改抓 ChatGPT 自己的對話 JSON——裡面是**模型原本吐出的 raw markdown**。
取得順序（第一個成功的就用）：

| # | 來源 | 適用 |
| --- | --- | --- |
| 1 | `document-start` 時攔下網站自己發的 `/backend-api/conversation/<id>` 回應 | 登入中的 `/c/<id>` |
| 2 | 掃 `window.__reactRouterContext.state.loaderData` 找對話物件 | `/share/<id>` |
| 3 | 自己打 `/backend-api/conversation/<id>`（token 取自 `/api/auth/session`） | 登入中的 `/c/<id>` |
| 4 | 同源隱藏 iframe 載入 `/share/<id>` 再讀它的 router state | 貼上的任意 share URL |

第 4 條可行是因為 chatgpt.com 的 CSP 是 `frame-ancestors 'self' …`——同源框得起來。
（直接用 `fetch` 打 `/backend-api/share/<id>` 會被 Cloudflare 擋 403，所以那不能當主力。）

**四條都失敗時它會明白報錯，不會退回去 scrape DOM。**
殘缺的 transcript 比沒有 transcript 更糟——agent 不會知道少了什麼。

## 幾個處理過的細節

- **citation**：`\uE200cite\uE202turn0search1\uE201` 這種私有區 sentinel 會用同一則訊息的
  `metadata.content_references` 換成現成的 markdown 連結，例如 `([GitHub](https://…))`。
  換的時候是**按 index 換那一段**而不是全文 `replace`——因為 `sources_footnote` 型的
  `matched_text` 是「一個半形空白」，全文替換會把整篇的空白刪光。
- **Intelligent UI（GPT-6 的卡片、雙欄、圖示等）**：這類回覆的 `content.parts[0]` 是給
  ChatGPT renderer 吃的 DIL 標記（`<box>`、`<row>`、`<Cite/>`、`<AsyncImage/>`…），直接匯出會整段漏出來。
  腳本改用同一則訊息的 `metadata.model_dil_v2.fallbackMarkdown`——OpenAI 自己降級好的 Markdown，
  表格與 code fence 都在。裡面剩下的私有區 sentinel 會再轉換：
  `url` → `[標題](網址)`、`cite` → `([來源](網址))`（從 Cite 元件結果或 `search_result_groups` 對 ref ID）、
  `entity` → 純文字、`image_group` → 指向原頁面的網路圖片連結。版面（卡片、顏色、按鈕）不保留；
  **Download .json** 仍保存完整 DIL（`code`／`constants`／`appData`），之後要自己 render 可以從那裡拿。
- **code block widget**：`content_references` 裡 `type: "client_defined_widget"` 的項目
  `matched_text` 是整段 code fence、`alt` 是 null，照一般 citation 換掉等於把 code 刪光；這類項目保留原文。
- **合併同 role 的連續訊息**：一輪 assistant 常被拆成「開場白 → 搜尋 → 正文」好幾則。
- **只匯出目前選中的那條 branch**，編輯／重生過的分支不會混進來。
- **Deep Research**：最終報告其實藏在工具訊息的
  `metadata.chatgpt_sdk.widget_state.report_message`，不在一般 conversation thread 裡。
  腳本會把它還原成 Assistant 訊息，再走同一套 raw Markdown 與 citation pipeline。
  同一段對話內的多次研究會分別保留；`plan_id` 可能重複，去重改以 report ID 為主，
  缺少 report ID 時才使用 widget session、invocation 或訊息本身的識別。
  同一報告的重複快照採最新 completed 內容，保留首次出現的位置；已完成研究不再另插舊的 pending 狀態。
- **原始 JSON**：直接保存取得的對話資料，不經 Markdown 或 widget 解析，
  所以即使 Deep Research 格式有誤，仍能下載原始資料供除錯或重新匯出。
- **未知的 content_type**（canvas 之類的新東西）會以 JSON code block
  原樣留著，不會靜默消失。

## 已知限制

- 靠 `__reactRouterContext` 這種 app internals，ChatGPT 改版就可能失效
  （見 [`docs/06`](../../docs/06-sandbox-and-unsafewindow.md)，那裡把這列為最脆弱的一層）。
  選它是因為更穩的那層（DOM）根本拿不到完整資料。壞掉的徵兆是按鈕跳「抓不到對話資料」。
- 真實 ChatGPT 網頁目前只驗證公開 share 頁；登入中的 `/c/` 以 fixture 與隔離的
  Violentmonkey 安裝驗證，尚未使用真實登入 session 測試。
- 尚未完成的 Deep Research 還沒有 `report_message`；預設不會替它虛構回答。開啟
  **含 Deep Research 計畫／狀態**時，仍可匯出目前的 plan 與執行狀態。
- 圖片：**Download .zip** 會用 `/backend-api/files/download/<file id>` 換 signed URL 再下載你上傳的圖片
  （分享頁帶 `shared_conversation_id`，不需要登入；signed URL 在 `*.oaiusercontent.com`，以不帶 cookie 的 `fetch` 讀取）；
  下載失敗的圖片在 Markdown 裡保留原本的 `sediment://…` pointer，狀態列會顯示失敗張數。
  其他匯出動作仍只輸出 `![image](<asset_pointer>)` 佔位。Intelligent UI 的網路圖片（`images.openai.com`）
  只保留遠端連結、不打包；工具產生的圖片（生圖）目前沒有樣本可驗證，尚未處理。
- 從 v1.2.0 起，render 與浮動 UI 搬到 [`shared/`](../../shared/) 用 `@require` 引入
  （跟 claude / copilot 兩支共用），所以安裝時多一個 raw.githubusercontent.com 的網路相依。
- 從 v1.3.0 起，支援 Deep Research app widget 裡的完整最終報告。
- 從 v1.3.1 起，修正多次研究共用 `plan_id` 時只剩最後一份報告的問題。
- 從 v1.5.0 起，支援 Intelligent UI 回覆、修正 code block widget 被刪掉的問題，並新增含圖片的 ZIP 匯出
  （ZIP writer 是 [`shared/zip-store.js`](../../shared/zip-store.js)，只做不壓縮的 STORE）。
- 從 v1.5.1 起，修正 ZIP 在分享頁與跨域 signed URL 上抓不到圖片的問題；`shared/zip-store.js`
  沒載入時顯示更新提示，而不是 `ZipStore is not defined`。
- 從 v1.5.2 起，加上 `@noframes`，不再在 chatgpt.com 自己的同源 iframe（例如 Dots 頁面的 avatar）
  裡多掛一顆按鈕；`/dots/...` 路由沒有 `/c/<id>` 對話邊界、抓不到對話 JSON，因此隱藏浮動按鈕
  （SPA 切回一般對話會自動出現）。

## 分支保存

**Download .json** 仍保存原始回應：`mapping`、節點 `parent`／`children` 與 `current_node`
皆保留。瀏覽模式另提供 **儲存完整對話＋選取**，產生 `.chat-archive.json`，
包含完整已取得的樹、可讀 Markdown、原始回應及選取狀態；未勾選內容也在完整存檔中。
重新匯入會還原勾選，包含刻意清空的選取。

JSON 只能保存來源實際回傳的節點；分享快照不一定包含所有編輯／重新生成的分支。
無法還原來源沒有提供的版本。缺少上游的節點會保留並標示前文缺失。

## 瀏覽／選取模式

- 初次開啟預選目前網頁的 path。點訊息標題只閱讀；checkbox 只切換那一則；
  **只選這則**清除其他勾選，不會自動補入上游前文。
- **加入整條 path**選入目前閱讀路徑的可見訊息；樹上每列的 **＋path** 可加入根節點到該列的路徑。
  可連續加入不同分支，共同訊息只選一次。
- 閱讀區以 Shift 點 checkbox 可選取同一路徑的連續範圍。Deep Research 以整份報告為單位，
  收合正文不會截短匯出的報告。
- 收合分支、切換閱讀路徑或顯示工具／思考，不會取消已選內容。底部列出其中隱藏的選取數；
  **匯出預覽**會顯示實際輸出的所有所選正文。
- 多條分支共用前文只出現一次，分支標題說明接續哪一則訊息；省略位置有中性標記，
  不會帶出未勾選正文，也不會把互斥回答按時間混成同一段。
- 開啟登入對話時會先嘗試新的 backend 回應，再退回既有解析來源。
  **重新讀取網頁**保留仍存在的勾選，新訊息不會自動加入；切換網址會關閉舊對話面板並取消舊請求。
- 樹支援方向鍵、Home／End、Space 勾選及 Enter 閱讀；Esc 關閉頁內模式並還原焦點。
  手機以分支／閱讀／預覽切換；長樹與長報告按需呈現。

此模式不會自動寫入瀏覽器資料庫。要跨重整或離線保留狀態，請明確儲存完整存檔。
遇到損壞的研究資料，可繼續匯出其他未受影響的選取；若勾選了錯誤 block，Markdown 會明確報錯，
完整存檔仍可保存供除錯。

## 離線檢視器

```bash
npm run build:chat-explorer
open dist/conversation-explorer.html
```

此 HTML 內嵌共用程式、Markdown renderer、sanitizer、樣式及第三方授權文字，
可直接以 `file://` 開啟，不需架服務或下載 CDN 資源。匯入本腳本的原始 JSON 或新存檔即可使用。
檔案在本機處理；外部圖片顯示成連結，不自動載入。剪貼簿權限不足時提供手動複製與下載。

格式與建置細節見 [離線檢視器文件](../../playgrounds/chat-explorer/README.md)。
第三方套件固定為 Marked 18.0.13、DOMPurify 3.4.15；建置會核對已提交 vendor 檔案的 SHA-256。

## 測試

```bash
npm run test:chatgpt-export
npm run test:chat-explorer
```

測試直接執行實際 userscript 與共用 renderer，涵蓋共用 plan 的多份報告、重複快照、
缺少 ID、研究狀態、分支篩選、widget 損壞時的 JSON 保存，以及 Intelligent UI 的 fallback、
sentinel 轉換與 code block widget（`tests/fixtures/chatgpt-export/intelligent-ui.json`）。
ZIP 由獨立的讀取器核對 central directory、UTF-8 檔名旗標與 CRC；瀏覽器測試會 mock 圖片下載端點，
包括單張失敗時保留原 pointer。
Chromium／Firefox fixture 另外檢查 router state 與 network capture 來源的匯出動作，
讀回下載檔案核對內容。GM shim 測試不代表真實 manager sandbox 或系統剪貼簿已通過驗證。
新模式另測試模式隔離、樹狀存檔往返、多 path 與範圍選取、離線零外部請求、窄螢幕、
鍵盤及 5,000 節點的按需渲染。實際驗證範圍見 [VALIDATION.md](./VALIDATION.md)。

真實分享頁的 smoke test：

```bash
npm run preview -- chatgpt-export-markdown \
  "https://chatgpt.com/share/<id>" --menu "Copy Markdown" --wait 20000
```

`--wait` 不能省：抓資料是 async 的，harness 預設只等 300ms。

Deep Research 的回歸樣本：

```bash
npm run preview -- chatgpt-export-markdown \
  "https://chatgpt.com/share/6a8fb589-9e78-83ec-af2e-ac24d3aeefec" \
  --menu "Copy Markdown" --wait 30000
```

多次研究共用 plan 的回歸樣本：

```bash
npm run preview -- chatgpt-export-markdown \
  "https://chatgpt.com/share/6aa7981a-5b34-83ee-b1cc-1b0b3fc0b91b" \
  --menu "Copy Markdown" --wait 30000
```

預設輸出應有 4 個區塊：初次提問 →〈PRL（Peararl / Pearl）挖礦恢復與獲利性深度研究〉
→ TL;DR 追問 →〈執行摘要〉。兩份報告與第一份報告的引用都應保留。
