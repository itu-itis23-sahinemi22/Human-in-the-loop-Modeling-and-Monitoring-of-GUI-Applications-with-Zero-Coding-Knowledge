// =============================================================================
// actions.js — AKSİYONLARI TEKRAR OYNATMAK
// -----------------------------------------------------------------------------
// Edge'in kaydedilen tarayıcı aksiyonları (properties.uiActions) Playwright ile tekrar
// oynatılır. Her tipin karşılığı: docs/04-veri-modeli.md > Aksiyon.
// Element, kayıttaki bütün locator'larıyla öncelik sırasıyla aranır (eklentinin fingerprint.js >
// resolveLocators; ilk sırada "bu türün ekrandaki n'incisi"). Bkz. elementOf.
// =============================================================================

import { dynamicTargetNote, urlKey } from './state.js';

// run: { timeout, secrets, viewport, setViewport(viewport), warn(text), context, pages, page,
//        track(page), activate(page), forget(page), cdp(page) } (bkz. run.js > createRun)
export async function playAction(page, action, run) {
  switch (action.type) {
    case 'click': return pointer(page, action, run, (element, at) => element.click({ ...at, timeout: run.timeout }));
    // Hızlı art arda tıklama: Playwright basıp bırakmaları arada beklemeden, artan clickCount'la gönderir.
    // bot işaretliyse hepsi bir anda (botClick).
    case 'multiclick':
      if (action.bot) return botClick(page, action, run);
      return pointer(page, action, run, (element, at) => element.click({ ...at, clickCount: action.count, timeout: run.timeout }));
    case 'contextmenu': return pointer(page, action, run, (element, at) => element.click({ ...at, button: 'right', timeout: run.timeout }));
    case 'hover': return pointer(page, action, run, (element, at) => element.hover({ ...at, timeout: run.timeout }));
    case 'focus': return (await elementOf(page, action, run)).focus();
    case 'input': return fill(await elementOf(page, action, run, true), valueOf(action, run.secrets), run, action);
    case 'enter': return (await elementOf(page, action, run)).press('Enter', { timeout: run.timeout });
    case 'key': return pressKey(page, action, run);
    case 'scroll': return scroll(page, action);
    case 'navigate': return page.goto(action.url);
    case 'history': return history(page, action);
    case 'reload': return page.reload();
    case 'resize': return run.setViewport({ ...run.viewport, ...action.viewport });
    case 'zoom': return run.setViewport(action.viewport ?? zoomed(run.viewport, action));
    // Kayıttaki bekleme. Ekranı değiştiren bekleme (oturum zaman aşımı) biraz geç sonuçlansa
    // da doğrulamadaki tekrar deneme onu yakalar.
    case 'wait': return page.waitForTimeout(action.ms);
    case 'tab': return tab(action, run);
    case 'select': return selectText(page, action, run);
    case 'drag': return dragAndDrop(page, action, run);
    case 'clipboard': return clipboard(page, action, run);
    // Oynatılamayan aksiyon çalıştırmayı durdurmaz: atlanır, uyarı yazılır (bugün böyle bir kayıt türü yok).
    // Gerçekten gerekliyse adım doğrulamada kalır (panelde sidepanel/replay.js > skipAction).
    default: return run.warn(`"${action.label}": "${action.type}" aksiyonu runner'da henüz oynatılamıyor; atlandı.`);
  }
}

// Pano (panelde sidepanel/replay.js > clipboard; sayfadaki yardımcılar eklentinin fingerprint.js > PANO):
// kopyala / kes gerçek kısayolla (Ctrl ya da macOS'ta Cmd); yapıştır kullanıcının panosuna dokunmadan,
// kayıttaki metinle 'paste' olayı ve sayfa engellemediyse metnin yazılmasıyla. Sayfanın işlemi engelleyip
// engellemediği kayıttakiyle karşılaştırılır; farklıysa uyarı yazılır, durmaz.
const CLIPBOARD_WAIT_MS = 500;

async function clipboard(page, action, run) {
  const verb = { copy: 'kopyalama', cut: 'kesme', paste: 'yapıştırma' }[action.operation] ?? action.operation;
  const verbObject = { copy: 'kopyalamayı', cut: 'kesmeyi', paste: 'yapıştırmayı' }[action.operation] ?? action.operation;
  let blocked;
  if (action.operation === 'paste') {
    let text = action.text ?? '';
    if (text === '******') {
      text = run.secrets[action.target?.key] ?? run.secrets[action.selector] ?? '';
      if (!text) run.warn(`"${action.label}": yapıştırılan metin maskeli (******) ve --secrets dosyasında yok; boş metinle yapıştırıldı.`);
    }
    if (action.target?.index || action.selector) await (await elementOf(page, action, run)).focus();
    ({ blocked } = await page.evaluate((t) => window.__graphRecorder.firePaste(document.activeElement, t), text));
    if (!blocked && text) await page.keyboard.insertText(text);
  } else {
    await page.evaluate(() => window.__graphRecorder.watchClipboard());
    await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+${action.operation === 'cut' ? 'X' : 'C'}`);
    const deadline = Date.now() + CLIPBOARD_WAIT_MS;
    let seen = null;
    while (!(seen = await page.evaluate(() => window.__graphRecorder.clipboardSeen())) && Date.now() < deadline) await page.waitForTimeout(50);
    if (!seen) return run.warn(`"${action.label}": sayfada ${verb} olmadı (seçili bir şey yok mu?).`);
    ({ blocked } = seen);
  }
  if (Boolean(blocked) !== Boolean(action.blocked)) {
    run.warn(`"${action.label}": kayıtta sayfa ${verbObject} ${action.blocked ? 'engellemişti' : 'engellememişti'}, oynatmada ${blocked ? 'engelledi' : 'engellemedi'}.`);
  }
}

// Sürükle-bırak (panelde sidepanel/replay.js > drag): fare tutulan elementin ortasında basılır,
// bırakılacak noktaya adım adım götürülür ve bırakılır. Bırakılacak nokta kayıttaki bırakılan
// elementin içinde aynı konum (to); element bulunamazsa ya da to yoksa tutulan noktadan kayıttaki
// mesafe (dx, dy). Playwright'ın faresi Chromium'da HTML5 sürüklemeyi (draggable) de kendisi yürütür.
const DRAG_STEPS = 10;
const DROP_TIMEOUT_MS = 2000; // bırakılacak element bu kadar aranır, sonra mesafe kullanılır

async function dragAndDrop(page, action, run) {
  const source = await elementOf(page, action, run);
  await source.hover({ timeout: run.timeout }); // görünür, sabit, üstü kapalı değil; ekrana kaydırılır
  const box = await source.boundingBox();
  if (!box) throw new Error(`"${action.label}" elementinin yeri ölçülemedi.`);
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  let to = null;
  if (action.to) {
    const drop = await elementOf(page, { ...action.to, label: `${action.label} (bırakılacak yer)` }, { ...run, timeout: DROP_TIMEOUT_MS }).catch(() => null);
    const area = await drop?.boundingBox();
    const within = (at, size) => Math.min(Math.max(at ?? size / 2, 0), Math.max(size - 1, 0));
    const point = area && { x: area.x + within(action.to.x, area.width), y: area.y + within(action.to.y, area.height) };
    // Ekranın dışındaysa kullanılmaz: ekrana kaydırmak tutulan elementi yerinden oynatırdı (panelde de böyle)
    const view = run.viewport ?? { width: Infinity, height: Infinity };
    if (point && point.x >= 0 && point.y >= 0 && point.x < view.width && point.y < view.height) {
      to = point;
    } else {
      run.warn(`"${action.label}": bırakılacak yer bulunamadı; kayıttaki mesafe (${action.dx}, ${action.dy}) kullanıldı.`);
    }
  }
  to ??= { x: from.x + (action.dx ?? 0), y: from.y + (action.dy ?? 0) };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: DRAG_STEPS });
  await page.mouse.up();
}

// Metin seçme: kayıttaki seçim sayfada kurulur (eklentinin fingerprint.js > selectRecordedText;
// panelde sidepanel/replay.js > selectText). Element ya da metin bulunamazsa uyarı yazılır, durmaz.
async function selectText(page, action, run) {
  let element;
  try {
    element = await elementOf(page, action, run);
  } catch {
    return run.warn(`"${action.label}": seçimin yapıldığı element bulunamadı; seçim kurulmadı.`);
  }
  const recorded = { text: action.text, start: action.start ?? null, end: action.end ?? null };
  const selected = await element.evaluate((el, arg) => window.__graphRecorder.selectRecordedText(el, arg), recorded);
  if (!selected) run.warn(`"${action.label}": seçilen metin sayfada bulunamadı; seçim kurulmadı.`);
}

// Aksiyonun elementi: locator'lar öncelik sırasıyla, ilk tekil eşleşen (eklentinin fingerprint.js >
// resolveLocators; panelde de aynısı). Element sayfa durulduktan sonra da gelebilir: timeout boyunca
// tekrar denenir. İlk locator tutmayıp başkası bulduysa uyarı yazılır (hangileri tutmadı, hangisiyle
// bulundu). hidden: görünmeyen checkbox / radio da kabul edilir (yalnızca doldurma; bkz. checkHidden).
async function elementOf(page, action, run, hidden = false) {
  return (await locateElement(page, action, run, hidden)).element;
}

// Fareyle yapılan aksiyon (tıkla, çoklu tıkla, sağ tık, üzerine gel): do(element, at). at, elementin
// kullanıcının oynatmada gösterdiği noktayla bulunduğunda tıklanacak yerdir ({ position }; Playwright'ın
// elemente göre konumu); yoksa boştur ve Playwright elementin ortasına tıklar.
async function pointer(page, action, run, act) {
  const { element, position } = await locateElement(page, action, run);
  return act(element, position ? { position } : {});
}

// { element, position }. Bulunamazsa hata: denenen locator'lar ve sayfadaki benzer elementler (panel bu
// durumda kullanıcıya sorar; runner soramaz, raporda adaylar görünür: fingerprint.js > candidateList).
async function locateElement(page, action, { timeout, warn }, hidden = false) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = await resolveElement(page, action);
    if (found?.element) {
      if (found.note) warn(found.note);
      const dynamic = dynamicTargetNote(action); // kayıtta dinamik alandaki element
      if (dynamic) warn(dynamic);
      return { element: found.element, position: found.position };
    }
    if (hidden && action.selector && !action.target?.index) {
      const locator = page.locator(action.selector).first();
      if (await isCheckbox(locator)) return { element: locator, position: null };
    }
    if (Date.now() > deadline) {
      throw new Error(`"${action.label}" elementi bulunamadı (denenenler: ${found?.tried ?? 'sayfaya ulaşılamadı'}). ${await candidatesText(page, action)}`);
    }
    await page.waitForTimeout(200);
  }
}

// Hata mesajı için sayfadaki adaylar: 'Benzeyen elementler: button "Log in" (önerilen; aynı ad, …), …'.
async function candidatesText(page, { target, selector, locators, preferred, label, profile }) {
  const list = await page.evaluate((ref) => window.__graphRecorder?.candidateList(ref) ?? null, { target, selector, locators, preferred, label, profile })
    .catch(() => null);
  if (!list) return '';
  if (!list.length) return 'Ekranda ona benzeyen bir element yok; ekran beklenen ekran olmayabilir.';
  return `Benzeyen elementler: ${list.map((c, i) => `${c.label} (${[...(i === 0 ? ['önerilen'] : []), c.reasons.join(', ')].join('; ')})`).join(', ')}.`;
}

// Sayfada resolveLocators: { element (ElementHandle ya da null), position, note, tried }. Sayfa değişiyorsa
// null. position: element noktayla bulunduysa tıklanacak yer, elementin dolgu kutusunun sol üstüne göre.
async function resolveElement(page, { target, selector, locators, preferred, label }) {
  try {
    const handle = await page.evaluateHandle((ref) => {
      const found = window.__graphRecorder?.resolveLocators(ref);
      if (!found) return null;
      let position = null;
      if (found.point) {
        const box = found.el.getBoundingClientRect();
        position = { x: found.point.x - box.left - found.el.clientLeft, y: found.point.y - box.top - found.el.clientTop };
      }
      return { el: found.el, position, note: found.note, tried: found.tried };
    }, { target, selector, locators, preferred, label });
    const info = await handle.evaluate((h) => h && { note: h.note, tried: h.tried, position: h.position });
    const el = info ? await handle.getProperty('el') : null;
    await handle.dispose();
    const element = el?.asElement() ?? null;
    if (el && !element) await el.dispose();
    return info && { element, ...info };
  } catch (error) {
    if (/Execution context was destroyed|Cannot find context/.test(error.message)) return null; // sayfa değişiyor
    throw error;
  }
}

// BOT TIKLAMA (çoklu tıklamada bot işaretliyse; panelde replay.js > click): Playwright her basıp
// bırakmayı, sayfa bir öncekini işledikten sonra gönderir; sayfa arada tepki verebilir (ör. butonu
// kapatır). Bot ya da makro beklemez: basıp bırakmalar DevTools protokolüne sırayla ama cevapları
// beklenmeden yazılır, sayfa ilk tıklamaya tepki veremeden ötekiler de gelir (çift sipariş, çift
// gönderim gibi hatalar böyle görülür). clickCount yine artar (sayfa dblclick'i de görür).
async function botClick(page, action, run) {
  const { element, position } = await locateElement(page, action, run);
  await element.hover({ ...(position && { position }), timeout: run.timeout }); // tıklamadaki gibi: görünür, sabit, üstü kapalı değil
  const box = await element.boundingBox();
  if (!box) throw new Error(`"${action.label}" elementinin yeri ölçülemedi.`);
  // Kullanıcının gösterdiği nokta (yaklaşık: kenarlık kalınlığı kadar kayabilir) ya da elementin ortası
  const at = position ? { x: box.x + position.x, y: box.y + position.y } : { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const cdp = run.cdp(page);
  const sent = [];
  for (let clickCount = 1; clickCount <= action.count; clickCount++) {
    sent.push(cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount }));
    sent.push(cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount }));
  }
  await Promise.all(sent); // hepsi yola çıktı; şimdi cevaplar beklenir
}

// Şifre alanları kayıtta "******" olarak saklanır (content.js > MASK_PASSWORDS). Gerçek değer
// secrets dosyasından gelir: { "input:password": "..." }; anahtar hedefin türü ya da selector.
function valueOf(action, secrets) {
  if (action.value !== '******') return action.value;
  const secret = secrets[action.target?.key] ?? secrets[action.selector];
  if (secret === undefined) {
    throw new Error(`"${action.label}" değeri maskeli (******). Gerçek değeri --secrets dosyasında "${action.target?.key ?? action.selector}" anahtarıyla verin.`);
  }
  return secret;
}

// Kayıttaki değer alanın türüne göre: metin (fill), açılır liste (seçenek değeri), checkbox /
// radio (işaretli mi). Zengin metin editörüne (contenteditable) de fill yazar.
async function fill(element, value, { timeout, warn }, action) {
  const kind = await element.evaluate((el) => (el.tagName === 'SELECT' ? 'select' : el.type === 'checkbox' || el.type === 'radio' ? 'check' : 'fill'));
  if (kind === 'select') return element.selectOption(String(value), { timeout });
  if (kind === 'check') {
    if (await element.isVisible()) return element.setChecked(Boolean(value), { timeout });
    return checkHidden(element, Boolean(value), action, warn);
  }
  return element.fill(String(value), { timeout });
}

// GİZLİ CHECKBOX / RADIO (panelde sidepanel/replay.js > checkHidden, sayfadaki kural content.js >
// hiddenToggle): bazı siteler menü ya da arama kutusunun açık / kapalı durumunu görünmeyen
// (display:none) bir checkbox'ta tutar; onu label ya da sitenin kendi kodu değiştirir, kayıt
// 'change' olayını kaydeder (hedefin index'i null). Playwright görünmeyen elemente tıklamaz.
// Checkbox kayıttaki durumdaysa yapılacak bir şey yoktur (önceki aksiyon ya da site kurmuştur);
// değilse sayfanın içinden tıklanır (el.click(): sayfa 'change' olayını görür), uyarı yazılır.
async function checkHidden(element, value, action, warn) {
  const { clicked, checked } = await element.evaluate((el, value) => {
    const clicked = el.checked !== value;
    if (clicked) el.click();
    return { clicked, checked: el.checked };
  }, value);
  if (checked !== value) throw new Error(`"${action.label}" gizli checkbox ${value ? 'işaretlenemedi' : 'işareti kaldırılamadı'} (selector: ${action.selector}).`);
  if (clicked) warn(`"${action.label}": checkbox ekranda görünmüyor (gizli); fareyle tıklanamadığı için sayfanın içinden ${value ? 'işaretlendi' : 'işareti kaldırıldı'}.`);
}

// Seçicinin bulduğu element bir checkbox / radio mu (görünmese de)? Yoksa hemen false.
async function isCheckbox(locator) {
  if (!(await locator.count().catch(() => 0))) return false;
  return locator.evaluate((el) => el.type === 'checkbox' || el.type === 'radio', null, { timeout: 1000 }).catch(() => false);
}

// Tuş, kayıttaki gibi Playwright biçimindedir ("Escape", "Control+Enter"); count kez basılır.
// Hedef yoksa (odakta bir element yoktu) sayfaya basılır.
async function pressKey(page, action, run) {
  const element = action.target || action.selector ? await elementOf(page, action, run) : null;
  for (let i = 0; i < (action.count ?? 1); i++) {
    if (element) await element.press(action.key, { timeout: run.timeout });
    else await page.keyboard.press(action.key);
  }
}

// Kayıt kaydırmanın vardığı konumu saklar; konum mutlak olduğu için doğrudan oraya gidilir.
// 'instant': sayfa yumuşak kaydırma kullansa da konum hemen varılır.
async function scroll(page, { selector, x, y }) {
  const to = { left: x, top: y, behavior: 'instant' };
  if (selector) await page.locator(selector).first().evaluate((box, to) => box.scrollTo(to), to);
  else await page.evaluate((to) => window.scrollTo(to), to);
}

// Geri/İleri: kayıt yönü bilmez (ikisi de "Back" etiketlidir), varılan adresi bilir. Önce
// geri gidilir; adres tutmazsa ileri denenir, o da tutmazsa adrese doğrudan gidilir.
async function history(page, { url }) {
  await page.goBack();
  if (page.url() === url) return;
  await page.goForward(); // geri gidilen adım
  await page.goForward();
  if (page.url() !== url) await page.goto(url);
}

// Eski kayıtlarda yakınlaştırmanın vardığı boyut yoktur: oranlardan hesaplanır. Yakınlaştırma
// CSS piksel boyutunu oranla küçültür, piksel oranını aynı oranla büyütür.
function zoomed({ width, height, devicePixelRatio }, { zoom, fromZoom }) {
  const scale = zoom / fromZoom;
  return { width: Math.floor(width / scale), height: Math.floor(height / scale), devicePixelRatio: devicePixelRatio * scale };
}


// -----------------------------------------------------------------------------
// SEKMELER: kayıttaki sekme geçişleri (open / switch / close)
// -----------------------------------------------------------------------------
// Sekme sıra numarasıyla değil adresiyle (URL şablonu) bulunur: GraphWalker'ın yolu edge'leri
// kayıttaki sırayla yürümeyebilir; aynı sekmeyi açan edge iki kez geçilirse sıra numaraları
// kayardı. Aynı adreste birden fazla sekme varsa en son kullanılan seçilir.
async function tab(action, run) {
  if (action.operation === 'open') return openTab(action, run);
  if (action.operation === 'switch') {
    if (sameAddress(run.page.url(), action.url)) return; // aktif sekme kapanınca zaten buraya gelindi
    return run.activate(otherTab(action, run));
  }
  // Kapanış: aktif sekme kapandıysa Chrome'daki gibi en son kullanılan sekme öne gelir; kayıtta
  // ardından gelen 'switch' gerekirse düzeltir.
  const page = action.active ? run.page : otherTab(action, run);
  await page.close();
  run.forget(page);
  if (action.active) await run.activate(run.pages.at(-1));
}

// Sayfanın açtığı sekme (link, popup) önceki aksiyonla açılmıştır: henüz izlenmeyen sayfa ya da
// gelecek ilk sayfa. Kullanıcının açtığı sekme yeni bir sayfadır; kayıttaki adrese gidilir
// (boş sekmeyse adresi sonraki 'navigate' aksiyonu getirir).
async function openTab({ by, url }, run) {
  let page;
  if (by === 'page') {
    page = run.context.pages().find((p) => !run.pages.includes(p)) ?? await run.context.waitForEvent('page', { timeout: run.timeout });
  } else {
    page = await run.context.newPage();
    if (/^https?:/.test(url)) await page.goto(url);
  }
  await run.track(page);
  await run.activate(page);
}

// Aktif olmayan sekmelerden adresi tutan, en son kullanılan. Adres tutmuyor ama tek bir başka
// sekme varsa o (sayfa kendi içinde gezinmiş olabilir).
function otherTab(action, run) {
  const others = run.pages.filter((p) => p !== run.page);
  const page = others.filter((p) => sameAddress(p.url(), action.url)).at(-1) ?? (others.length === 1 ? others[0] : null);
  if (!page) throw new Error(`"${action.label}": ${action.url} adresinde açık bir sekme yok.`);
  return page;
}

function sameAddress(a, b) {
  try {
    return urlKey(a) === urlKey(b);
  } catch {
    return a === b;
  }
}

