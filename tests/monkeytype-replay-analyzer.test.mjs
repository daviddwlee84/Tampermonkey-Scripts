import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const script = fileURLToPath(new URL('../userscripts/monkeytype-replay-analyzer/monkeytype-replay-analyzer.user.js', import.meta.url));

test('結果資料延遲出現、下一輪重掛、手動匯入', async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage();
    await page.setContent('<main></main>');
    await page.evaluate(() => {
      window.GM_registerMenuCommand = (_, open) => { window.openImport = open; };
      window.lastEventLog = () => window.replay;
    });
    await page.addScriptTag({ path: script });
    const panel = page.locator('#result section');
    assert.equal(await panel.count(), 0);
    await page.evaluate(() => { document.querySelector('main').innerHTML = '<div id="result"></div>'; });
    await panel.getByText(/尚未取得/).waitFor();
    const log = {
      version: 1, context: { targetWords: ['go ', 'at '] },
      events: ['g', 'o', ' ', 'a'].map((char, i) => ({
        type: 'input', testMs: [0, 100, 220, 450][i],
        data: { inputType: 'insertText', correct: true, data: char, wordIndex: i === 3 ? 1 : 0,
          inputValue: ['g', 'go', 'go ', 'a'][i], commitsWord: i === 2 },
      })),
    };
    await page.evaluate(log => { window.replay = log; }, log);
    await panel.getByText(/go → at　230 ms/).waitFor();
    await page.evaluate(() => { document.getElementById('result').remove(); window.replay = null; });
    assert.equal(await panel.count(), 0);
    log.events.pop();
    await page.evaluate(log => {
      window.replay = log;
      document.querySelector('main').innerHTML = '<div id="result"></div>';
    }, log);
    await panel.getByText(/3\/3/).waitFor();
    assert.equal(await panel.count(), 1);
    assert.doesNotMatch(await panel.textContent(), /230 ms/);
    await page.evaluate(() => window.openImport());
    await page.locator('textarea').fill(JSON.stringify(log));
    await page.getByRole('button', { name: '分析', exact: true }).click();
    assert.match(await page.locator('dialog pre').textContent(), /3\/3/);
  } finally {
    await browser.close();
  }
});
