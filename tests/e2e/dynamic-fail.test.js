// Koşu düşünce dinamik alan önerisi testi (plan > E, adım 6).
// Ana sayfanın "Haberler" bölümü (section#news) her açılışta farklı sayıda link gösterir. Kayıt alan
// işaretlenmeden yapılır: Ana sayfa (A) → Hakkında (B) → Ana sayfa (A), bir de A → Haber 3.
// 1) Panelde oynatma, 5 haber: B → A doğrulaması düşer, fark section#news içinde: soru gelir (a 3 → 5).
//    "Dinamik yap ve doğrula": alan A'ya yazılır, doğrulama tekrarlanır, koşu geçer.
// 2) 6 haber: soru gelmeden geçer (alan artık A'da).
// 3) Alan kaldırılır, 2 haber: soru gelir, "Hayır": adım düşer, sonuçta öneri satırı.
// 4) Runner, 4 haber (alansız model): düşer, çıktıda öneri.
// 5) Element bulunamayınca (Haber 3, 2 haber varken) sorudaki not: elementin alanında sayılar değişti.
// Kullanım: node tests/e2e/dynamic-fail.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { chromium, REPO, EXT, CHROME, outDir, skipCleanup } = require('./env');
const OUT = outDir('dynamic-fail');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let news = 3;
const PAGE = () => `<!doctype html><html><head><title>Ana sayfa</title></head><body>
<h1>Ana sayfa</h1>
<button type="button" onclick="location.href='/about'">Hakkında</button>
<section id="news"><h2>Haberler</h2>
${Array.from({ length: news }, (_, i) => `  <p><a href="/news/${i + 1}">Haber ${i + 1}</a></p>`).join('\n')}
</section>
</body></html>`;
const ABOUT = '<!doctype html><html><head><title>Hakkında</title></head><body><h1>Hakkında</h1><a href="/">Ana sayfa</a></body></html>';
const NEWS = '<!doctype html><html><head><title>Haber</title></head><body><h1>Haber</h1><p>Haber metni</p></body></html>';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

(async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(req.url.startsWith('/about') ? ABOUT : req.url.startsWith('/news') ? NEWS : PAGE());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-dynamic-fail-')), {
    executablePath: CHROME, headless: true, viewport: null, ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1200,900'],
  });
  let model = null;
  let path12 = null;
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
    // Node oluşturur; "aynı node mu?" sorusu gelirse target ile cevaplar (null: yeni node).
    const capture = async (target = null) => {
      await sleep(700);
      await page.bringToFront();
      await send({ type: 'CREATE_NODE', tabId: tab.id, windowId: tab.windowId });
      let s = await getState();
      if (s.pending) {
        await send({ type: 'RESOLVE', targetId: target });
        s = await getState();
      }
      return s;
    };
    // Senaryonun run'ıncı koşusunu oynatır; answer(page) soru gelince çağrılır.
    const play = async (run, answer = null) => {
      await panel.evaluate((i) => { scenarioRun = i; renderScenario(); }, run);
      await page.goto(base);
      await page.bringToFront();
      await sleep(800);
      await panel.evaluate(() => { replayResult = null; document.getElementById('btn-replay').click(); });
      await skipCleanup(panel);
      await sleep(800);
      if (await panel.evaluate(() => !document.getElementById('replay-check').hidden)) await panel.evaluate(() => document.getElementById('btn-replay-anyway').click());
      const asked = answer ? await answer() : null;
      await panel.waitForFunction(() => replayResult && !replay, null, { timeout: 60000 });
      const result = await panel.evaluate(() => ({
        status: replayResult.status, regions: replayResult.regions,
        steps: replayResult.steps.map((x) => ({ status: x.status, error: x.error ?? null, warnings: x.warnings })),
        diff: document.getElementById('replay-diff').textContent,
        message: document.getElementById('message')?.textContent ?? '',
        regionHidden: document.getElementById('replay-region').hidden,
      }));
      return { asked, result, summary: JSON.stringify(result.steps) };
    };
    const regionCard = async () => {
      // Doğrulama REPLAY_TIMEOUT_MS (10 sn) tekrarlanır, sonra soru gelir.
      await panel.waitForFunction(() => !document.getElementById('replay-region').hidden, null, { timeout: 30000 });
      return panel.evaluate(() => ({
        text: document.getElementById('replay-region-text').textContent,
        node: document.getElementById('replay-region-node').textContent,
        nodeChecked: document.querySelector('input[name="replay-region-where"][value="node"]').checked,
      }));
    };

    // ---- Kayıt (3 haber, alan yok) ----
    let s = await capture();
    const home = s.nodes[0];
    await page.click('text=Hakkında');
    await page.waitForURL(/\/about/);
    s = await capture();
    await page.click('text=Ana sayfa');
    await page.waitForURL((u) => new URL(u).pathname === '/');
    s = await capture(home.id);
    await page.click('text=Haber 3');
    await page.waitForURL(/\/news\/3/);
    s = await capture();
    const [e1, e2, e3] = s.edges.map((e) => e.id);
    check('kayıt: 3 node, 3 edge, alan yok', s.nodes.length === 3 && s.edges.length === 3 && !s.regions.length && !home.regions, `${s.nodes.length} node, ${s.edges.length} edge`);
    await panel.evaluate(async (runs) => {
      document.getElementById('scenario').open = true;
      await createScenario({ name: 'Dinamik koşu', planner: { engine: 'manual' }, runs });
      document.getElementById('replay-slow').checked = false;
    }, [[e1, e2], [e3]]);

    // ---- 1) 5 haber: soru, Dinamik yap ----
    news = 5;
    let r = await play(0, async () => {
      const card = await regionCard();
      await panel.evaluate(() => document.getElementById('btn-replay-region-yes').click());
      return card;
    });
    check('soru: fark section#news içinde (a 3 → 5)', r.asked?.text.includes('"section#news"') && r.asked.text.includes('a 3 → 5'), r.asked?.text);
    check('soru: varsayılan yalnızca bu node (Ana sayfa)', r.asked?.nodeChecked && r.asked.node.includes(home.name), JSON.stringify(r.asked));
    check('koşu geçti (alan düşülerek doğrulandı)', r.result.status === 'passed', r.summary);
    check('adıma uyarı: alan eklendi', r.result.steps[1]?.warnings.some((w) => w.includes('Dinamik alan eklendi')), r.summary);
    check('sonuç: eklenen alan', JSON.stringify(r.result.regions) === JSON.stringify([{ nodeId: home.id, scopes: ['section#news'] }]), JSON.stringify(r.result.regions));
    check('mesaj: ana graph\'a yazıldı, kopya yenilendi', r.result.message.includes('section#news') && r.result.message.includes('kopyası yenilendi'), r.result.message);
    s = await getState();
    check('alan ana graph\'ta A\'nın', JSON.stringify(s.nodes.find((n) => n.id === home.id).regions) === '["section#news"]' && !s.regions.length);

    // ---- 2) 6 haber: soru yok ----
    news = 6;
    r = await play(0);
    check('6 haberle soru gelmeden geçti', r.result.status === 'passed' && !r.result.steps.some((x) => x.warnings.some((w) => w.includes('Dinamik alan'))), r.summary);

    // ---- 3) Alan kaldırılır; 2 haber: Hayır ----
    await send({ type: 'SET_REGIONS', nodeId: home.id, regions: [] });
    await panel.evaluate(() => persistScenario({ copy: true }));
    news = 2;
    r = await play(0, async () => {
      const card = await regionCard();
      await panel.evaluate(() => document.getElementById('btn-replay-region-no').click());
      return card;
    });
    check('soru: a 3 → 2', r.asked?.text.includes('a 3 → 2'), r.asked?.text);
    check('Hayır: adım düştü', r.result.status === 'failed' && r.result.steps[1]?.status === 'failed', r.summary);
    check('sonuçta öneri satırı', r.result.diff.includes('Öneri:') && r.result.diff.includes('section#news'), r.result.diff);
    check('kart kapandı', r.result.regionHidden);
    s = await getState();
    check('Hayır: alan eklenmedi', !s.nodes.find((n) => n.id === home.id).regions && !s.regions.length);

    // ---- 5) Element bulunamadı: sorudaki not ----
    news = 2;
    r = await play(1, async () => {
      await panel.waitForFunction(() => !document.getElementById('replay-ask').hidden, null, { timeout: 30000 });
      const note = await panel.evaluate(() => ({ hidden: document.getElementById('replay-ask-note').hidden, text: document.getElementById('replay-ask-note').textContent }));
      await panel.evaluate(() => document.getElementById('btn-replay-ask-stop').click());
      return note;
    });
    check('element sorusunda not: alanın sayıları değişti', r.asked && !r.asked.hidden && r.asked.text.includes('section#news') && r.asked.text.includes('a 3 → 2'), JSON.stringify(r.asked));
    check('Durdur: koşu durdu', r.result.status === 'stopped', r.summary);

    model = await panel.evaluate(() => graphWalkerModel());
    path12 = `${e1},${e2}`;
    check('konsolda hata yok', errors.length === 0, errors.join(' | '));
  } finally {
    await ctx.close();
  }

  // ---- 4) Runner, 4 haber, alansız model ----
  if (model) {
    news = 4;
    const file = path.join(OUT, 'dynamic-fail.json');
    fs.writeFileSync(file, JSON.stringify(model, null, 2));
    console.log(`\n=== runner (${path12})`);
    let output = '';
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(REPO, 'runner', 'run.js'), file, '--path', path12, '--out', path.join(OUT, 'run')], { stdio: ['ignore', 'pipe', 'inherit'] });
      child.stdout.on('data', (d) => { output += d; process.stdout.write(d); });
      child.on('exit', resolve);
    });
    check('runner: düştü', code === 1, `çıkış kodu ${code}`);
    check('runner: çıktıda öneri (section#news, a 3 → 4)', /Öneri: Fark "section#news" içinde \(a 3 → 4\)/.test(output));
    const report = fs.readFileSync(path.join(OUT, 'run', 'report.html'), 'utf8');
    check('runner: raporda öneri', report.includes('Öneri: Fark &quot;section#news&quot;') || report.includes('Öneri: Fark "section#news"'));
  }
  server.close();
  console.log(failures ? `\n${failures} kontrol başarısız` : '\nTüm kontroller geçti');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
