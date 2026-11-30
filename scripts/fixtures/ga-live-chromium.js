// Oráculo da fixture ga-live-chromium.json (rodada 5 do #228): roda cada caso numa página https://guifav.dev/...
// (com o caso no <body>) e marca se o Chromium executou o gtag.js de G-K7Y87QNCX8.
// Uso: CHROME=<chrome-headless-shell> NODE_PATH=<node_modules com playwright-core> \
//      node scripts/fixtures/ga-live-chromium.js <entrada.json> <saida.json>
// A entrada é uma lista de {name, html}; a saída, {name, runs}. A fixture junta as duas.
const { chromium } = require('playwright-core');
const fs = require('fs');
const cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
(async () => {
  const exe = process.env.CHROME;
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const ctx = await browser.newContext();
  await ctx.route('**/*', async (route) => {
    const u = route.request().url();
    const m = u.match(/^https:\/\/guifav\.dev\/oraculo\/(\d+)$/);
    if (m) {
      const i = Number(m[1]);
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!DOCTYPE html><html><head></head><body>' + cases[i].html + '</body></html>' });
    }
    if (u === 'https://www.googletagmanager.com/gtag/js?id=G-K7Y87QNCX8') {
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: 'window.__ga=(window.__ga||0)+1;' });
    }
    return route.fulfill({ status: 204, body: '' });
  });
  const out = [];
  for (let i = 0; i < cases.length; i++) {
    const page = await ctx.newPage();
    await page.goto('https://guifav.dev/oraculo/' + i, { waitUntil: 'load' });
    await page.waitForTimeout(150);
    const n = await page.evaluate(() => window.__ga || 0);
    out.push({ name: cases[i].name, runs: n > 0 });
    await page.close();
  }
  fs.writeFileSync(process.argv[3], JSON.stringify(out));
  await browser.close();
})();
