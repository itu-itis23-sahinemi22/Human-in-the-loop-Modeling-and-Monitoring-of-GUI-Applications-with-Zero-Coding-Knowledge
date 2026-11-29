// Üretilmiş id testi: bazı siteler (ör. GitHub: React + Primer) elementlere her açılışta yeniden üretilen
// id verir: React'in useId'si ("_r_7e_", sunucuda "_R_52if9_") ve UUID'li id'ler ("item-7a72…").
// Bu id'ler kimlik sayılmaz (fingerprint.js > isGeneratedId): parmak izine ve selector'a girmez.
// Sayfa her açılışta başka id'lerle gelir; aynı ekran yine aynı state sayılır ve kayıttaki hedef
// bulunur: panelde ve runner'da oynatma başında ekran başlangıç node'una uyar, koşu geçer.
// Kullanım: node tests/e2e/generated-ids.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { chromium, REPO, EXT, CHROME, outDir, skipCleanup } = require('./env');
const OUT = outDir('generated-ids');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Her istekte yeni id'ler (React'in sunucuda ürettiği gibi). Ana sayfa: Hesap butonu menüyü açar,
// menüde Profile linki; yanında UUID'li Haberler linki. Profil sayfası: Ana sayfa linki.
const rid = () => Math.floor(Math.random() * 36 ** 4).toString(36);
const uuid = () => 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
const HOME = () => `<!doctype html><html><head><title>Ana</title></head><body>
<button id="_R_${rid()}_">Hesap</button>
<a id="item-${uuid()}" href="/news">Haberler</a>
<div id="menu" hidden><a id="_r_${rid()}_" href="/profile">Profile</a></div>
<script>document.querySelector('button').addEventListener('click', () => { document.getElementById('menu').hidden = false; });</script>
</body></html>`;
const PROFILE = () => `<!doctype html><html><head><title>Profil</title></head><body>
<h1>Profil</h1><a id="_r_${rid()}_" href="/">Ana sayfa</a>
</body></html>`;
const GENERATED = /_r_|_R_|item-/;

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}
const real = (actions) => actions.filter((a) => !a.auto && a.type !== 'resize' && a.type !== 'wait');

(async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url.startsWith('/profile') ? PROFILE() : HOME());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-genid-')), {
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
    await page.click('button');
    await page.click('text=Profile');
    await page.waitForURL(/\/profile/);
    s = await createNode();
    check('kayıt: 2 node, 1 edge', s.nodes.length === 2 && s.edges.length === 1, `${s.nodes.length} node, ${s.edges.length} edge`);
    const keys = s.nodes.flatMap((n) => n.elements.map((e) => e.key));
    check('node\'larda üretilmiş id yok (Hesap butonu "button:Hesap", linkler "a")',
      !keys.some((k) => GENERATED.test(k)) && keys.includes('button:Hesap'), keys.join(', '));
    const [menu, profile] = real(s.edges[0].actions);
    check('Hesap tıklaması: hedef button:Hesap #1, selector id değil',
      menu?.target?.key === 'button:Hesap' && menu.target.index === 1 && !GENERATED.test(menu.selector), JSON.stringify(menu));
    check('Profile tıklaması: hedef a #2, selector id değil',
      profile?.target?.key === 'a' && profile.target.index === 2 && !GENERATED.test(profile.selector), JSON.stringify(profile));

    // ---- 2) Panelde oynatma (sayfa yeni id'lerle açılır) ----
    await panel.evaluate(async (ids) => {
      document.getElementById('scenario').open = true;
      await createScenario({ name: 'Uretilmis', planner: { engine: 'manual' }, runs: [ids] });
      scenarioRun = 0;
      renderScenario();
    }, s.edges.map((e) => e.id));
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
    check('panelde oynatma geçti (Profile linki yeni id\'siyle bulundu)', result.status === 'passed', summary);
    check('oynatma başında ekran başlangıç node\'una uydu', !result.steps[0]?.warnings.some((w) => /uymuyor/.test(w)), summary);
    check('selector uyarısı yok (hedef bulundu)', !result.steps.some((x) => x.warnings.some((w) => /selector kullanıldı/.test(w))), summary);
    model = await panel.evaluate(() => graphWalkerModel());
    check('konsolda hata yok', errors.length === 0, errors.join(' | '));
  } finally {
    await ctx.close();
  }

  // ---- 3) Runner (temiz tarayıcı, yine yeni id'ler) ----
  const file = path.join(OUT, 'generated.json');
  fs.writeFileSync(file, JSON.stringify(model, null, 2));
  const ids = model.models[0].edges.map((e) => e.id).join(',');
  console.log(`\n=== runner (${ids})`);
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(REPO, 'runner', 'run.js'), file, '--path', ids, '--out', path.join(OUT, 'run')]);
    child.stdout.on('data', (d) => process.stdout.write(d));
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('exit', resolve);
  });
  check('runner geçti (başlangıç ekranı ve hedef yeni id\'lerle eşleşti)', code === 0, `çıkış kodu ${code}`);
  server.close();
  console.log(failures ? `\n${failures} kontrol başarısız` : '\nTüm kontroller geçti');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
