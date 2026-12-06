// Locator listesi testi.
// 1) Kayıt: her element aksiyonunda elementin BÜTÜN locator'ları ve kısa tarifi saklanır
//    (fingerprint.js > LOCATOR'LAR): tür + sıra, test id, id, rol + ad, etiket, name, yazı, CSS. Her
//    locator'ın kayıt anında kaç elementle eşleştiği (matches) de yazılır. Ember'ın her açılışta değişen
//    id'leri (LinkedIn: "ember123") kimlik sayılmaz. Şifre hiçbir yere girmez.
// 2) Oynatma (panel ve runner): sayfa kayıttan sonra değişir: Kaydet butonuna data-test eklenir, türü
//    "button:Kaydet"ten "button:save-button"a döner, tür + sıra artık bulamaz. Locator'lar öncelik
//    sırasıyla denenir (fingerprint.js > resolveLocators): buton rol + ad ile bulunur, adıma uyarı yazılır,
//    koşu geçer. Buton kullanıcı adı yazılınca görünür: başlangıç ve varış ekranları iki sürümde aynıdır
//    (runner başlangıcı birebir doğrular), fark yalnızca edge'in ortasındadır.
// Kullanım: node tests/e2e/locators.test.js
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { chromium, REPO, EXT, CHROME, outDir, skipCleanup } = require('./env');
const OUT = outDir('locators');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ember = () => 'ember' + (100 + Math.floor(Math.random() * 900));
const PASSWORD = 'gizli123';
let changed = false; // oynatmada sayfanın yeni sürümü: Kaydet butonunda data-test var
const PAGE = () => `<!doctype html><html><head><title>Locator</title></head><body>
<main id="${ember()}">
  <h1>Başlık</h1>
  <div id="toolbar">
    <button id="${ember()}" class="btn primary css-1a2b3c"${changed ? ' data-test="save-button"' : ''} hidden onclick="location.href='/done'">Kaydet</button>
    <ul>
      <li><span>Satır 1</span> <button data-testid="delete-row">Sil</button></li>
      <li><span>Satır 2</span> <button data-testid="delete-row">Sil</button></li>
    </ul>
  </div>
  <form id="login" onsubmit="return false">
    <label for="u">Kullanıcı adı</label> <input id="u" name="user" oninput="document.querySelector('#toolbar > button').hidden = false">
    <label for="p">Şifre</label> <input id="p" name="pass" type="password">
  </form>
</main>
</body></html>`;
const DONE = '<!doctype html><html><head><title>Tamam</title></head><body><h1>Kaydedildi</h1><a href="/">Geri</a></body></html>';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}
const real = (actions) => actions.filter((a) => !a.auto && a.type !== 'resize' && a.type !== 'wait' && a.type !== 'focus');
const find = (action, kind) => action?.locators?.find((l) => l.kind === kind);
const kinds = (action) => (action?.locators ?? []).map((l) => l.kind);
const brief = (action) => JSON.stringify({ locators: action?.locators, profile: action?.profile });

(async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8'); // Türkçe etiketler ("Kullanıcı adı") doğru okunsun
    res.end(req.url.startsWith('/done') ? DONE : PAGE());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'gr-locators-')), {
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
    await createNode();
    await page.bringToFront();
    await page.locator('[data-testid="delete-row"]').nth(1).click();
    await sleep(400);
    await page.fill('#u', 'emir');
    await page.fill('#p', PASSWORD);
    await page.click('h1'); // alanlardan çık ('change'); etkileşimsiz bir elemente tıklama da kaydedilir
    await sleep(400);
    await page.click('text=Kaydet'); // /done'a gider
    await page.waitForURL(/\/done/);
    const s = await createNode();
    check('kayıt: 2 node, 1 edge', s.nodes.length === 2 && s.edges.length === 1, `${s.nodes.length} node, ${s.edges.length} edge`);
    const keys = s.nodes.flatMap((n) => n.elements.map((e) => e.key));
    check('node\'larda ember id\'si yok', !keys.some((k) => /ember/.test(k)), keys.join(', '));

    const actions = real(s.edges[0]?.actions ?? []);
    const [remove, user, pass, title, save] = actions;
    check('5 aksiyon: Sil, kullanıcı adı, şifre, başlık, Kaydet',
      remove?.type === 'click' && user?.type === 'input' && pass?.type === 'input' && title?.type === 'click' && save?.type === 'click',
      actions.map((a) => a.label).join(' → '));

    // Kaydet: ember id'si locator olmaz; tür + sıra, rol, yazı tekil
    check('Kaydet: id locator\'ı yok, selector ember değil', !find(save, 'id') && !/ember/.test(save?.selector ?? ''), brief(save));
    check('Kaydet: tür + sıra button:Kaydet #1, tekil', find(save, 'target')?.value.key === 'button:Kaydet' && find(save, 'target')?.value.index === 1 && find(save, 'target')?.matches === 1, brief(save));
    check('Kaydet: rol button "Kaydet", tekil', find(save, 'role')?.value.role === 'button' && find(save, 'role')?.value.name === 'Kaydet' && find(save, 'role')?.matches === 1, brief(save));
    check('Kaydet: yazı button "Kaydet", tekil', find(save, 'text')?.value.tag === 'button' && find(save, 'text')?.value.text === 'Kaydet' && find(save, 'text')?.matches === 1, brief(save));
    check('Kaydet: locator\'lar öncelik sırasında', kinds(save).join(',') === 'target,role,text,css', kinds(save).join(','));
    check('Kaydet: tarifte class\'lar (üretilmiş class yok)', save?.profile?.classes?.join(',') === 'btn,primary', brief(save));
    check('Kaydet: kapsam zinciri div#toolbar (ember id\'li main girmez)', JSON.stringify(save?.profile?.scopes) === '["div#toolbar"]', brief(save));
    check('Kaydet: tarifte yer ve boyut', save?.profile?.rect?.w > 0 && save?.profile?.rect?.h > 0, brief(save));

    // 2. Sil: test id ve rol iki elementle eşleşir (tek başına seçemez), tür + sıra ve CSS tekil
    check('2. Sil: tür + sıra #2', find(remove, 'target')?.value.index === 2 && find(remove, 'target')?.matches === 1, brief(remove));
    check('2. Sil: test id iki eşleşme', find(remove, 'testId')?.value.attr === 'data-testid' && find(remove, 'testId')?.value.value === 'delete-row' && find(remove, 'testId')?.matches === 2, brief(remove));
    check('2. Sil: rol iki eşleşme', find(remove, 'role')?.matches === 2, brief(remove));
    check('2. Sil: CSS tekil', find(remove, 'css')?.matches === 1, brief(remove));

    // Form alanı: etiket, name, id; yazı locator'ı yok
    check('kullanıcı adı: etiket "Kullanıcı adı" tekil', find(user, 'label')?.value === 'Kullanıcı adı' && find(user, 'label')?.matches === 1, brief(user));
    check('kullanıcı adı: id ve name', find(user, 'id')?.value === 'u' && find(user, 'name')?.value === 'user', brief(user));
    check('kullanıcı adı: rol textbox "Kullanıcı adı"', find(user, 'role')?.value.role === 'textbox' && find(user, 'role')?.value.name === 'Kullanıcı adı', brief(user));
    check('kullanıcı adı: yazı locator\'ı yok, tarifte değer yok', !find(user, 'text') && !JSON.stringify(user?.profile).includes('emir'), brief(user));
    check('şifre hiçbir yere girmez', pass?.value === '******' && !JSON.stringify(s).includes(PASSWORD), brief(pass));

    // Etkileşimsiz başlık: tür + sıra yok, yazı var
    check('başlık: tür + sıra yok, yazı h1 "Başlık" tekil', !find(title, 'target') && find(title, 'text')?.value.tag === 'h1' && find(title, 'text')?.matches === 1, brief(title));
    check('eski alanlar yerinde (target, selector)', save?.target?.key === 'button:Kaydet' && Boolean(save?.selector), JSON.stringify({ target: save?.target, selector: save?.selector }));

    // ---- 2) Panelde oynatma: sayfa değişti, Kaydet'in türü artık "button:save-button" ----
    changed = true;
    await panel.evaluate(async (ids) => {
      document.getElementById('scenario').open = true;
      await createScenario({ name: 'Locator', planner: { engine: 'manual' }, runs: [ids] });
      scenarioRun = 0;
      renderScenario();
    }, s.edges.map((e) => e.id));
    await panel.evaluate((pw) => {
      const input = document.querySelector('#replay-secrets input');
      input.value = pw;
      input.dispatchEvent(new Event('input'));
      document.getElementById('replay-slow').checked = false;
    }, PASSWORD);
    await page.goto(base);
    await page.bringToFront();
    await sleep(800);
    await panel.evaluate(() => { replayResult = null; document.getElementById('btn-replay').click(); });
    await skipCleanup(panel);
    await sleep(800);
    if (await panel.evaluate(() => !document.getElementById('replay-check').hidden)) await panel.evaluate(() => document.getElementById('btn-replay-anyway').click());
    await panel.waitForFunction(() => replayResult && !replay, null, { timeout: 60000 });
    const result = await panel.evaluate(() => ({ status: replayResult.status, steps: replayResult.steps.map((x) => ({ status: x.status, error: x.error ?? null, warnings: x.warnings })) }));
    const summary = JSON.stringify(result.steps);
    const warnings = result.steps.flatMap((x) => x.warnings);
    check('panel: koşu geçti (Kaydet yeni türüyle bulundu)', result.status === 'passed', summary);
    check('panel: uyarı "tür + sıra ile bulunamadı, rol + ad ile bulundu"',
      warnings.some((w) => /"Kaydet": tür \+ sıra \(0 eşleşme\) ile bulunamadı, rol \+ ad ile bulundu \(aynı elementi gösterenler: yazı, CSS\)/.test(w)), summary);
    check('panel: diğer aksiyonlarda yedek locator uyarısı yok', warnings.filter((w) => /ile bulundu/.test(w)).length === 1, summary);
    model = await panel.evaluate(() => graphWalkerModel());
    check('konsolda hata yok', errors.length === 0, errors.join(' | '));
  } finally {
    await ctx.close();
  }

  // ---- 3) Runner (temiz tarayıcı, sayfanın yeni sürümü) ----
  const file = path.join(OUT, 'locators.json');
  fs.writeFileSync(file, JSON.stringify(model, null, 2));
  const secrets = path.join(OUT, 'secrets.json');
  fs.writeFileSync(secrets, JSON.stringify({ 'input:p': PASSWORD }));
  const ids = model.models[0].edges.map((e) => e.id).join(',');
  console.log(`\n=== runner (${ids})`);
  let output = '';
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(REPO, 'runner', 'run.js'), file, '--path', ids, '--secrets', secrets, '--out', path.join(OUT, 'run')]);
    child.stdout.on('data', (d) => { output += d; process.stdout.write(d); });
    child.stderr.on('data', (d) => { output += d; process.stderr.write(d); });
    child.on('exit', resolve);
  });
  check('runner: geçti (Kaydet rol + ad ile bulundu)', code === 0, `çıkış kodu ${code}`);
  const report = fs.readdirSync(path.join(OUT, 'run'), { recursive: true }).filter((f) => /\.(json|html|md|txt)$/.test(f))
    .map((f) => fs.readFileSync(path.join(OUT, 'run', f), 'utf8')).join('\n') + output;
  check('runner: raporda yedek locator uyarısı', /tür \+ sıra \(0 eşleşme\) ile bulunamadı, rol \+ ad ile bulundu/.test(report));
  server.close();
  console.log(failures ? `\n${failures} kontrol başarısız` : '\nTüm kontroller geçti');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
