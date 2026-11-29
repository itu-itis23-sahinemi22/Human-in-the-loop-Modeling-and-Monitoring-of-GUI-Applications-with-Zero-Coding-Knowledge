// Kaydırılmış başlangıç: ilk node (graph'ın başlangıcı) sayfa en üstte değilken oluşturulmaz,
// panel uyarır (aşağı kaydırmayı testte elle yapmak gerekir); "Yine de oluştur" denirse oluşur.
// Sonraki node'lar kaydırılmış sayfada sorusuz oluşur; en üstteki sayfada ilk node da sorusuzdur.
// Kullanım: node tests/e2e/scrolled-start.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium, EXT, CHROME } = require('./env');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = `<!doctype html><html><head><title>Uzun</title></head><body style="margin:0">
<button id="top">Üst</button>
<div style="height:1500px"></div><button id="mid">Orta</button>
<div style="height:1500px"></div><button id="bottom">Alt</button>
<div style="height:1500px"></div>
</body></html>`;

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

(async () => {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-scrolled-')), {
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
    const send = (m) => panel.evaluate((msg) => chrome.runtime.sendMessage(msg), m);
    const getState = () => panel.evaluate(() => chrome.storage.local.get('activeGraph').then(({ activeGraph }) => chrome.storage.local.get('graph:' + activeGraph)).then((r) => Object.values(r)[0]));
    const nodeCount = async () => (await getState())?.nodes?.length ?? 0;
    const tab = await panel.evaluate((url) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.startsWith(url))), base);
    const scrollPage = async (y) => { await page.evaluate((top) => window.scrollTo(0, top), y); await sleep(500); }; // kaydırma 'scroll' aksiyonu olur (ilk node'dan sonra)
    const dialog = () => panel.evaluate(() => ({
      open: document.getElementById('confirm-dialog').open,
      text: document.getElementById('confirm-dialog-text').textContent,
      ok: document.getElementById('btn-confirm-dialog-ok').textContent,
    }));
    // Panelin "Node oluştur"u (requestNode). Panel bir sekme olarak açık olduğu için butonun
    // kullandığı "aktif sekme" panelin kendisi olurdu; sekme açıkça verilir.
    const pressNode = async () => { await page.bringToFront(); await panel.evaluate((t) => requestNode(t), tab); };

    // ---- Kaydırılmış sayfada ilk node: background oluşturmaz, konumu döndürür ----
    await scrollPage(1200);
    await page.bringToFront();
    const response = await send({ type: 'CREATE_NODE', tabId: tab.id, windowId: tab.windowId });
    check('kaydırılmış sayfa: node oluşmadı, konum döndü', response?.scrolled?.y === 1200 && response.scrolled.x === 0 && await nodeCount() === 0, JSON.stringify(response));

    // ---- Panel uyarır; Vazgeç → node yok ----
    await pressNode();
    let d = await dialog();
    check('panel uyarı penceresini açtı', d.open && d.ok === 'Yine de oluştur', JSON.stringify(d));
    check('uyarı: konum, elle kaydırma ve hata', d.text.includes('1200 px aşağı') && d.text.includes('aşağı kaydırmayı elle') && d.text.includes('hata verebilir'), d.text);
    await panel.evaluate(() => document.getElementById('btn-confirm-dialog-cancel').click());
    await sleep(300);
    check('Vazgeç: node oluşmadı', !(await dialog()).open && await nodeCount() === 0);

    // ---- "Yine de oluştur" → başlangıç node'u kaydırılmış ekranla oluşur ----
    await pressNode();
    await panel.evaluate(() => document.getElementById('btn-confirm-dialog-ok').click()); // sayfa önde kalsın
    for (let i = 0; i < 20 && await nodeCount() === 0; i++) await sleep(250);
    let s = await getState();
    const keys = (n) => n.elements.map((e) => e.key).join(',');
    check('Yine de oluştur: başlangıç node\'u oluştu', s.nodes.length === 1 && s.startNodeId === s.nodes[0].id && keys(s.nodes[0]) === 'button:mid', s.nodes.map(keys).join(' | '));

    // ---- Sonraki node kaydırılmış sayfada sorusuz oluşur ----
    await scrollPage(2700);
    await page.bringToFront();
    const second = await send({ type: 'CREATE_NODE', tabId: tab.id, windowId: tab.windowId });
    s = await getState();
    check('ikinci node: kaydırılmış sayfada sorusuz', !second?.scrolled && s.nodes.length === 2 && s.edges.length === 1 && !(await dialog()).open, JSON.stringify(second));

    // ---- En üstteki sayfada ilk node: uyarı yok ----
    await send({ type: 'RESET' });
    await scrollPage(0);
    await pressNode();
    for (let i = 0; i < 20 && await nodeCount() === 0; i++) await sleep(250);
    s = await getState();
    check('en üstte: ilk node uyarısız oluştu', s.nodes.length === 1 && keys(s.nodes[0]) === 'button:top' && !(await dialog()).open, s.nodes.map(keys).join(' | '));
  } finally {
    await ctx.close();
    server.close();
  }
  console.log(failures ? `\n${failures} FAIL` : '\nHepsi geçti');
  process.exit(failures ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
