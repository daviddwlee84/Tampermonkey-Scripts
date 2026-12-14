# ChatGPT Export Dots 匯出

**Status**: needs evaluation
**Effort**: M
**Related**: [TODO](../TODO.md) · [ChatGPT Export Markdown](../userscripts/chatgpt-export-markdown/)

## 背景與決定

2026-12-14：使用者在 Dots 頁面（`https://chatgpt.com/dots/...`）看到兩顆 Export MD 按鈕，
其中一顆畫在 dot avatar 的同源 iframe 裡；按下匯出得到「抓不到對話資料」。

v1.5.2 的處置：加上 `@noframes` 與 top-frame 檢查，並在 `/dots/` 路由隱藏浮動按鈕。
真正支援 Dots 匯出延後，因為 Dots 沒有 `/c/<id>` 這種對話邊界，範圍定義與資料來源都還不清楚。

## 已知邊界

- 腳本的 `currentIds()` 只認 `/c/<id>` 與 `/share/<id>`；Dots 路由兩者都沒有，四層 fallback 全部落空。
- Dots 是沒有 session 切分的長期串，「一段對話」的起訖沒有自然定義。
- 尚未觀察 Dots 讀取訊息用的 API、回應格式、是否分頁，也不知道它是否沿用 conversation `mapping` 結構。
- 目前判斷 avatar 是同源 iframe，依據是截圖中按鈕被擠在窄框裡；尚未在真實頁面的 DevTools 確認。

## 範圍方案

| 方案                                    | 好處                          | 代價與待確認                           |
| --------------------------------------- | ----------------------------- | -------------------------------------- |
| 最近 N 則                               | 實作簡單，適合 Agent Handoff  | N 的預設值；需要知道 API 是否分頁      |
| 時間區間（例如今天、最近 7 天）         | 符合長期串的使用方式          | 需要每則訊息有可靠的時間戳             |
| 在「瀏覽／選取」裡手動勾選              | 範圍最精確，沿用現有 explorer | 長串在 explorer 的效能；需要能分批載入 |
| 依 Dots 內部任務／thread 切分（若存在） | 語意最自然                    | 取決於 API 是否提供這種結構            |

## 下一次接續步驟

1. 在登入的 Dots 頁面開 DevTools Network，記錄讀取訊息的 endpoint、回應結構、分頁參數，並確認 avatar 是否為同源 iframe。
2. 判斷回應能否轉成 `ChatGPTAdapter` 現有的 conversation 形狀；不行的話評估獨立 adapter。
3. 依資料是否有時間戳與分頁，從上表選定預設範圍；再決定在 `/dots/` 重新顯示按鈕。
4. 用匿名化的回應樣本建立 fixture 測試，避免把個人訊息放進 repo。
