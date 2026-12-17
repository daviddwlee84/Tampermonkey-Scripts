// ==UserScript==
// @name         Monkeytype Replay Analyzer
// @namespace    https://github.com/daviddwlee84/Tampermonkey-Scripts
// @version      0.2.0
// @description  在每輪成績下方顯示換詞停頓、輸入節奏與錯詞回刪分析
// @author       Da-Wei Lee
// @license      MIT
// @match        https://monkeytype.com/*
// @icon         data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9ImhzbCgyOTIgNjIlIDQ2JSkiLz48dGV4dCB4PSIzMiIgeT0iMzMiIGZpbGw9IiNmZmYiIGZvbnQtZmFtaWx5PSJIZWx2ZXRpY2EsQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIyNyIgZm9udC13ZWlnaHQ9IjcwMCIgdGV4dC1hbmNob3I9Im1pZGRsZSIgZG9taW5hbnQtYmFzZWxpbmU9ImNlbnRyYWwiPk1SPC90ZXh0Pjwvc3ZnPg==
// @run-at       document-idle
// @grant        unsafeWindow
// @grant        GM_registerMenuCommand
// @updateURL    https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/userscripts/monkeytype-replay-analyzer/monkeytype-replay-analyzer.user.js
// @downloadURL  https://raw.githubusercontent.com/daviddwlee84/Tampermonkey-Scripts/main/userscripts/monkeytype-replay-analyzer/monkeytype-replay-analyzer.user.js
// ==/UserScript==
(() => {
  'use strict';

  function median(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function analyze(replay) {
    const words = replay?.context?.targetWords;
    if (replay?.version !== 1 || !Array.isArray(replay.events) || !Array.isArray(words)) {
      throw Error('需要包含 events 與 context.targetWords 的 v1 replay。');
    }
    if (replay.events.some(e => e.type === 'composition' || e.data?.automatic)) {
      throw Error('此輪含有組字或自動輸入事件，無法可靠拆解逐鍵節奏。');
    }
    const inputs = replay.events.filter(e => e.type === 'input');
    if (!inputs.length) throw Error('找不到 input 事件。');
    const edits = new Set();
    const paths = new Map();
    const groups = new Map();
    const boundaries = [];
    let typed = 0, correct = 0, deletes = 0;
    for (const [index, event] of inputs.entries()) {
      const d = event.data;
      if (!Number.isFinite(event.testMs) || (index && event.testMs < inputs[index-1].testMs)
          || typeof words[d?.wordIndex] !== 'string' || typeof d.inputValue !== 'string') {
        throw Error('輸入事件不完整或時間未排序。');
      }
      if (d.inputType === 'deleteContentBackward') {
        edits.add(d.wordIndex);
        deletes++;
      } else if (d.inputType === 'insertText' && typeof d.correct === 'boolean'
                 && typeof d.data === 'string' && [...d.data].length === 1) {
        typed++;
        if (d.correct) correct++;
        else edits.add(d.wordIndex);
      } else throw Error('此版本僅分析逐字輸入與單次向後刪除。');
      if (!paths.has(d.wordIndex)) paths.set(d.wordIndex, []);
      paths.get(d.wordIndex).push(d.inputValue);
    }
    for (let i = 1; i < inputs.length; i++) {
      const prev = inputs[i-1], curr = inputs[i];
      const a = prev.data, b = curr.data;
      if (edits.has(b.wordIndex)) continue;
      if (a.wordIndex !== b.wordIndex && !(a.commitsWord && b.wordIndex === a.wordIndex + 1)) continue;
      const ms = curr.testMs - prev.testMs;
      let label = '詞內';
      if (a.commitsWord && a.wordIndex !== b.wordIndex) {
        label = '空白 → 下一詞首字';
        boundaries.push([ms, words[a.wordIndex].trim(), words[b.wordIndex].trim()]);
      } else if (b.commitsWord) label = '詞尾 → 空白';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(ms);
    }
    const lines = [
      '輸入正確 ' + correct + '/' + typed + (typed ? '（' + (100*correct/typed).toFixed(2) + '%）' : ''),
      '向後刪除 ' + deletes + ' 次',
      '', '相鄰 input 間隔（排除目的詞曾錯打或刪除的區間）'
    ];
    for (const [label, values] of groups) {
      lines.push(label + '：中位 ' + median(values).toFixed(1) + ' ms，n=' + values.length);
    }
    lines.push('', '最慢的換詞');
    for (const [ms, from, to] of boundaries.sort((a,b) => b[0]-a[0]).slice(0,5)) {
      lines.push(from + ' → ' + to + '　' + ms.toFixed(0) + ' ms');
    }
    lines.push('', '錯打或刪除的詞（逐步內容，含空詞）');
    if (!edits.size) lines.push('無');
    for (const id of edits) {
      lines.push('#' + (id+1) + ' ' + words[id].trim() + '：' +
        paths.get(id).map(s => s.replaceAll(' ', '␠') || '∅').join(' → '));
    }
    return lines.join('\n');
  }

  // 與站上的 Copy last event log 指令讀取同一份已結算資料。
  const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  let lastTarget, lastLog, lastPanel;

  function refreshResult() {
    const target = document.querySelector('#result');
    if (!target || !target.getClientRects().length) {
      lastPanel?.remove();
      lastTarget = lastLog = lastPanel = undefined;
      return;
    }
    let log;
    try {
      log = page.lastEventLog?.();
    } catch {
      // 網站介面更動時仍可使用選單手動匯入。
    }
    if (target === lastTarget && log === lastLog && lastPanel?.parentNode === target) return;
    lastPanel?.remove();
    const panel = document.createElement('section');
    panel.setAttribute('aria-label', '本輪打字分析');
    panel.style.cssText = 'margin-block:1rem;text-align:start;color:var(--text-color,inherit)';
    const title = document.createElement('strong');
    title.textContent = '本輪打字分析';
    const output = document.createElement('pre');
    output.style.cssText = 'font:inherit;white-space:pre-wrap;overflow-wrap:anywhere;margin:.5em 0';
    try {
      output.textContent = log ? analyze(log) : '尚未取得本輪 replay。可從腳本選單手動匯入。';
    } catch (error) {
      output.textContent = '無法分析本輪：' + error.message;
    }
    panel.append(title, output);
    target.append(panel);
    lastTarget = target;
    lastLog = log;
    lastPanel = panel;
  }

  // 每半秒只檢查結果容器。避免逐鍵監聽，並涵蓋 SPA 重掛與延遲公布 replay。
  refreshResult();
  setInterval(refreshResult, 500);

  GM_registerMenuCommand('分析 Monkeytype replay', () => {
    const panel = document.createElement('dialog');
    const field = document.createElement('textarea');
    const output = document.createElement('pre');
    field.placeholder = '貼入從 Monkeytype 複製的 replay JSON';
    field.setAttribute('aria-label', field.placeholder);
    field.style.cssText = 'display:block;width:100%;height:7em;box-sizing:border-box;margin-bottom:1em';
    panel.style.cssText = 'margin:auto;padding:1.5em;width:min(44em,90vw);max-height:85vh;overflow:auto;background:#202427;color:#eee';
    panel.setAttribute('aria-label', 'Monkeytype replay 分析');
    output.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;color:inherit';
    const run = document.createElement('button');
    run.textContent = '分析';
    run.onclick = () => {
      try { output.textContent = analyze(JSON.parse(field.value)); }
      catch (err) { output.textContent = '無法分析：' + err.message; }
    };
    const close = document.createElement('button');
    close.textContent = '關閉';
    close.onclick = () => panel.close();
    panel.onclose = () => panel.remove();
    panel.append(field, run, close, output);
    document.body.append(panel);
    panel.showModal();
    field.focus();
  });
})();
