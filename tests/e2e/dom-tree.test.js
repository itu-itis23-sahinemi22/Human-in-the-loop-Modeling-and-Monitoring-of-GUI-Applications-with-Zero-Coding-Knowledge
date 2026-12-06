// Ekrandaki elementler kartı (DOM ağacı): yalnızca ekranda görünen elementler, sarmalayıcıların
// katlanması, gizlilerin atılması, satırın üzerine gelince sayfada çerçeve (sayfanın DOM izleyicisine
// görünmeden), kayda dokunmama, node oluşturulurken çerçevenin kalkması, satıra sağ tıkla tıklama
// (sayfada yapılır ve kaydedilir; çoklu, bot, kayıt başka sekmedeyken kapalı; gerçek fare gibi
// noktadaki en üstteki elemente: sarmalayıcının linki, yenilenen buton, saydam açılır listenin
// seçenekleri menüde), her aksiyondan ve
// kaydırmadan sonra yenilenme, kapatılan dalın kapalı kalması, okunamayan sayfa.
// Kullanım: node tests/e2e/dom-tree.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium, EXT, CHROME } = require('./env');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// React'teki gibi iç içe sarmalayıcılar; ekranda olmayan ya da gizli parçalar; taşanı gizleyen
// bir carousel; tıklayınca görünen bir mesaj; sayfanın çok aşağısında bir yazı.
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Agac</title><style>
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .track { width: 290px; overflow: hidden; white-space: nowrap; }
  .slide { display: inline-block; width: 300px; }
  .far { margin-top: 2000px; }
</style></head><body>
<div id="root"><div class="css-a"><div class="css-b"><main>
  <h1>Ürünler</h1>
  <div class="css-c"><div class="css-d"><button id="buy">Satın al</button></div></div>
  <input id="q" placeholder="Ara">
  <p>Toplam <b>3</b> ürün</p>
  <span class="sr">Ekran okuyucu metni</span>
  <div style="display:none"><button id="hidden">Gizli</button></div>
  <div style="visibility:hidden">Görünmez yazı</div>
  <div class="track"><div class="slide">Slayt 1</div><div class="slide">Slayt 2</div></div>
  <button id="show" onclick="document.getElementById('msg').hidden = false">Göster</button>
  <p id="msg" hidden>Kaydedildi</p>
</main></div></div></div>
<p class="far">Aşağıdaki yazı</p>
</body></html>`;
const EXPECTED = '0 div#root | 1 main | 2 h1 Ürünler | 2 button#buy Satın al | 2 input#q Ara | 2 p Toplam ürün | 3 b 3 | 2 div Slayt 1 | 2 button#show Göster';
// Satırdan tıklamanın gerçek fare gibi noktaya gitmesi (saucedemo'daki üç durum): sarmalayıcının
// içindeki link (sepet), ilk tıklamada yenisiyle değişen buton (React'teki gibi yeniden çizim
// microtask'ta: "Ekle" → "Çıkar"), saydam açılır listenin altındaki yazı (sıralama).
const STORE = `<!doctype html><html><head><meta charset="utf-8"><title>Magaza</title></head><body>
<div id="cart" style="width:60px;height:40px"><a class="cart-link" role="button" style="display:block;width:60px;height:40px" onclick="this.textContent = 'Sepet açık'">Sepet</a></div>
<div id="slot"></div>
<span style="position:relative;display:inline-block;width:200px;height:30px"><span id="shown">A'dan Z'ye</span>
<select id="sort" style="position:absolute;left:0;top:0;width:100%;height:100%;opacity:0.001"><option value="az">A'dan Z'ye</option><option value="za">Z'den A'ya</option></select></span>
<script>
let added = false;
function render() { document.getElementById('slot').innerHTML = added ? '<button id="remove">Çıkar</button>' : '<button id="add">Ekle</button>'; }
document.getElementById('slot').addEventListener('click', (e) => { if (e.target.id) { added = e.target.id === 'add'; queueMicrotask(render); } });
render();
document.getElementById('sort').onchange = (e) => { document.getElementById('shown').textContent = e.target.selectedOptions[0].text; };
</script></body></html>`;

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

(async () => {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(req.url === '/store' ? STORE : PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-domtree-')), {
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
    const tab = await panel.evaluate((url) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url.startsWith(url))), base);
    const createNode = async () => {
      await page.bringToFront();
      await send({ type: 'CREATE_NODE', tabId: tab.id, windowId: tab.windowId });
      let s = await getState();
      if (s.pending) { await send({ type: 'RESOLVE', targetId: null }); s = await getState(); }
      return s;
    };
    const until = (fn, arg = null) => panel.waitForFunction(fn, arg, { timeout: 8000 }).then(() => true, () => false);
    // Ağacın satırları, sırayla: { depth, tag, text, key, interactive }
    const rows = () => panel.$$eval('#dom-tree-list .dom-row', (els) => els.map((row) => {
      let depth = 0;
      for (let n = row.parentElement; n.id !== 'dom-tree-list'; n = n.parentElement) if (n.localName === 'ul') depth++;
      return {
        depth, tag: row.querySelector('.dom-tag').textContent, text: row.querySelector('.dom-text').textContent.replace(/^"|"$/g, ''),
        key: row.querySelector('code').textContent, interactive: row.classList.contains('interactive'),
      };
    }));
    const lines = async () => (await rows()).map((r) => `${r.depth} ${r.tag}${r.text ? ' ' + r.text : ''}`).join(' | ');
    const hasText = (text) => until((t) => [...document.querySelectorAll('#dom-tree-list .dom-text')].some((s) => s.textContent === `"${t}"`), text);
    const hover = (tag) => panel.evaluate((t) => [...document.querySelectorAll('#dom-tree-list .dom-tag')].find((s) => s.textContent === t)
      .closest('.dom-row').dispatchEvent(new MouseEvent('mouseenter')), tag);
    const leave = () => panel.evaluate(() => document.getElementById('dom-tree-list').dispatchEvent(new MouseEvent('mouseleave')));
    // Sayfadaki çerçeve (görünmüyorsa null) ve bir elementin kutusu
    const frame = () => page.evaluate(() => {
      const box = document.querySelector('graph-recorder-frame')?.shadowRoot.firstElementChild;
      if (!box || box.style.display === 'none') return null;
      const r = box.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, label: box.textContent };
    });
    const frameLabel = (prefix) => page.waitForFunction((p) => {
      const box = document.querySelector('graph-recorder-frame')?.shadowRoot.firstElementChild;
      return Boolean(box) && box.style.display !== 'none' && box.textContent.startsWith(p);
    }, prefix, { timeout: 5000 }).then(() => true, () => false);
    const frameHidden = () => page.waitForFunction(() => {
      const box = document.querySelector('graph-recorder-frame')?.shadowRoot.firstElementChild;
      return !box || box.style.display === 'none';
    }, null, { timeout: 5000 }).catch(() => {});
    const rectOf = (selector) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; }, selector);
    const around = (box, r) => Boolean(box) && ['left', 'top'].every((k) => Math.abs(box[k] - (r[k] - 2)) < 1.5) && ['right', 'bottom'].every((k) => Math.abs(box[k] - (r[k] + 2)) < 1.5);

    // ---- Kayıt başlar; kart açılınca ağaç gelir ----
    await createNode();
    await page.bringToFront();
    await panel.evaluate(() => { document.getElementById('dom-tree').open = true; });
    check('kart açılınca ağaç geldi', await until(() => document.querySelectorAll('#dom-tree-list .dom-row').length > 0));
    check('sarmalayıcılar katlandı, gizliler ve ekran dışı yok, sıra ve girinti doğru', await lines() === EXPECTED, await lines());
    const keys = (await rows()).filter((r) => r.interactive).map((r) => r.key);
    check('etkileşimli satırlar parmak izi anahtarıyla', JSON.stringify(keys) === JSON.stringify(['button:buy', 'input:q', 'button:show']), JSON.stringify(keys));
    check('rozette satır sayısı, durumda sayfa', await panel.textContent('#dom-tree-count') === '9' && (await panel.textContent('#dom-tree-status')).startsWith('Agac'),
      `${await panel.textContent('#dom-tree-count')} / ${await panel.textContent('#dom-tree-status')}`);

    // ---- Satırın üzerine gelince sayfada çerçeve; sayfanın DOM izleyicisi görmez ----
    await hover('button#buy');
    check('üzerine gelince buton çerçevelendi, etiketiyle', await frameLabel('button#buy') && around(await frame(), await rectOf('#buy')), JSON.stringify(await frame()));
    await page.evaluate(() => {
      window.treeRecords = 0;
      new MutationObserver((list) => { window.treeRecords += list.length; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    await hover('h1');
    check('çerçeve başka satıra taşındı', await frameLabel('h1') && around(await frame(), await rectOf('h1')), JSON.stringify(await frame()));
    await leave();
    await frameHidden();
    check('satırdan çıkınca çerçeve kalktı', !(await frame()));
    check('çerçeve taşınırken ve kalkarken sayfanın DOM izleyicisi bir şey görmedi', await page.evaluate(() => window.treeRecords) === 0, String(await page.evaluate(() => window.treeRecords)));
    check('ağaç ve çerçeve kayda girmedi', (await getState()).buffer.length === 0, JSON.stringify((await getState()).buffer.map((a) => a.type)));

    // ---- Kullanıcının kapattığı dal, ağaç yenilenince kapalı kalır ----
    await panel.evaluate(() => {
      [...document.querySelectorAll('#dom-tree-list details')].find((d) => d.querySelector(':scope > summary .dom-tag').textContent === 'p').open = false;
    });
    await sleep(200);
    await panel.evaluate(() => document.getElementById('btn-dom-tree-refresh').click());
    await sleep(800);
    const pOpen = await panel.evaluate(() => [...document.querySelectorAll('#dom-tree-list details')].find((d) => d.querySelector(':scope > summary .dom-tag').textContent === 'p')?.open);
    check('Yenile sonrası kapatılan dal kapalı', pOpen === false, String(pOpen));

    // ---- Aksiyondan sonra ağaç kendiliğinden yenilenir ----
    await page.bringToFront();
    await page.click('#show');
    check('tıklamadan sonra ağaç yenilendi: görünen mesaj ağaçta', await hasText('Kaydedildi'));
    const types = (await getState()).buffer.map((a) => a.type);
    check('bekleyen aksiyonlarda yalnızca kullanıcının tıklaması', JSON.stringify(types) === '["click"]', JSON.stringify(types));

    // ---- Node oluşturulurken çerçeve kalkar (ekran görüntüsüne girmez) ----
    await hover('button#buy');
    await frameLabel('button#buy');
    await createNode();
    check('node oluşturulurken çerçeve kalktı', !(await frame()), JSON.stringify(await frame()));

    // ---- Satıra sağ tık: elemente tıkla (sayfada yapılır, kaydedilir) ----
    await page.evaluate(() => {
      window.buyClicks = [];
      const buy = document.getElementById('buy');
      buy.addEventListener('click', (e) => window.buyClicks.push(`click${e.detail}`));
      buy.addEventListener('dblclick', () => window.buyClicks.push('dblclick'));
    });
    const openMenu = (tag) => panel.evaluate((t) => {
      const row = [...document.querySelectorAll('#dom-tree-list .dom-tag')].find((s) => s.textContent === t).closest('.dom-row');
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 5 }));
    }, tag);
    const menuButton = (text) => panel.evaluate((t) => [...document.querySelectorAll('#dom-tree-menu button')].find((b) => b.textContent === t).click(), text);
    const lastAction = async () => (await getState()).buffer.filter((a) => !a.auto).at(-1);
    const buyClicks = () => page.evaluate(() => window.buyClicks.splice(0).join(','));
    await openMenu('button#buy');
    check('sağ tık menüsü açıldı, butonlar açık', await panel.evaluate(() => !document.getElementById('dom-tree-menu').hidden
      && [...document.querySelectorAll('#dom-tree-menu button')].every((b) => !b.disabled)));
    await menuButton('Tıkla');
    await sleep(700);
    let action = await lastAction();
    check('Tıkla: sayfanın click dinleyicisi çalıştı', await buyClicks() === 'click1');
    check('Tıkla: kaydedildi (click "Satın al", button:buy)', action?.type === 'click' && action.label === 'Satın al' && action.target?.key === 'button:buy', JSON.stringify(action));
    check('menü kapandı, mesaj', await panel.evaluate(() => document.getElementById('dom-tree-menu').hidden) && (await panel.textContent('#message')).includes('kaydedildi'), await panel.textContent('#message'));
    await openMenu('button#buy');
    await menuButton('Çift tıkla');
    await sleep(700);
    action = await lastAction();
    check('Çift tıkla: sayfa iki click ve dblclick gördü', await buyClicks() === 'click1,click2,dblclick');
    check('Çift tıkla: multiclick ×2 "Double click Satın al"', action?.type === 'multiclick' && action.count === 2 && action.label === 'Double click Satın al' && !action.bot, JSON.stringify(action));
    await openMenu('button#buy');
    await panel.evaluate(() => { document.getElementById('dom-tree-bot').checked = true; document.querySelector('#dom-tree-menu input[type=number]').value = '4'; });
    await menuButton('kez tıkla');
    await sleep(700);
    action = await lastAction();
    check('Bot ile 4 kez: sayfa dört click gördü', await buyClicks() === 'click1,click2,dblclick,click3,click4');
    check('Bot ile 4 kez: multiclick ×4, bot: true', action?.type === 'multiclick' && action.count === 4 && action.bot === true, JSON.stringify(action));
    const recording = await panel.evaluate(() => state.tabId);
    await panel.evaluate(() => { state.tabId = -1; });
    await openMenu('button#buy');
    // Dinamik alan işaretleme kayıt dışında da açık (yalnızca graph geneli seçilebilir): tıklama butonları kapalı
    check('kayıt başka sekmedeyken: tıklama butonları kapalı, neden yazıyor', await panel.evaluate(() => [...document.querySelectorAll('#dom-tree-menu button:not(.menu-region)')].every((b) => b.disabled)
      && document.querySelector('#dom-tree-menu .menu-note').textContent.includes('kaydedilmiyor')));
    await panel.evaluate((id) => { state.tabId = id; document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); }, recording);
    check('Esc ile menü kapandı', await panel.evaluate(() => document.getElementById('dom-tree-menu').hidden));

    // ---- Kaydırınca yalnızca ekrana gelenler ----
    await page.bringToFront();
    await page.mouse.move(600, 300);
    await page.mouse.wheel(0, 2500);
    check('kaydırınca ağaç yenilendi: aşağıdaki yazı var', await hasText('Aşağıdaki yazı'));
    check('yukarıda kalanlar ağaçta yok', !(await lines()).includes('Ürünler'), await lines());

    // ---- Okunamayan sayfa, sonra sayfa yüklenince ağaç geri gelir ----
    await page.goto('about:blank');
    check('okunamayan sayfada uyarı', await until(() => document.getElementById('dom-tree-status').textContent.includes('okunamadı')),
      await panel.textContent('#dom-tree-status'));
    check('okunamayan sayfada ağaç boş', (await rows()).length === 0 && await panel.textContent('#dom-tree-count') === '');
    await page.goto(base);
    check('sayfa yüklenince ağaç geri geldi', await hasText('Ürünler'));

    // ---- Satırdan tıklama gerçek fare gibi noktaya gider ----
    await page.goto(base + 'store');
    check('mağaza sayfasının ağacı geldi', await hasText('Sepet'));
    await openMenu('div#cart');
    await menuButton('Tıkla');
    await sleep(700);
    action = await lastAction();
    check('sarmalayıcı satır: noktadaki link tıklandı', await page.textContent('.cart-link') === 'Sepet açık' && await hasText('Sepet açık'));
    check('sarmalayıcı satır: kaydedilen link (click "Sepet")', action?.type === 'click' && action.label === 'Sepet', JSON.stringify(action));
    await sleep(500);
    await openMenu('button#add');
    await menuButton('Çift tıkla');
    await sleep(1200);
    action = await lastAction();
    check('Çift tıkla: ikinci tıklama yenilenen butona gitti (Ekle → Çıkar → Ekle)', await page.evaluate(() => Boolean(document.getElementById('add'))), await page.innerHTML('#slot'));
    check('Çift tıkla: multiclick ×2 "Double click Ekle"', action?.type === 'multiclick' && action.count === 2 && action.label === 'Double click Ekle' && !action.bot, JSON.stringify(action));
    await openMenu('button#add');
    await panel.evaluate(() => { document.getElementById('dom-tree-bot').checked = true; });
    await menuButton('Çift tıkla');
    await sleep(1200);
    action = await lastAction();
    check('Bot ile çift tıkla: sayfa arada tepki veremedi (iki tıklama da Ekle\'ye: Çıkar)', await page.evaluate(() => Boolean(document.getElementById('remove'))), await page.innerHTML('#slot'));
    check('Bot ile çift tıkla: multiclick ×2, bot: true', action?.type === 'multiclick' && action.count === 2 && action.bot === true, JSON.stringify(action));
    await openMenu('span#shown');
    await menuButton('Tıkla');
    const shown = await until(() => !document.getElementById('dom-tree-menu').hidden && document.querySelectorAll('#dom-tree-menu .menu-options button').length > 0);
    const options = await panel.evaluate(() => [...document.querySelectorAll('#dom-tree-menu .menu-options button')]
      .map((b) => b.textContent + (b.getAttribute('aria-checked') === 'true' ? '*' : '')).join('|'));
    check('saydam listenin altındaki yazı: menüde listenin seçenekleri, seçili işaretli', shown && options === "A'dan Z'ye*|Z'den A'ya", options);
    await menuButton("Z'den A'ya");
    await sleep(700);
    action = await lastAction();
    check('seçenek sayfada seçildi (sayfanın change dinleyicisi çalıştı)', await page.textContent('#shown') === "Z'den A'ya", await page.textContent('#shown'));
    check('seçim kaydedildi (input "za", select:sort)', action?.type === 'input' && action.value === 'za' && action.target?.key === 'select:sort', JSON.stringify(action));
  } finally {
    await ctx.close();
    server.close();
  }
  console.log(failures ? `\n${failures} FAIL` : '\nHepsi geçti');
  process.exit(failures ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
