// Dinamik alan arayüzü testi (plan > D, adım 5).
// Sayfanın "Haberler" bölümü (section#news) her açılışta farklı sayıda link gösterir.
// 1) Alan yokken 3 ve 5 haberli ana sayfa iki ayrı node olur (A, C); arada Hakkında (B).
// 2) Ekrandaki elementler kartında "Haber 1" satırına sağ tık > "Dinamik alan olarak işaretle…":
//    pencere kimliği olan en yakın üst elementi (section#news) söyler, "yalnızca bu node" C'dir.
//    Onaylanınca C'nin alanı olur; A ile C aynılaşır, birleştirme önerilir (kendiliğinden birleşmez);
//    "Birleştir…" birleştirme penceresini çiftle açar.
// 3) Dinamik alanlar kartı: satır listede, ✕ kaldırır, Geri al geri getirir.
// 4) Node detayındaki Alanlar: A'nın kaydındaki section#news (3 element), "Dinamik yap" > bütün graph.
// 5) Alanın içindeki linke tıklama kaydedilir ama uyarılır (bekleyenlerde ⚠, hedefte region).
// 6) Ekrandan güncelle (REFRESH_NODE): başka ekrandayken reddedilir, node'un ekranındayken yazılır.
// Kullanım: node tests/e2e/region-ui.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium, EXT, CHROME } = require('./env');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let news = 3;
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
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-region-ui-')), {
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
    const until = (fn, arg = null) => panel.waitForFunction(fn, arg, { timeout: 8000 }).then(() => true, () => false);
    const tab = await panel.evaluate((url) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.startsWith(url))), base);
    // Node oluşturur; "aynı node mu?" sorusu gelirse yeni node der.
    const capture = async () => {
      await sleep(700);
      await page.bringToFront();
      await send({ type: 'CREATE_NODE', tabId: tab.id, windowId: tab.windowId });
      let s = await getState();
      if (s.pending) {
        await send({ type: 'RESOLVE', targetId: null });
        s = await getState();
      }
      return s;
    };
    const dialogText = () => panel.evaluate(() => ({
      open: document.getElementById('region-dialog').open,
      text: document.getElementById('region-dialog-text').textContent,
      note: document.getElementById('region-dialog-note').textContent,
      node: document.getElementById('region-where-node').textContent,
      nodeEnabled: !document.querySelector('input[name="region-where"][value="node"]').disabled,
      nodeChecked: document.querySelector('input[name="region-where"][value="node"]').checked,
    }));

    // ---- 1) Alan yokken iki ayrı node ----
    let s = await capture();
    const a = s.nodes[0];
    await page.click('text=Hakkında');
    await page.waitForURL(/\/about/);
    s = await capture();
    news = 5;
    await page.goto(base);
    s = await capture();
    const c = s.nodes[2];
    check('alan yokken 5 haber ayrı node (3 node)', s.nodes.length === 3 && s.currentNodeId === c?.id && !s.buffer.length, `${s.nodes.length} node`);

    // ---- 2) Ağaçtan işaretle ----
    await page.bringToFront();
    await panel.evaluate(() => { document.getElementById('dom-tree').open = true; });
    check('ağaçta "Haber 1"', await until(() => [...document.querySelectorAll('#dom-tree-list .dom-text')].some((x) => x.textContent === '"Haber 1"')));
    await panel.evaluate(() => {
      const row = [...document.querySelectorAll('#dom-tree-list .dom-text')].find((x) => x.textContent === '"Haber 1"').closest('.dom-row');
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 5 }));
    });
    check('menüde "Dinamik alan olarak işaretle…" açık', await panel.evaluate(() => [...document.querySelectorAll('#dom-tree-menu button')].some((b) => b.textContent.startsWith('Dinamik alan') && !b.disabled)));
    await panel.evaluate(() => [...document.querySelectorAll('#dom-tree-menu button')].find((b) => b.textContent.startsWith('Dinamik alan')).click());
    await until(() => document.getElementById('region-dialog').open);
    let d = await dialogText();
    check('pencere: section#news, üst element notu, 5 element', d.open && d.text.includes('section#news') && d.note.includes('en yakın üst element') && d.note.includes('5 etkileşimli'), JSON.stringify(d));
    check('pencere: "yalnızca bu node" C, seçili', d.nodeEnabled && d.nodeChecked && d.node.includes(c.name), JSON.stringify(d));
    await panel.evaluate(() => document.getElementById('btn-region-ok').click());
    await until(() => !document.getElementById('region-merge').hidden);
    s = await getState();
    check('alan C\'ye yazıldı, graph geneline değil', JSON.stringify(s.nodes.find((n) => n.id === c.id).regions) === '["section#news"]' && !s.regions.length, JSON.stringify({ c: s.nodes.find((n) => n.id === c.id).regions, graph: s.regions }));
    check('A ve C birleşmedi', s.nodes.length === 3);
    const mergeText = await panel.textContent('#region-merge-text');
    check('birleştirme önerisi A ve C', !(await panel.$eval('#region-merge', (x) => x.hidden)) && mergeText.includes(a.name) && mergeText.includes(c.name), mergeText);
    await panel.evaluate(() => document.getElementById('btn-region-merge').click());
    const merge = await panel.evaluate(() => ({ open: document.getElementById('merge-dialog').open, checked: document.querySelector('#merge-options input:checked')?.value ?? null, card: document.getElementById('region-merge').hidden }));
    check('"Birleştir…" pencereyi önerilen çiftle açtı', merge.open && [a.id, c.id].includes(merge.checked) && merge.card, JSON.stringify(merge));
    await panel.evaluate(() => document.getElementById('btn-merge-cancel').click());

    // ---- 3) Dinamik alanlar kartı ----
    const regionRows = () => panel.$$eval('#regions-list li', (xs) => xs.map((x) => x.textContent));
    let rows = await regionRows();
    check('kartta 1 satır (section#news, C)', rows.length === 1 && rows[0].includes('section#news') && rows[0].includes(c.name) && await panel.textContent('#regions-count') === '1', JSON.stringify(rows));
    await panel.evaluate(() => document.querySelector('#regions-list li button').click());
    await until(() => !document.querySelector('#regions-list li'));
    s = await getState();
    check('✕ alanı kaldırdı', !s.nodes.find((n) => n.id === c.id).regions, JSON.stringify(s.nodes.find((n) => n.id === c.id).regions));
    await panel.evaluate(() => document.getElementById('btn-undo').click());
    await until(() => document.querySelectorAll('#regions-list li').length === 1);
    s = await getState();
    check('Geri al alanı geri getirdi', JSON.stringify(s.nodes.find((n) => n.id === c.id).regions) === '["section#news"]');

    // ---- 4) Node detayı: Alanlar ----
    await panel.evaluate((id) => { selectedId = id; render(); }, a.id);
    const detail = await panel.evaluate(() => ({
      hidden: document.getElementById('details-regions').hidden,
      rows: [...document.querySelectorAll('#details-regions-list li')].map((x) => x.textContent),
    }));
    check('A\'nın Alanlar listesi: section#news, 3 element, Dinamik yap', !detail.hidden && detail.rows.length === 1 && detail.rows[0].includes('section#news') && detail.rows[0].includes('3 element') && detail.rows[0].includes('Dinamik yap'), JSON.stringify(detail));
    await panel.evaluate(() => document.querySelector('#details-regions-list li button').click());
    d = await dialogText();
    check('pencere: "yalnızca bu node" A', d.open && d.node.includes(a.name) && d.nodeChecked, JSON.stringify(d));
    await panel.evaluate(() => {
      document.querySelector('input[name="region-where"][value="graph"]').checked = true;
      document.getElementById('btn-region-ok').click();
    });
    await until(() => document.querySelector('#details-regions-list li')?.textContent.includes('bütün graph'));
    s = await getState();
    check('graph geneli alan yazıldı', JSON.stringify(s.regions) === '["section#news"]', JSON.stringify(s.regions));
    check('detayda "dinamik (bütün graph)"', (await panel.textContent('#details-regions-list li')).includes('dinamik (bütün graph)'));

    // ---- 5) Alanın içindeki elemente tıklama: kaydedilir, uyarılır ----
    await sleep(500); // content.js alanları alsın (recordScopes)
    await page.bringToFront();
    await page.click('text=Haber 1');
    await page.waitForURL(/\/news/);
    check('bekleyenlerde ⚠ (dinamik alandaki element)', await until(() => [...document.querySelectorAll('#buffer .dynamic-target')].some((x) => x.title.includes('dinamik alandaki'))));
    s = await capture();
    const click = s.edges.at(-1)?.actions.find((x) => x.type === 'click');
    check('hedefte region: section#news', click?.target?.region === 'section#news', JSON.stringify(click?.target));

    // ---- 6) Ekrandan güncelle ----
    let r = await send({ type: 'REFRESH_NODE', nodeId: a.id, tabId: tab.id });
    check('başka ekrandayken güncellenmez', /ekranında değil/.test(r?.error ?? ''), JSON.stringify(r));
    news = 3;
    await page.goto(base);
    await sleep(800);
    r = await send({ type: 'REFRESH_NODE', nodeId: a.id, tabId: tab.id });
    check('node\'un ekranındayken güncellendi', /güncellendi/.test(r?.notice ?? ''), JSON.stringify(r));

    check('konsolda hata yok', errors.length === 0, errors.join(' | '));
  } finally {
    await ctx.close();
  }
  server.close();
  console.log(failures ? `\n${failures} kontrol başarısız` : '\nTüm kontroller geçti');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
