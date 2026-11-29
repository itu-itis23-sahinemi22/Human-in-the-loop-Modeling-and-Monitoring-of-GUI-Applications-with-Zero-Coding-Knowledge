// Gizli checkbox testi: bazı siteler (ör. Material for MkDocs: developer.wikimedia.org) arama kutusunun
// ve menünün açık / kapalı durumunu ekranda görünmeyen (display:none) bir checkbox'ta tutar. Checkbox'ı
// sitenin kendi kodu (arama kutusu odaklanınca el.click()) ya da kullanıcının tıkladığı label değiştirir;
// kayıt 'change' olayını 'input' aksiyonu olarak kaydeder (hedefin index'i null). Fare bu elemente
// ulaşamaz; oynatma onu kayıttaki durumdaysa geçer, değilse sayfanın içinden tıklar ve uyarı yazar
// (content.js > hiddenToggle, sidepanel/replay.js > checkHidden, runner/lib/actions.js > checkHidden).
// Yalnızca ikon içeren gizli label'ın boşluklu metni aksiyonun adını boşaltmaz ("Check __search").
// Kullanım: node tests/e2e/hidden-check.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { chromium, REPO, EXT, CHROME, outDir, skipCleanup } = require('./env');
const OUT = outDir('hidden-check');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Arama kutusu (q) odaklanınca site gizli #__search'ü işaretler, sonuç (Sonuc) çıkar. Sonuc'a basınca
// site aramayı kapatır (#__search'ün işareti kalkar) ve Tekrar çıkar. Menu label'ı gizli #__drawer'ı
// işaretler, menü (Yardim) açılır.
const PAGE = `<!doctype html><html><head><title>Gizli</title></head><body>
<input type="checkbox" id="__search" style="display:none">
<input type="checkbox" id="__drawer" style="display:none">
<header>
  <label for="__drawer" id="menu">Menu</label>
  <label for="__search" style="display:none">
    <svg width="10" height="10"></svg>
  </label>
  <input id="q" name="query" placeholder="Search">
</header>
<div id="results" hidden><button id="pick">Sonuc</button></div>
<nav id="drawer" hidden><button id="help">Yardim</button></nav>
<p id="slot"></p>
<script>
  const $ = (id) => document.getElementById(id);
  $('q').addEventListener('focus', () => { if (!$('__search').checked) $('__search').click(); });
  $('__search').addEventListener('change', () => { $('results').hidden = !$('__search').checked; });
  $('__drawer').addEventListener('change', () => { $('drawer').hidden = !$('__drawer').checked; });
  $('pick').addEventListener('click', () => {
    $('slot').innerHTML = '<button id="again">Tekrar</button>';
    if ($('__search').checked) $('__search').click();
  });
</script></body></html>`;

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}
const real = (actions) => actions.filter((a) => !a.auto && a.type !== 'resize'); // otomatik bekleme ve ortama bağlı resize sayılmaz
const brief = (actions) => real(actions).map((a) => `${a.type}:${a.label}`).join(', ');

(async () => {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-hidden-')), {
    executablePath: CHROME, headless: true, viewport: null, ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1200,900'],
  });
  let model;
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

    // ---- 1) Kayıt ----
    let s = await createNode();
    await page.bringToFront();
    await page.click('#q'); // site gizli #__search'ü kendisi işaretler
    s = await createNode();
    const search = real(s.edges.at(-1).actions);
    const [opened] = search;
    check('arama kutusuna tıklama: tek aksiyon, gizli #__search işaretlendi (index null)',
      search.length === 1 && opened.type === 'input' && opened.selector === '#__search' && opened.value === true && opened.target?.index === null,
      `${brief(search)} ${JSON.stringify(opened)}`);
    check('aksiyonun adı boş değil: "Check __search" (ikonlu gizli label atlandı)', opened?.label === 'Check __search', opened?.label);

    await page.click('#pick'); // site aramayı kapatır
    s = await createNode();
    const pick = real(s.edges.at(-1).actions);
    check('Sonuc: tıklama ve #__search işareti kalktı', pick.length === 2 && pick[0].type === 'click' && pick[1].type === 'input' && pick[1].value === false, brief(pick));

    await page.click('#menu'); // label gizli #__drawer'ı işaretler
    s = await createNode();
    const menu = real(s.edges.at(-1).actions);
    check('Menu label: tıklama ve #__drawer işaretlendi', menu.length === 2 && menu[0].type === 'click' && menu[1].selector === '#__drawer' && menu[1].value === true, brief(menu));
    check('kayıt: 4 node, 3 edge', s.nodes.length === 4 && s.edges.length === 3, `${s.nodes.length} node, ${s.edges.length} edge`);
    const edges = s.edges.map((e) => e.id);

    // ---- 2) Panelde oynatma ----
    await panel.evaluate(async (ids) => {
      document.getElementById('scenario').open = true;
      await createScenario({ name: 'Gizli', planner: { engine: 'manual' }, runs: [ids] });
      scenarioRun = 0;
      renderScenario();
    }, edges);
    await page.goto(base);
    await page.bringToFront();
    await sleep(800);
    await panel.evaluate(() => { replayResult = null; document.getElementById('replay-slow').checked = false; document.getElementById('btn-replay').click(); });
    await skipCleanup(panel);
    await sleep(800);
    if (await panel.evaluate(() => !document.getElementById('replay-check').hidden)) await panel.evaluate(() => document.getElementById('btn-replay-anyway').click());
    await panel.waitForFunction(() => replayResult && !replay, null, { timeout: 60000 });
    const result = await panel.evaluate(() => ({ status: replayResult.status, steps: replayResult.steps.map((x) => ({ status: x.status, error: x.error ?? null, warnings: x.warnings })) }));
    const summary = JSON.stringify(result.steps);
    check('panelde oynatma geçti (gizli checkbox oynatıldı)', result.status === 'passed', summary);
    const hiddenWarnings = result.steps.map((x) => x.warnings.filter((w) => /gizli/.test(w)));
    check('arama adımında uyarı: sayfanın içinden işaretlendi', hiddenWarnings[0]?.length === 1 && /işaretlendi/.test(hiddenWarnings[0][0]), summary);
    check('kayıttaki durumda olan gizli checkbox\'ta uyarı yok (site kapattı, label işaretledi)', hiddenWarnings[1]?.length === 0 && hiddenWarnings[2]?.length === 0, summary);
    const boxes = await page.evaluate(() => ({ search: document.getElementById('__search').checked, drawer: document.getElementById('__drawer').checked }));
    check('sonda #__search kapalı, #__drawer açık', !boxes.search && boxes.drawer, JSON.stringify(boxes));
    model = await panel.evaluate(() => graphWalkerModel());
    check('konsolda hata yok', errors.length === 0, errors.join(' | '));
  } finally {
    await ctx.close();
  }

  // ---- 3) Runner ----
  const file = path.join(OUT, 'hidden.json');
  fs.writeFileSync(file, JSON.stringify(model, null, 2));
  const ids = model.models[0].edges.map((e) => e.id).join(',');
  console.log(`\n=== runner (${ids})`);
  let output = '';
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(REPO, 'runner', 'run.js'), file, '--path', ids, '--out', path.join(OUT, 'run')]);
    child.stdout.on('data', (d) => { output += d; process.stdout.write(d); });
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('exit', resolve);
  });
  check('runner geçti (gizli checkbox oynatıldı)', code === 0, `çıkış kodu ${code}`);
  check('runner: arama adımında "sayfanın içinden işaretlendi" uyarısı', /gizli\); fareyle tıklanamadığı için sayfanın içinden işaretlendi/.test(output));
  check('runner: kayıttaki durumdakilerde işlem yok (işareti kaldırılmadı)', !/işareti kaldırıldı/.test(output));
  server.close();
  console.log(failures ? `\n${failures} kontrol başarısız` : '\nTüm kontroller geçti');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
