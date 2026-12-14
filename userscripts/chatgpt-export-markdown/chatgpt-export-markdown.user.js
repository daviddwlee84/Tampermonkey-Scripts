// ==UserScript==
// @name         ChatGPT Export Markdown
// @namespace    https://github.com/daviddwlee84/Tampermonkey-Scripts
// @version      1.5.2
// @description  把 ChatGPT 對話匯成 Markdown，另提供樹狀選取、Agent Handoff 與可攜 JSON 存檔
// @author       Da-Wei Lee
// @license      MIT
// @match        https://chatgpt.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9ImhzbCgyNzggNjIlIDQ2JSkiLz48dGV4dCB4PSIzMiIgeT0iMzMiIGZpbGw9IiNmZmYiIGZvbnQtZmFtaWx5PSJIZWx2ZXRpY2EsQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIyNyIgZm9udC13ZWlnaHQ9IjcwMCIgdGV4dC1hbmNob3I9Im1pZGRsZSIgZG9taW5hbnQtYmFzZWxpbmU9ImNlbnRyYWwiPkNFPC90ZXh0Pjwvc3ZnPg==
// @run-at       document-start
// @noframes
// @grant        unsafeWindow
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @grant        GM_setValue
// @grant        GM_getValue
// @require      https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/shared/chat-export.js
// @require      https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/shared/export-ui.js
// @require      https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/shared/chatgpt-adapter.js
// @require      https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/shared/conversation-archive.js
// @require      https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/shared/vendor/marked-18.0.13.umd.js
// @require      https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/shared/vendor/dompurify-3.4.15.min.js
// @require      https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/shared/conversation-explorer.js
// @require      https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/shared/zip-store.js
// @updateURL    https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/userscripts/chatgpt-export-markdown/chatgpt-export-markdown.user.js
// @downloadURL  https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/userscripts/chatgpt-export-markdown/chatgpt-export-markdown.user.js
// ==/UserScript==

/* global createExportPanel, downloadBlob, downloadText, filenameFor, ZipStore, renderTranscript, ChatGPTAdapter, ConversationArchive, createConversationExplorer */

/**
 * 把一整段 ChatGPT 對話匯成 Markdown，格式仿 SpecStory 的 chat history
 * （`_**User (ts)**_` / `---` / `_**Assistant (model)**_`），目的是貼給 coding agent。
 *
 * 為什麼不 scrape DOM（這支腳本最重要的設計決定）：
 * ChatGPT 的訊息列表是 virtualized 的。實測一段 44 則的對話，DOM 裡同時只存在 4 個
 * `[data-message-author-role]`。所以常見的「clone DOM → innerText」做法先天就殘缺，
 * 而且 markdown 是從已渲染的 HTML 反推回來的，code fence / 表格都可能失真。
 *
 * 這裡改抓 ChatGPT 自己的對話 JSON —— 裡面是**模型原本吐出的 raw markdown**。
 * 取得順序見 resolveConversation()，四層 fallback。
 *
 * 代價：靠的是 app internals（`__reactRouterContext`）與私有 API，ChatGPT 改版就可能失效。
 * docs/06-sandbox-and-unsafewindow.md 把這列為最脆弱的一層 —— 這裡明知故犯，
 * 因為更穩的那層（DOM）根本拿不到完整資料。壞掉時寧可明白報錯，也不要吐出殘缺的 transcript。
 */
(function () {
  'use strict';

  // chatgpt.com 會把自己同源的頁面塞進 iframe（例如 Dots 頁面的 avatar、本腳本自己的
  // share loader）。沒擋的話每個 frame 都會掛一顆 Export MD，擠在 iframe 的右下角。
  // @noframes 是兩邊 manager 都支援的宣告；這行是保險。
  if (window.top !== window.self) return;

  const VERSION = '1.5.2';
  const NS = 'cgpt-export-md';
  const EXPORTER = `chatgpt-export-markdown v${VERSION}`;
  const LOG_PREFIX = '[chatgpt-export-markdown]';
  const log = (...args) => console.log(LOG_PREFIX, ...args);

  // 有任何 @grant 就會被 sandbox，頁面的全域要走 unsafeWindow 才看得到。
  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  // ---------------------------------------------------------------- 設定

  const SETTINGS_KEYS = ['includeThinking', 'includeTools', 'includeResearchDetails'];
  const settings = {
    includeThinking: false,
    includeTools: false,
    includeResearchDetails: false,
  };

  for (const key of SETTINGS_KEYS) {
    settings[key] = GM_getValue(key, settings[key]) === true;
  }

  function setSetting(key, value) {
    settings[key] = value === true;
    GM_setValue(key, settings[key]);
  }

  // ------------------------------------------------- 來源 1：攔截網站自己的請求

  /** conversation_id -> 對話 JSON。document-start 才來得及攔到。 */
  const captured = new Map();

  function looksLikeConversation(value) {
    return (
      !!value &&
      typeof value === 'object' &&
      !!value.mapping &&
      typeof value.mapping === 'object' &&
      (Array.isArray(value.linear_conversation) || typeof value.current_node === 'string')
    );
  }

  function rememberPayload(payload) {
    const data = looksLikeConversation(payload?.data) ? payload.data : payload;
    if (!looksLikeConversation(data)) return;
    const id = data.conversation_id || data.id;
    captured.set(id || `anonymous-${captured.size}`, data);
    log('captured conversation payload:', id || '(no id)');
  }

  function installNetworkCapture() {
    const originalFetch = pageWin.fetch;
    if (typeof originalFetch !== 'function' || originalFetch.__cgptExportPatched) return;

    const patched = function (...args) {
      const promise = originalFetch.apply(this, args);
      return promise.then((response) => {
        try {
          const input = args[0];
          const url = typeof input === 'string' ? input : input?.url || '';
          // body 只能讀一次，一定要 clone，否則網站自己就讀不到了。
          if (response.ok && /\/backend-api\/(conversation|share)\//.test(url)) {
            response
              .clone()
              .json()
              .then(rememberPayload)
              .catch(() => {});
          }
        } catch {
          /* 攔截失敗不能影響網站本身 */
        }
        return response; // 一定要把原本的 response 還回去
      });
    };
    patched.__cgptExportPatched = true;
    pageWin.fetch = patched;
  }

  // ------------------------------------------- 來源 2：頁面的 React Router state

  /**
   * share 頁把整份對話塞在
   * `__reactRouterContext.state.loaderData['routes/share.$shareId.($action)'].serverResponse.data`。
   * route key 會隨改版變動，所以這裡用「找形狀」而不是 hard-code key。
   */
  function scanForConversation(root, maxDepth = 6) {
    const seen = new Set();
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > maxDepth || seen.has(node)) return null;
      seen.add(node);
      if (looksLikeConversation(node)) return node;
      for (const value of Object.values(node)) {
        const hit = walk(value, depth + 1);
        if (hit) return hit;
      }
      return null;
    };
    return walk(root, 0);
  }

  function fromRouterState(win = pageWin) {
    try {
      const loaderData = win.__reactRouterContext?.state?.loaderData;
      return loaderData ? scanForConversation(loaderData) : null;
    } catch {
      return null;
    }
  }

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** loaderData 是 hydration 過程中才填進去的，剛載入就按按鈕會撲空 —— 給它一點時間。 */
  async function waitForRouterState({ timeout = 3_000, interval = 150 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const state = fromRouterState();
      if (state) return state;
      if (Date.now() >= deadline) return null;
      await delay(interval);
    }
  }

  // ------------------------------------------------------- 來源 3：backend API

  async function authorizationHeader({ signal } = {}) {
    try {
      const session = await fetch('/api/auth/session', { credentials: 'include', signal });
      if (session.ok) {
        const json = await session.json();
        if (json?.accessToken) return `Bearer ${json.accessToken}`;
      }
    } catch {
      /* 未登入或被擋，往下試沒有 token 的請求 */
    }
    return null;
  }

  async function fromBackendApi(convId, shareId, { signal } = {}) {
    const authorization = await authorizationHeader({ signal });

    const paths = [];
    if (convId) paths.push(`/backend-api/conversation/${convId}`);
    if (shareId) paths.push(`/backend-api/share/${shareId}`);

    for (const path of paths) {
      try {
        const headers = { accept: 'application/json' };
        if (authorization) headers.authorization = authorization;
        const res = await fetch(path, { credentials: 'include', headers, signal });
        if (!res.ok) continue;
        const json = await res.json();
        const data = looksLikeConversation(json?.data) ? json.data : json;
        if (looksLikeConversation(data)) return data;
      } catch {
        /* 換下一個 */
      }
    }
    return null;
  }

  // -------------------------------------------------- 來源 4：同源隱藏 iframe

  /**
   * 貼任意 public share URL 用的。chatgpt.com 的 CSP 是 `frame-ancestors 'self' …`，
   * 所以同源 iframe 框得起來，載入後直接讀它的 router state。
   */
  function fromShareIframe(shareId, { timeout = 30_000 } = {}) {
    return new Promise((resolve, reject) => {
      const frame = document.createElement('iframe');
      frame.id = `${NS}-loader`;
      frame.setAttribute('aria-hidden', 'true');
      frame.style.cssText =
        'position:fixed;left:-10000px;top:0;width:1200px;height:900px;opacity:0;pointer-events:none;border:0';
      frame.src = `/share/${shareId}`;

      let poll = 0;
      const timer = setTimeout(() => {
        finish(null, new Error('讀取 share 頁逾時（連結可能已取消公開）'));
      }, timeout);

      function finish(data, error) {
        clearInterval(poll);
        clearTimeout(timer);
        frame.remove();
        if (error) reject(error);
        else resolve(data);
      }

      frame.addEventListener('load', () => {
        poll = setInterval(() => {
          let data = null;
          try {
            data = fromRouterState(frame.contentWindow);
          } catch (err) {
            finish(null, err);
            return;
          }
          // iframe 一移除，裡面的物件就跟著沒了 —— 先深拷貝再收工。
          if (data) finish(JSON.parse(JSON.stringify(data)));
        }, 250);
      });

      document.body.appendChild(frame);
    });
  }

  // ------------------------------------------------------------ 來源總調度

  function currentIds() {
    const chat = location.pathname.match(/\/c\/([0-9a-zA-Z-]+)/);
    const share = location.pathname.match(/^\/share\/([0-9a-zA-Z-]+)/);
    return { convId: chat?.[1] || null, shareId: share?.[1] || null };
  }

  function shareIdFromUrl(input) {
    const match = String(input).match(/\/share\/([0-9a-zA-Z-]+)/);
    return match ? match[1] : null;
  }

  async function resolveConversation(ids) {
    const { convId, shareId } = ids;

    if (convId && captured.has(convId)) {
      return { data: captured.get(convId), source: 'network-capture' };
    }

    if (!shareId || shareId === currentIds().shareId) {
      const state = await waitForRouterState();
      if (state) return { data: state, source: 'router-state' };
    }

    if (convId || shareId) {
      const api = await fromBackendApi(convId, shareId);
      if (api) return { data: api, source: 'backend-api' };
    }

    if (shareId) {
      const framed = await fromShareIframe(shareId).catch((err) => {
        log('iframe fallback failed:', err.message);
        return null;
      });
      if (framed) return { data: framed, source: 'share-iframe' };
    }

    if (!convId && !shareId && captured.size === 1) {
      return { data: [...captured.values()][0], source: 'network-capture' };
    }

    throw new Error('抓不到對話資料。重新整理頁面後再試一次（share 連結請確認仍是公開的）。');
  }

  // ------------------------------------------------------------ 轉成 Markdown

  // ------------------------------------------------------------------ 動作

  async function doExport({ mode, to, ids }) {
    ui.setStatus('讀取對話…');
    try {
      const target = ids || currentIds();
      const { data, source } = await resolveConversation(target);
      const url = target.shareId ? `${location.origin}/share/${target.shareId}` : location.href;

      // 原始 JSON 是除錯／重建分支用的資料，不應受 widget 或 Markdown 解析失敗影響。
      const doc =
        mode === 'json'
          ? { source: 'chatgpt', title: data.title || 'ChatGPT conversation' }
          : ChatGPTAdapter.normalize(data, { url }, settings);
      const text =
        mode === 'json'
          ? JSON.stringify(data, null, 2)
          : renderTranscript(doc, {
              ...settings,
              handoff: mode === 'handoff',
              exporter: EXPORTER,
            });

      if (to === 'clipboard') {
        GM_setClipboard(text, 'text');
        ui.setStatus(`已複製 ${text.length.toLocaleString()} 字（來源：${source}）`);
      } else {
        downloadText(
          filenameFor(doc, mode === 'json' ? 'json' : 'md'),
          text,
          mode === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8'
        );
        ui.setStatus(`已下載（來源：${source}）`);
      }
      log('exported', { mode, to, source, length: text.length });
    } catch (error) {
      ui.setStatus(`失敗：${error.message}`);
      log('export failed:', error);
    }
  }

  // ------------------------------------------------------------ 圖片（ZIP）

  const EXTENSIONS = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
  };

  /** 檔名只留字母、數字與 `._-`：括號、空白會讓 Markdown 的圖片連結斷掉。 */
  function imagePath(asset, index, mime) {
    const ext = EXTENSIONS[mime] || EXTENSIONS[asset.mime] || 'bin';
    const base = (asset.name || asset.fileId)
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
    return `images/${String(index + 1).padStart(2, '0')}-${base || 'image'}.${ext}`;
  }

  /**
   * `sediment://file_…` → 位元組。先跟 backend 換 signed `download_url`，再抓檔案本體；
   * 任何一步失敗都回 null，讓 Markdown 保留原本的 pointer，而不是整包匯出失敗。
   */
  async function fetchAsset(asset, { convId, authorization }) {
    const signal = AbortSignal.timeout(30_000);
    try {
      const headers = { accept: 'application/json' };
      if (authorization) headers.authorization = authorization;
      const query = new URLSearchParams({ ...asset.params, inline: 'false' });
      if (convId && !query.has('shared_conversation_id')) query.set('conversation_id', convId);
      const meta = await fetch(
        `/backend-api/files/download/${encodeURIComponent(asset.fileId)}?${query}`,
        { credentials: 'include', headers, signal }
      );
      if (!meta.ok) throw new Error(`files/download HTTP ${meta.status}`);
      const { download_url: downloadUrl } = await meta.json();
      if (!downloadUrl) throw new Error('files/download 沒有 download_url');
      // signed URL 常在 *.oaiusercontent.com：自帶簽章，跨域帶 cookie 反而會被 CORS 擋
      const sameOrigin = new URL(downloadUrl, location.href).origin === location.origin;
      const file = await fetch(downloadUrl, {
        credentials: sameOrigin ? 'include' : 'omit',
        signal,
      });
      if (!file.ok) throw new Error(`download_url HTTP ${file.status}`);
      const mime = (file.headers.get('content-type') || '').split(';')[0].trim();
      // 200 也可能是登入頁或錯誤 JSON；不是圖片就別存成 .png
      if (mime && !mime.startsWith('image/')) throw new Error(`download_url 回傳 ${mime}`);
      return { bytes: new Uint8Array(await file.arrayBuffer()), mime };
    } catch (error) {
      log('image download failed:', asset.fileId, error.message);
      return null;
    }
  }

  async function doZipExport() {
    // 新加的 @require 若在檔案 push 前就被 manager 抓過（404），manager 會不帶它繼續執行
    if (typeof ZipStore === 'undefined') {
      ui.setStatus(
        '失敗：shared/zip-store.js 沒有載入，請在 manager 對這支腳本「檢查更新」或重新安裝'
      );
      return;
    }
    ui.setStatus('讀取對話…');
    try {
      const target = currentIds();
      const { data, source } = await resolveConversation(target);
      const url = target.shareId ? `${location.origin}/share/${target.shareId}` : location.href;
      const doc = ChatGPTAdapter.normalize(data, { url }, settings);
      let text = renderTranscript(doc, { ...settings, exporter: EXPORTER });

      const assets = ChatGPTAdapter.imageAssets(data, settings);
      const authorization = assets.length ? await authorizationHeader() : null;
      const convId = target.convId || data.conversation_id || null;
      const files = [];
      let failed = 0;
      for (const [index, asset] of assets.entries()) {
        ui.setStatus(`下載圖片 ${index + 1}/${assets.length}…`);
        const file = await fetchAsset(asset, { convId, authorization });
        if (!file) {
          failed++;
          continue;
        }
        const path = imagePath(asset, index, file.mime);
        files.push({ name: path, data: file.bytes });
        text = text.split(`](${asset.pointer})`).join(`](${path})`);
      }

      const filename = filenameFor(doc, 'md');
      downloadBlob(
        filenameFor(doc, 'zip'),
        ZipStore.build([{ name: filename, data: text }, ...files])
      );
      const summary = `${files.length}/${assets.length} 張圖片`;
      ui.setStatus(
        failed
          ? `已下載 ZIP（${summary}，${failed} 張失敗、保留原連結；來源：${source}）`
          : `已下載 ZIP（${summary}；來源：${source}）`
      );
      log('exported zip', { source, images: files.length, failed });
    } catch (error) {
      ui.setStatus(`失敗：${error.message}`);
      log('zip export failed:', error);
    }
  }

  function exportFromShareUrl(raw) {
    const shareId = shareIdFromUrl(raw);
    if (!shareId) {
      ui.setStatus('這不像 share URL（要有 /share/<id>）。');
      return;
    }
    doExport({ mode: 'transcript', to: 'clipboard', ids: { convId: null, shareId } });
  }

  // 瀏覽模式的快照、設定與勾選不回寫 captured / settings，也不改動網站目前的 branch。
  let explorer = null;
  let explorerRoute = null;
  let explorerWatch = null;
  let explorerAbort = null;

  function disposeExplorer() {
    explorerAbort?.abort();
    clearInterval(explorerWatch);
    explorerWatch = null;
    explorer?.destroy();
    explorer = null;
    explorerRoute = null;
  }

  function watchExplorerRoute() {
    clearInterval(explorerWatch);
    explorerWatch = setInterval(() => {
      if (explorerRoute !== location.href) disposeExplorer();
    }, 250);
  }

  async function openExplorer() {
    if (explorer && explorerRoute === location.href) {
      explorer.open();
      watchExplorerRoute();
      return;
    }
    disposeExplorer();
    const route = location.href;
    explorerRoute = route;
    const current = createConversationExplorer({
      copyText: (text) => GM_setClipboard(text, 'text'),
      onClose: () => {
        clearInterval(explorerWatch);
        explorerAbort?.abort();
      },
      onRefresh: async () => {
        explorerAbort?.abort();
        const controller = new AbortController();
        explorerAbort = controller;
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, 10_000);
        const target = currentIds();
        const stillCurrent = () => explorer === current && location.href === route;
        let resolved;
        try {
          // 僅新模式優先更新登入中的對話；一般一鍵匯出的解析順序維持原樣。
          const fresh = target.convId
            ? await fromBackendApi(target.convId, null, { signal: controller.signal })
            : null;
          if (!stillCurrent() || (controller.signal.aborted && !timedOut))
            throw new Error('已取消讀取舊頁面的對話。');
          resolved = fresh
            ? { data: fresh, source: 'backend-api' }
            : await resolveConversation(target);
        } finally {
          clearTimeout(timer);
        }
        if (!stillCurrent() || (controller.signal.aborted && !timedOut))
          throw new Error('已取消讀取舊頁面的對話。');
        return ConversationArchive.fromChatGPT(resolved.data, {
          url: route,
          type: resolved.source,
          options: {
            showTools: settings.includeTools,
            showThinking: settings.includeThinking,
            includeResearchDetails: settings.includeResearchDetails,
          },
        });
      },
    });
    explorer = current;
    current.open();
    watchExplorerRoute();
    await current.refresh();
  }

  const ACTIONS = [
    { label: 'Copy Markdown', run: () => doExport({ mode: 'transcript', to: 'clipboard' }) },
    { label: 'Copy Agent Handoff', run: () => doExport({ mode: 'handoff', to: 'clipboard' }) },
    { label: 'Download .md', run: () => doExport({ mode: 'transcript', to: 'file' }) },
    { label: 'Download .zip (含圖片)', run: () => doZipExport() },
    { label: 'Download .json', run: () => doExport({ mode: 'json', to: 'file' }) },
    { label: '瀏覽／選取…', run: () => openExplorer() },
  ];

  // -------------------------------------------------------------------- UI

  const ui = createExportPanel({
    ns: NS,
    buttonLabel: '⇩ Export MD',
    actions: ACTIONS,
    toggles: [
      {
        label: '含 thinking / reasoning',
        get: () => settings.includeThinking,
        set: (value) => setSetting('includeThinking', value),
      },
      {
        label: '含工具呼叫與搜尋結果',
        get: () => settings.includeTools,
        set: (value) => setSetting('includeTools', value),
      },
      {
        label: '含 Deep Research 計畫／狀態',
        get: () => settings.includeResearchDetails,
        set: (value) => setSetting('includeResearchDetails', value),
      },
    ],
    shareInput: {
      placeholder: '貼上任意 share URL…',
      buttonLabel: 'Copy from share URL',
      onSubmit: exportFromShareUrl,
    },
    storage: { get: (key, fallback) => GM_getValue(key, fallback), set: GM_setValue },
    onStatus: log,
  });

  function registerMenu() {
    for (const action of ACTIONS) {
      // 不要用 accessKey —— 那是 Tampermonkey 限定的。
      GM_registerMenuCommand(action.label, () => {
        ui.openPanel();
        action.run();
      });
    }
    GM_registerMenuCommand('Export from share URL…', () => {
      ui.openPanel();
      const raw = prompt('貼上 ChatGPT share URL：');
      if (raw) exportFromShareUrl(raw);
    });
    GM_registerMenuCommand('Toggle thinking / reasoning', () => {
      setSetting('includeThinking', !settings.includeThinking);
      ui.openPanel();
      ui.setStatus(`thinking / reasoning：${settings.includeThinking ? '含' : '不含'}`);
    });
    GM_registerMenuCommand('Toggle 工具呼叫與搜尋結果', () => {
      setSetting('includeTools', !settings.includeTools);
      ui.openPanel();
      ui.setStatus(`工具呼叫：${settings.includeTools ? '含' : '不含'}`);
    });
    GM_registerMenuCommand('Toggle Deep Research 計畫／狀態', () => {
      setSetting('includeResearchDetails', !settings.includeResearchDetails);
      ui.openPanel();
      ui.setStatus(`Deep Research 計畫／狀態：${settings.includeResearchDetails ? '含' : '不含'}`);
    });
    GM_registerMenuCommand('Reset button position', () => {
      ui.mount();
      ui.resetPosition();
      ui.openPanel();
      ui.setStatus('按鈕已放回右下角');
    });
  }

  // ----------------------------------------------------------------- 啟動

  installNetworkCapture(); // 必須在網站發出請求之前，所以 @run-at document-start
  registerMenu();

  /**
   * Dots（`/dots/...`）沒有 `/c/<id>` 這種 conversation 邊界，也沒有可抓的對話 JSON，
   * 匯出一定失敗；而且 Dots 自己在右下角也有輸入列。所以在這類路由隱藏浮動按鈕。
   * 用隱藏而非移除：export-ui 每次 mount 都會再綁一次 resize listener。
   */
  function isUnsupportedRoute() {
    return /^\/dots(\/|$)/.test(location.pathname);
  }

  function syncUi() {
    ui.mount();
    const root = document.getElementById(`${NS}-root`);
    if (root) root.style.display = isUnsupportedRoute() ? 'none' : '';
  }

  function start() {
    syncUi();

    // SPA 換對話不會 reload，只要確保 UI 還在（抓資料完全不碰 DOM，不需要重建狀態）。
    let lastUrl = location.href;
    new MutationObserver(() => {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      syncUi();
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  // document-start 時 <body>（有時連 <html>）都還沒有，所以 UI 與 observer 等到 DOM 就緒再掛。
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
