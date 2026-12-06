// Dinamik alan testi (plan > D, adım 4: kapsam zinciri ve filtre).
// Sayfanın "Haberler" bölümü (section#news) her açılışta farklı sayıda link gösterir; altındaki
// "Hakkında" linki kimliksizdir ("a" türü), sırası haber sayısına bağlıdır.
// 1) Kayıt: node'un elementleri kapsam zincirini taşır (scopes). Bölüm node'a dinamik alan olarak
//    işaretlenir (SET_REGIONS; arayüzü 5. adımda). Hakkında'ya tıklanır: hedefin sırası alanın dışındaki
//    linklerle hesaplanır (outside).
// 2) Aynı sayfa başka haber sayısıyla: aynı node bulunur (soru gelir, aday o node).
// 3) Panelde oynatma başka haber sayısıyla: başlangıç ekranı tutar, Hakkında bulunur (sıra kaymaz), geçer.
// 4) Runner başka haber sayısıyla: geçer (alanlar dışa aktarılan modelde).
// 5) Graph geneli alan da aynı işi görür; alan yokken davranış eskisi gibidir (farklı sayı = yeni node).
// Kullanım: node tests/e2e/dynamic-region.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { chromium, REPO, EXT, CHROME, outDir, skipCleanup } = require('./env');
const OUT = outDir('dynamic-region');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let news = 3; // haber linki sayısı (sayfanın her açılışında bu kadar)
const PAGE = () => `<!doctype html><html><head><title>Ana sayfa</title></head><body>
<h1>Ana sayfa</h1>
<button type="button">Ara</button>
<section id="news"><h2>Haberler</h2>
${Array.from({ length: news }, (_, i) => `  <p><a href="/news/${i + 1}">Haber ${i + 1}</a></p>`).join('\n')}
</section>
<div><a href="/about">Hakkında</a></div>
</body></html>`;
const ABOUT = '<!doctype html><html><head><title>Hakkında</title></head><body><h1>Hakkında</h1><a href="/">Ana sayfa</a></body></html>';
const NEWS = '<!doctype html><html><head><title>Haber</title></head><body><h1>Haber</h1><a href="/">Ana sayfa</a></body></html>';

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
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-dynamic-')), {
    executablePath: CHROME, headless: true, viewport: null, ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1200,900'],
  });
  let model = null;
  let edgeId = null;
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
    // Node oluşturur; aynı node sorusu gelirse cevaplamaz (state'i döner).
    const capture = async () => {
      await sleep(700);
      await page.bringToFront();
      await send({ type: 'CREATE_NODE', tabId: tab.id, windowId: tab.windowId });
      return getState();
    };
    const recordScopes = () => panel.evaluate(() => chrome.storage.local.get('recordScopes').then((r) => r.recordScopes));

    // ---- 1) Kayıt ----
    let s = await capture();
    const home = s.nodes[0];
    const links = home?.elements.find((e) => e.key === 'a');
    check('node: "a" türünde 4 link (3 haber + Hakkında)', links?.count === 4, JSON.stringify(links));
    check('node: haber linkleri kapsam zinciriyle (section#news: 3)', JSON.stringify(links?.scopes) === '[{"chain":["section#news"],"count":3}]', JSON.stringify(links?.scopes));
    check('node: kapsamsız element scopes taşımaz (Ara)', !('scopes' in (home?.elements.find((e) => e.key === 'button:Ara') ?? { scopes: 1 })), JSON.stringify(home?.elements));

    await send({ type: 'SET_REGIONS', nodeId: home.id, regions: ['section#news'] });
    s = await getState();
    check('alan node\'a yazıldı', JSON.stringify(s.nodes[0].regions) === '["section#news"]', JSON.stringify(s.nodes[0].regions));
    check('kayıtta geçerli alanlar storage\'da (recordScopes)', JSON.stringify(await recordScopes()) === '["section#news"]');
    await sleep(500); // content.js alanları alsın

    await page.bringToFront();
    await page.click('text=Hakkında');
    await page.waitForURL(/\/about/);
    s = await capture();
    if (s.pending) {
      await send({ type: 'RESOLVE', targetId: null });
      s = await getState();
    }
    const edge = s.edges[0];
    edgeId = edge?.id;
    const click = edge?.actions.find((a) => a.type === 'click');
    check('kayıt: 2 node, 1 edge', s.nodes.length === 2 && s.edges.length === 1, `${s.nodes.length} node, ${s.edges.length} edge`);
    check('hedef: "a" #1, alanın dışında sayıldı (outside)', click?.target?.key === 'a' && click.target.index === 1 && JSON.stringify(click.target.outside) === '["section#news"]', JSON.stringify(click?.target));
    const targetLocator = click?.locators?.find((l) => l.kind === 'target');
    check('tür + sıra locator\'ı da alanın dışında, tekil', targetLocator?.value.index === 1 && targetLocator.matches === 1, JSON.stringify(targetLocator));
    check('Hakkında\'nın kapsamı yok, alan yalnızca ana sayfanın node\'unda', JSON.stringify(await recordScopes()) === '[]', JSON.stringify(await recordScopes()));

    // ---- 2) Aynı sayfa, 5 haber: aynı node ----
    news = 5;
    await page.goto(base);
    s = await capture();
    check('5 haberle aynı node bulundu (soru, aday ana sayfa)', s.pending?.candidateIds?.includes(home.id), JSON.stringify(s.pending?.candidateIds ?? null));
    await send({ type: 'RESOLVE', targetId: home.id });
    s = await getState();
    check('yeni node açılmadı', s.nodes.length === 2, `${s.nodes.length} node`);

    // ---- 3) Panelde oynatma, 6 haber ----
    news = 6;
    await panel.evaluate(async (id) => {
      document.getElementById('scenario').open = true;
      await createScenario({ name: 'Dinamik', planner: { engine: 'manual' }, runs: [[id]] });
      scenarioRun = 0;
      renderScenario();
      document.getElementById('replay-slow').checked = false;
    }, edgeId);
    await page.goto(base);
    await page.bringToFront();
    await sleep(800);
    await panel.evaluate(() => { replayResult = null; document.getElementById('btn-replay').click(); });
    await skipCleanup(panel);
    await sleep(800);
    // Kart, bekleyen aksiyonlar (sayfaya gidiş) yüzünden yine açılabilir; başlangıç farkı yazmamalı
    // (replay.test.js'teki kontrol gibi).
    const card = await panel.evaluate(() => (document.getElementById('replay-check').hidden ? null
      : document.getElementById('replay-check-text').textContent + ' ' + document.getElementById('replay-check-reasons').textContent));
    check('oynatma: başlangıç ekranı tuttu (kartta fark yok)', card === null || !/beklenen|aynı değil|adresinde değil/.test(card), String(card));
    if (card !== null) await panel.evaluate(() => document.getElementById('btn-replay-anyway').click());
    await panel.waitForFunction(() => replayResult && !replay, null, { timeout: 60000 });
    const result = await panel.evaluate(() => ({ status: replayResult.status, steps: replayResult.steps.map((x) => ({ status: x.status, error: x.error ?? null, warnings: x.warnings })) }));
    check('oynatma: geçti (Hakkında bulundu, sıra kaymadı)', result.status === 'passed', JSON.stringify(result.steps));
    check('oynatma: yedek locator uyarısı yok', result.steps.every((x) => !x.warnings.some((w) => /ile bulundu/.test(w))), JSON.stringify(result.steps));
    check('oynatma: Hakkında sayfasında', new URL(page.url()).pathname === '/about', page.url());
    model = await panel.evaluate(() => graphWalkerModel());
    const vertex = model.models[0].vertices.find((v) => v.id === home.id);
    check('dışa aktarım: node\'un alanları vertex\'te', JSON.stringify(vertex?.properties.regions) === '["section#news"]', JSON.stringify(vertex?.properties.regions));

    // ---- 5) Graph geneli alan; alan yokken eski davranış ----
    await send({ type: 'SET_REGIONS', nodeId: home.id, regions: [] });
    await send({ type: 'SET_REGIONS', nodeId: null, regions: ['section#news'] });
    s = await getState();
    check('graph geneli alan yazıldı, node\'unki kalktı', JSON.stringify(s.regions) === '["section#news"]' && !s.nodes.find((n) => n.id === home.id).regions, JSON.stringify({ graph: s.regions }));
    news = 2;
    await page.goto(base);
    s = await capture();
    check('graph geneli alanla 2 haberde de aynı node', s.pending?.candidateIds?.includes(home.id), JSON.stringify(s.pending?.candidateIds ?? null));
    await send({ type: 'RESOLVE', targetId: home.id });
    await send({ type: 'SET_REGIONS', nodeId: null, regions: [] });
    news = 4;
    await page.goto(base);
    s = await capture();
    check('alan yokken 4 haber başka state (eski davranış)', !s.pending?.candidateIds?.includes(home.id), JSON.stringify({ pending: s.pending?.candidateIds ?? null, nodes: s.nodes.length }));

    check('konsolda hata yok', errors.length === 0, errors.join(' | '));
  } finally {
    await ctx.close();
  }

  // ---- 4) Runner, 4 haber ----
  if (model) {
    news = 4;
    const file = path.join(OUT, 'dynamic.json');
    fs.writeFileSync(file, JSON.stringify(model, null, 2));
    console.log(`\n=== runner (${edgeId})`);
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(REPO, 'runner', 'run.js'), file, '--path', edgeId, '--out', path.join(OUT, 'run')], { stdio: 'inherit' });
      child.on('exit', resolve);
    });
    check('runner: 4 haberle geçti (başlangıç ve hedef alanla karşılaştırıldı)', code === 0, `çıkış kodu ${code}`);
  }
  server.close();
  console.log(failures ? `\n${failures} kontrol başarısız` : '\nTüm kontroller geçti');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
