// Oynatmada soru testi (plan > C, adım 3a).
// Hiçbir locator elementi bulamayınca panel sorar; seçilen elementin locator'ları aksiyona yazılır ve koşu
// kaldığı yerden sürer (sidepanel/replay.js > askElement, background.js > setLocators).
// 1) Kayıt (v1): kullanıcı adı yazılınca "Login" butonu (id login-btn) görünür; ona basılınca /home.
// 2) v2: butonun id'si ve yazısı değişti ("signin", "Log in"): hiçbir locator tutmaz. Soru gelir; önerilen
//    aday yeni buton olmalı (aynı ad: "Log in" ~ "Login"). Seçilince koşu geçer; ana graph'taki aksiyonun
//    locator'ları yenidir, kayıttakiler recordedLocators'tadır; senaryonun kopyası da yenilenir.
// 3) v2 yeniden: soru gelmeden geçer (yeni locator'lar tutar).
// 4) v3: buton yok. Soruda aday yoktur; Durdur ile koşu durur.
// 5) Geri al: aksiyon kayıttaki locator'larına döner.
// Kullanım: node tests/e2e/locator-fix.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium, EXT, CHROME, skipCleanup } = require('./env');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let version = 'v1';
const BUTTONS = {
  v1: '<button id="login-btn" class="btn primary" onclick="location.href=\'/home\'">Login</button>',
  v2: '<button id="signin" class="btn primary" onclick="location.href=\'/home\'">Log in</button>',
  v3: '',
};
// Vazgeç butonu aday olmamalı: aynı etiket ve rol (4 puan) eşiğin (5) altında; uzakta, class'ı ve alanı farklı.
const PAGE = () => `<!doctype html><html><head><title>Giriş</title></head><body>
<main>
  <h1>Giriş</h1>
  <form id="login" onsubmit="return false">
    <label for="u">Kullanıcı adı</label> <input id="u" name="user" oninput="document.getElementById('toolbar').hidden = false">
  </form>
  <div id="toolbar" hidden>${BUTTONS[version]}</div>
  <div style="height:400px"></div>
  <button type="button">Vazgeç</button>
</main>
</body></html>`;
const HOME = '<!doctype html><html><head><title>Ana sayfa</title></head><body><h1>Hoş geldin</h1><a href="/">Çık</a></body></html>';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}
const find = (action, kind) => action?.locators?.find((l) => l.kind === kind);
const loginOf = (edge) => edge?.actions.filter((a) => a.type === 'click').at(-1); // son tıklama (öncesinde başlığa tıklama var)

(async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(req.url.startsWith('/home') ? HOME : PAGE());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-locator-fix-')), {
    executablePath: CHROME, headless: true, viewport: null, ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1200,900'],
  });
  try {
    let [sw] = ctx.serviceWorkers();
    sw ??= await ctx.waitForEvent('serviceworker', { timeout: 10000 });
    const page = ctx.pages()[0] ?? await ctx.newPage();
    await page.goto(base);
    await sleep(800);
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${sw.url().split('/')[2]}/sidepanel/panel.html`);
    const errors = [];
    panel.on('pageerror', (e) => errors.push(e.message));
    const send = (m) => panel.evaluate((msg) => chrome.runtime.sendMessage(msg), m);
    const getState = () => panel.evaluate(() => chrome.storage.local.get('activeGraph').then(({ activeGraph }) => chrome.storage.local.get('graph:' + activeGraph)).then((r) => Object.values(r)[0]));
    const tab = await panel.evaluate((url) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.startsWith(url))), base);
    const createNode = async () => {
      await sleep(700);
      await page.bringToFront();
      await send({ type: 'CREATE_NODE', tabId: tab.id, windowId: tab.windowId });
      let s = await getState();
      if (s.pending) { await send({ type: 'RESOLVE', targetId: null }); s = await getState(); }
      return s;
    };
    // Panelde koşuyu başlatır; soru gelirse answer(question) çağrılır (sorunun ekrandaki hali). Döner: sonuç.
    const play = async (answer = null) => {
      await page.goto(base);
      await page.bringToFront();
      await sleep(800);
      await panel.evaluate(() => { replayResult = null; document.getElementById('btn-replay').click(); });
      await skipCleanup(panel);
      await sleep(800);
      if (await panel.evaluate(() => !document.getElementById('replay-check').hidden)) await panel.evaluate(() => document.getElementById('btn-replay-anyway').click());
      let asked = null;
      if (answer) {
        // Element REPLAY_TIMEOUT_MS (10 sn) aranır, sonra soru gelir.
        await panel.waitForFunction(() => !document.getElementById('replay-ask').hidden, null, { timeout: 30000 });
        asked = await panel.evaluate(() => ({
          text: document.getElementById('replay-ask-text').textContent,
          tried: document.getElementById('replay-ask-tried').textContent,
          options: [...document.querySelectorAll('#replay-ask-options li')].map((li) => ({
            name: li.querySelector('.name').textContent, reasons: li.querySelector('small').textContent, checked: li.querySelector('input').checked,
          })),
          canUse: !document.getElementById('btn-replay-ask-use').hidden,
          running: Boolean(replay),
        }));
        await answer(asked);
      }
      await panel.waitForFunction(() => replayResult && !replay, null, { timeout: 60000 });
      const result = await panel.evaluate(() => ({
        status: replayResult.status, fixes: replayResult.fixes,
        steps: replayResult.steps.map((x) => ({ status: x.status, error: x.error ?? null, warnings: x.warnings })),
        message: document.getElementById('message')?.textContent ?? '',
        askHidden: document.getElementById('replay-ask').hidden,
      }));
      return { asked, result, summary: JSON.stringify(result.steps) };
    };

    // ---- 1) Kayıt (v1) ----
    await createNode();
    await page.bringToFront();
    await page.fill('#u', 'emir');
    await page.click('h1'); // alandan çık ('change')
    await sleep(400);
    await page.click('#login-btn');
    await page.waitForURL(/\/home/);
    const s = await createNode();
    check('kayıt: 2 node, 1 edge', s.nodes.length === 2 && s.edges.length === 1, `${s.nodes.length} node, ${s.edges.length} edge`);
    const edgeId = s.edges[0]?.id;
    const recorded = loginOf(s.edges[0]);
    check('kayıt: Login tıklaması id ve yazı locator\'larıyla', find(recorded, 'id')?.value === 'login-btn' && find(recorded, 'text')?.value.text === 'Login', JSON.stringify(recorded?.locators));

    await panel.evaluate(async (ids) => {
      document.getElementById('scenario').open = true;
      await createScenario({ name: 'Locator düzeltme', planner: { engine: 'manual' }, runs: [ids] });
      scenarioRun = 0;
      renderScenario();
      document.getElementById('replay-slow').checked = false;
    }, s.edges.map((e) => e.id));

    // ---- 2) v2: id ve yazı değişti; soru gelir, önerilen aday seçilir ----
    version = 'v2';
    const fixRun = await play(async () => {
      await panel.evaluate(() => document.getElementById('btn-replay-ask-use').click());
    });
    const { asked } = fixRun;
    check('v2: soru geldi, oynatma cevabı bekledi', asked?.running === true, JSON.stringify(asked));
    check('v2: soruda denenen locator\'lar ve eşleşme sayıları', /\bid 0\b/.test(asked?.tried ?? '') && /yazı 0/.test(asked?.tried ?? ''), asked?.tried);
    check('v2: önerilen aday yeni buton, seçili', asked?.options[0]?.name === 'button "Log in" (önerilen)' && asked.options[0].checked, JSON.stringify(asked?.options));
    check('v2: önerinin nedeni "aynı ad"', /aynı ad/.test(asked?.options[0]?.reasons ?? ''), asked?.options[0]?.reasons);
    check('v2: Vazgeç aday değil', !asked?.options.some((o) => /Vazgeç/.test(o.name)), JSON.stringify(asked?.options));
    check('v2: koşu geçti (seçilen elementle sürdü)', fixRun.result.status === 'passed', fixRun.summary);
    check('v2: düzeltme sonuçta', fixRun.result.fixes.length === 1 && fixRun.result.fixes[0].edgeId === edgeId, JSON.stringify(fixRun.result.fixes));
    check('v2: adıma "locator\'ları güncellendi" uyarısı', fixRun.result.steps.flatMap((x) => x.warnings).some((w) => /"[^"]*": element bulunamadı; seçtiğiniz element kullanıldı ve aksiyonun locator'ları güncellendi\./.test(w)), fixRun.summary);
    check('v2: soru kartı kapandı', fixRun.result.askHidden);

    const after = await getState();
    const fixed = loginOf(after.edges.find((e) => e.id === edgeId));
    check('ana graph: yeni locator\'lar (id signin, yazı "Log in")', find(fixed, 'id')?.value === 'signin' && find(fixed, 'text')?.value.text === 'Log in', JSON.stringify(fixed?.locators));
    check('ana graph: kayıttakiler recordedLocators\'ta', fixed?.recordedLocators?.some((l) => l.kind === 'id' && l.value === 'login-btn'), JSON.stringify(fixed?.recordedLocators));
    check('ana graph: tarif yeni elementin', fixed?.profile?.id === 'signin' && fixed?.profile?.name === 'Log in', JSON.stringify(fixed?.profile));
    check('ana graph: target ve selector yeni elementten', fixed?.target?.key !== recorded?.target?.key && /signin/.test(fixed?.selector ?? ''), JSON.stringify({ target: fixed?.target, selector: fixed?.selector }));
    check('ana graph: aksiyonun geri kalanı aynı (zaman, etiket)', fixed?.time === recorded?.time && fixed?.label === recorded?.label, JSON.stringify({ time: fixed?.time, label: fixed?.label }));
    check('geri al listesinde locator değişikliği', after.undo?.at(-1)?.kind === 'locators', JSON.stringify(after.undo?.at(-1)?.kind));
    const copy = await panel.evaluate((id) => scenario.graph.edges.find((e) => e.id === id)?.actions.filter((a) => a.type === 'click').at(-1), edgeId);
    check('senaryonun kopyası yenilendi', find(copy, 'id')?.value === 'signin', JSON.stringify(copy?.locators));
    const stored = (after.scenarios ?? []).flatMap((x) => x.graph?.edges ?? []).find((e) => e.id === edgeId);
    check('kaydedilen senaryo kopyası da yeni', find(loginOf(stored), 'id')?.value === 'signin', JSON.stringify(loginOf(stored)?.locators));

    // ---- 3) v2 yeniden: soru gelmez ----
    const again = await play();
    check('v2 yeniden: soru gelmeden geçti', again.result.status === 'passed' && again.result.fixes.length === 0, again.summary);
    check('v2 yeniden: uyarı yok', again.result.steps.every((x) => !x.warnings.some((w) => /bulunamadı/.test(w))), again.summary);

    // ---- 4) v3: buton yok; aday yok, Durdur ----
    version = 'v3';
    const stopRun = await play(async () => {
      await panel.evaluate(() => document.getElementById('btn-replay-ask-stop').click());
    });
    check('v3: aday yok, "benzeyen bir element yok"', stopRun.asked?.options.length === 0 && /benzeyen bir element yok/.test(stopRun.asked?.text ?? ''), JSON.stringify(stopRun.asked));
    check('v3: "Seçilenle devam et" gizli', stopRun.asked?.canUse === false);
    check('v3: koşu durdu', stopRun.result.status === 'stopped' && stopRun.result.fixes.length === 0, stopRun.summary);

    // ---- 5) Geri al ----
    await send({ type: 'UNDO' });
    const undone = loginOf((await getState()).edges.find((e) => e.id === edgeId));
    check('geri al: kayıttaki locator\'lar döndü', find(undone, 'id')?.value === 'login-btn' && !undone?.recordedLocators, JSON.stringify(undone?.locators));

    check('konsolda hata yok', errors.length === 0, errors.join(' | '));
  } finally {
    await ctx.close();
    server.close();
  }
  console.log(failures ? `\n${failures} kontrol başarısız` : '\nTüm kontroller geçti');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
