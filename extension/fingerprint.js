// =============================================================================
// fingerprint.js — PARMAK İZİ (kayıt ve test ortak kullanır)
// -----------------------------------------------------------------------------
// Bir ekranın state'ini tanımlayan kod: ekranda kaydırmadan tıklanabilen etkileşimli
// elementlerin türleri ve sayıları, aksiyon hedefinin "bu türün ekrandaki n'incisi" olarak
// tutulması ve sayfanın görünen alanı. Kayıt ile test AYNI tanımı kullansın diye ayrı
// dosyadadır ve iki yerde yüklenir:
//   eklenti : manifest.json > content_scripts > js (settings.js'ten sonra, content.js'ten önce)
//   runner  : test edilen her sayfaya (runner/lib/page.js > INIT_SCRIPT)
// Panelde oynatma da sayfayı content.js üzerinden aynı fonksiyonlarla okur.
// settings.js'teki INTERACTABLE_TYPES'a dayanır. Bu dosya olay dinlemez, mesaj göndermez;
// yalnızca tanımlar. Algoritmanın detayı: docs/03-state-eslestirme.md
// =============================================================================

// Etkileşimli (tıklanabilir / doldurulabilir) olabilecek elementler: settings.js'teki TÜM
// türler. Bir elementin o an gerçekten etkileşimli sayılması için ayrıca devre dışı
// olmaması ve ekranda, kaydırmadan tıklanabilmesi gerekir: bkz. isInteractable().
// Hangi türlerin state'e gireceğini panelin Ayarlar bölümü belirler; o filtreyi
// background.js uygular (bkz. fingerprint).
const INTERACTIVE = INTERACTABLE_TYPES.map((t) => t.selector).join(', ');

// Sayfanın durulması: SETTLE_QUIET_MS boyunca DOM'un değişmemesi ve animasyonların bitmesi;
// sürekli değişen sayfada en fazla SETTLE_MAX_MS beklenir. Kayıt aksiyonun sonrasını
// (content.js > reportScreenWhenSettled), tekrar oynatma (runner ve panel) varılan ekranı bu
// sürelerle bekler (settled).
const SETTLE_QUIET_MS = 300;
const SETTLE_MAX_MS = 3000;

// Sayfa durulunca çözülen Promise (tekrar oynatırken her aksiyondan sonra beklenir).
function settled() {
  return new Promise((resolve) => {
    const observer = new MutationObserver(restart);
    const max = setTimeout(done, SETTLE_MAX_MS);
    let quiet = null;
    function restart() {
      clearTimeout(quiet);
      quiet = setTimeout(done, SETTLE_QUIET_MS);
    }
    function done() {
      observer.disconnect();
      clearTimeout(quiet);
      clearTimeout(max);
      document.removeEventListener('transitionend', restart, true);
      document.removeEventListener('animationend', restart, true);
      resolve();
    }
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    document.addEventListener('transitionend', restart, true);
    document.addEventListener('animationend', restart, true);
    restart();
  });
}

// Ekranda tıklanabilen elementlerin SAYILI kümesi (multiset): her anahtar, uyduğu
// etkileşimli türler ve ekranda kaç tane olduğu:
//   [{ key: "button:Sil", types: ["button"], count: 5 }, { key: "input:user-name", types: ["input"], count: 1 }]
// Kapsamı olan elementler için ayrıca scopes: hangi kapsam zincirinde kaç tane (scopeChain):
//   { key: "a", types: ["a"], count: 30, scopes: [{ chain: ["main#content", "div#mp-itn"], count: 12 }, …] }
// Zinciri boş olanlar listelenmez (count'un kalanı). Dinamik alan sonradan işaretlense de node'un
// sayılarından o alanın içindekiler düşülebilsin diye saklanır (settings.js > stateCounts).
// Küme değil sayılı küme: her element olası bir edge'dir; aynı butondan 5 tane olan ekran
// ile 4 tane olan ekranın edge set'i farklıdır. Türler, Ayarlar filtresi için saklanır;
// hangilerinin state'e gireceğine background karar verir (ayar sonradan değişse de eski
// node'lar yeni seçimle karşılaştırılabilir).
// viewport: kümenin alındığı görünen alan (CSS piksel) ve piksel oranı. Küme bu alana bağlıdır;
// test aynı boyutta çalıştırılır (docs/03 > Pencere boyutu ve state).
function fingerprint() {
  return { url: location.href, title: document.title, elements: countElements(interactableElements()), viewport: currentViewport() };
}

// Elementleri anahtar + tür grubuna göre sayar (yukarıdaki biçim).
function countElements(visible) {
  const groups = new Map(); // "anahtar|türler" -> { key, types, count, chains: Map("zincir" -> { chain, count }) }
  for (const el of visible) {
    const key = elementKey(el);
    const types = INTERACTABLE_TYPES.filter((t) => el.matches(t.selector)).map((t) => t.selector);
    const id = key + '|' + types.join(' ');
    const group = groups.get(id) ?? { key, types, count: 0, chains: new Map() };
    groups.set(id, group);
    group.count++;
    const chain = scopeChain(el);
    if (!chain.length) continue;
    const scope = group.chains.get(chain.join(' > ')) ?? { chain, count: 0 };
    group.chains.set(chain.join(' > '), scope);
    scope.count++;
  }
  return [...groups.values()]
    .map(({ chains, ...group }) => (chains.size ? { ...group, scopes: [...chains.values()] } : group))
    .sort((a, b) => a.key.localeCompare(b.key) || a.types.join().localeCompare(b.types.join()));
}

// Kullanıcının ŞU AN etkileşime girebileceği elementler, yani node'un edge set'i.
// Parmak izi ve konsol logu aynı listeyi kullanır.
function interactableElements() {
  return [...document.querySelectorAll(INTERACTIVE)].filter(isInteractable);
}

// Kullanıcı (ya da model üzerinden arayüzü test eden otomasyon aracı) bu elemente ŞU AN,
// sayfayı kaydırmadan tıklayabilir mi? Tıklanamayan element edge üretemez.
// Örnek: login butonu disabled olursa ya da sayfa kaydırılınca ekran dışında kalırsa
// kümeden çıkar ve sayfa yeni bir state olur.
function isInteractable(el) {
  if (el.matches(':disabled')) return false; // disabled form elemanı ya da disabled <fieldset> içinde
  if (el.closest('[aria-disabled="true"]')) return false; // özel kontroller (role="button"...)
  return isClickableOnScreen(el);
}

// Elementin ekranda kalan kısmının ortasına tıklanırsa tıklama bu elemente ulaşır mı?
// (hit test; otomasyon araçları da elementin ortasına tıklar). Tek kontrolle elenenler:
//   - ekran dışında kalanlar: kaydırınca görünecek olanlar, dışarı itilmiş kapalı menüler
//   - kaydırılabilir bir kutunun görünen alanı dışında kalanlar
//   - üstü başka bir katmanla (modal, sabit header, cookie banner) kapalı olanlar
//   - display:none, visibility:hidden, pointer-events:none ve inert olanlar
// opacity:0 elenmez: element görünmese de tıklamayı alır (ör. özel checkbox'ların altındaki input).
function isClickableOnScreen(el) {
  for (const rect of el.getClientRects()) { // birden fazla satıra bölünmüş linkte her satır ayrı parça
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, innerWidth);
    const bottom = Math.min(rect.bottom, innerHeight);
    if (left >= right || top >= bottom) continue; // bu parça ekranın dışında
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    if (hit && el.contains(hit)) return true;
  }
  return false;
}

// Bir elementin TÜRÜ (anahtarı): etiket + kimlik. Kimlik, şu sırayla ilk dolu olan:
// id > data-testid > data-test > name > aria-label > işlev metni > type.
// Örnek: "button:login-button", "input:user-name", "button:Paylaş", "a"
// Aynı anahtarlı birden fazla element olabilir (ör. her satırdaki "Sil" butonu); state
// bunları sayar, aksiyon hedefi de "bu anahtarın ekrandaki n'incisi" diye tutulur.
// Kütüphanenin ürettiği id ve name kimlik sayılmaz (bkz. isGeneratedId): sıradakine geçilir.
function elementKey(el) {
  const tag = el.tagName.toLowerCase();
  const name = stableId(el.id) || el.getAttribute('data-testid') || el.getAttribute('data-test')
    || stableId(el.getAttribute('name')) || el.getAttribute('aria-label') || functionText(el) || el.getAttribute('type') || '';
  return name ? `${tag}:${name}` : tag;
}

// ÜRETİLMİŞ KİMLİKLER: bazı kütüphaneler elementlere sayfa her açıldığında (bazen her çizimde)
// yeniden üretilen id verir. Aynı ekran her seferinde başka id'lerle gelir: kimlik sayılsalar
// aynı ekran ayrı state olur, kayıttaki hedef ve selector bir sonraki açılışta bulunamaz.
//   - React'in useId'si: ":r7e:" (React 18), "«r7e»" (19.0 / 19.1), "_r_7e_" (19.2+);
//     sunucuda üretilende R büyük ("_R_52if9_"). Başka bir id'nin içinde de olabilir
//     ("radix-:r1:", "_r_7e_-label").
//   - UUID içeren id'ler: "item-7a729e6d-6686-4db2-a187-26d37da79eff" (GitHub'ın Primer'ı).
//     UUID kalıcı bir kayıt numarası olsa bile veridir (link metni gibi), tür değildir.
//   - Ember'ın id'leri: "ember123" (LinkedIn). Sayfa her açıldığında sayaç baştan sayar, aynı
//     element başka bir sayı alır.
const GENERATED_ID = /:[rR][0-9a-z]+:|«[rR][0-9a-z]+»|_[rR]_[0-9a-z]+_|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|^ember\d+$/i;

function isGeneratedId(value) {
  return GENERATED_ID.test(value);
}

// Kimlik olarak kullanılabilecek değer: üretilmişse boş.
function stableId(value) {
  return value && !isGeneratedId(value) ? value : '';
}

// Kimliği olmayan elementin ne işe yaradığını söyleyen metin: buton yazısı ("Paylaş",
// "Kopyala"), alan etiketi ya da placeholder ("Kullanıcı adı"). Bu olmasa kimliksiz iki
// farklı buton aynı türe düşerdi. İki bilinçli istisna:
//   - Link metni kullanılmaz: çoğu zaman veridir (ürün adı, başlık); her farklı veri ayrı
//     state olurdu. Kimliksiz linkler "a" türünde toplanır, sayıları ve sıraları ayırır.
//   - Form alanının değeri asla kullanılmaz (kullanıcının yazdığı veri, şifre olabilir).
function functionText(el) {
  if (el.matches('a, [role="link"]')) return '';
  if (isFormField(el)) {
    const label = el.labels?.[0]?.innerText || el.getAttribute('placeholder') || '';
    return label.replace(/\s+/g, ' ').trim().slice(0, 40);
  }
  return visibleText(el);
}

// Aksiyonun hedefi, state ile AYNI düzeyde: anahtar (tür) + ekranda görünen aynı anahtarlı
// elementler arasındaki sırası (1'den, DOM sırası). State de tür sayılarıyla tanımlı olduğu
// için (bkz. fingerprint) aynı state sayılan her ekranda "bu türün n'incisi" de bulunur.
// Tekrar oynatırken önce bu hedef, bulunamazsa selector kullanılır. Element o an ekranda
// tıklanabilir değilse index null'dır.
// Dinamik alan varken (dynamicScopes) alanın DIŞINDAKİ element alanın içindekiler sayılmadan
// numaralanır: alan büyüyüp küçülse de sırası kaymaz. Hedef bunu outside'da taşır (sayılmayan
// alanlar); oynatma alanları bilmeden aynı sırayı bulur (targetElement). Alanın içindeki element
// her zamanki gibi bütün elementler arasında numaralanır (içerik değişince sırası zaten tutmaz) ve
// hedef alanın adını region'da taşır: aksiyon kaydedilir ama uyarılır (panel, oynatma, runner; plan > S8).
function targetOf(el, visible = interactableElements(), scopes = dynamicScopes) {
  const key = elementKey(el);
  const region = scopes.length ? scopeChain(el).find((name) => scopes.includes(name)) ?? null : null;
  const outside = scopes.length && !region ? scopes : null;
  const index = visible.filter((x) => elementKey(x) === key && !(outside && inScopes(x, outside))).indexOf(el);
  return { key, index: index >= 0 ? index + 1 : null, ...(outside && { outside: [...outside] }), ...(region && { region }) };
}

// targetOf'un tersi: hedefin şu anki ekrandaki elementi, yoksa null. Runner aksiyonu
// tekrar oynatırken elementi bununla bulur.
function targetElement({ key, index, outside }) {
  if (!index) return null;
  return interactableElements().filter((el) => elementKey(el) === key && !(outside?.length && inScopes(el, outside)))[index - 1] ?? null;
}

// Kayıtta geçerli dinamik alanlar (graph geneli + şu anki node'unkiler; settings.js > regionsOf).
// Eklentide content.js storage'dan doldurur (background.js > save: recordScopes). Runner'da boş kalır:
// hedef alanları kendi taşır (outside).
let dynamicScopes = [];

// Element bu kapsamlardan birinin içinde mi (kapsam zincirinde adı geçiyor mu)?
function inScopes(el, scopes) {
  return scopeChain(el).some((name) => scopes.includes(name));
}

// Sayfanın görünen alanı: CSS piksel boyutu ve piksel oranı (yakınlaştırmayı da içerir).
function currentViewport() {
  return { width: innerWidth, height: innerHeight, devicePixelRatio };
}

// Metin girilen / seçim yapılan alanlar. Butonlar (submit, button...) bu gruba girmez.
function isFormField(el) {
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName === 'INPUT') return !['button', 'submit', 'reset', 'image'].includes(el.type);
  return false;
}

// Kullanıcının gördüğü isim: "Login", "Add to cart" gibi. Hem kimliksiz elementin türüne
// (functionText) hem de aksiyon ve edge isimlerine (content.js) girer.
function visibleText(el) {
  const text = el.getAttribute('aria-label') || el.innerText || el.value
    || el.getAttribute('title') || el.querySelector?.('img[alt]')?.alt || '';
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 40);
}


// -----------------------------------------------------------------------------
// LOCATOR'LAR: bir elementi bulmanın bütün yolları (docs/04 > Aksiyon > locators)
// -----------------------------------------------------------------------------
// Kayıt her element aksiyonunda elementin bütün locator'larını saklar, tek bir selector'ı değil.
// Bir site bir yolu bozsa da (LinkedIn'in her açılışta değişen ember id'leri, değişen buton yazısı)
// diğerleri elementi bulur. Her locator'ın yanında kayıt anında sayfada KAÇ elementle eşleştiği
// durur (matches): 1 tekil ve güçlüdür, fazlası elementi tek başına seçemez. Locator'lar öncelik
// sırasıyladır (LOCATOR_KINDS); oynatma bu sırayla dener.
//   { kind: 'target', value: { key, index } }   türün ekrandaki n'incisi (state ile aynı düzey)
//   { kind: 'testId', value: { attr, value } }  data-testid / data-test / data-cy / data-qa
//   { kind: 'id',     value: 'login-button' }   üretilmiş değilse (isGeneratedId)
//   { kind: 'role',   value: { role, name } }   rol + erişilebilir ad (Playwright'ın getByRole'ü gibi)
//   { kind: 'label',  value: 'Kullanıcı adı' }  form alanının etiketi ya da placeholder'ı
//   { kind: 'name',   value: 'user-name' }      name niteliği (üretilmiş değilse)
//   { kind: 'text',   value: { tag, text } }    elementin görünen yazısı (linkler dahil)
//   { kind: 'css',    value: '#user-name' }     tekil CSS selector (cssSelector)
//   { kind: 'point',  value: { x, y } }         ekrandaki nokta; kayıt üretmez, yalnızca kullanıcı
//                                               oynatmada gösterirse yazılır (docs: plan > C)
// Ayrıca elementin tarifi (profileOf) saklanır: hiçbir locator tutmadığında oynatma ekrandaki
// elementleri buna benzerliğine göre sıralar.
const LOCATOR_KINDS = ['target', 'testId', 'id', 'role', 'label', 'name', 'text', 'css', 'point'];
const TEST_ID_ATTRS = ['data-testid', 'data-test', 'data-cy', 'data-qa'];
const LOCATOR_TEXT_MAX = 80; // daha uzun yazı veridir (paragraf, kart içeriği): text locator'ı olmaz

// Aksiyona eklenen alanlar: { locators, profile }. visible: ekrandaki etkileşimli elementler
// (çağıran zaten hesapladıysa tekrar hesaplanmasın).
function locatorFields(el, visible = interactableElements()) {
  return { locators: locatorsOf(el, visible), profile: profileOf(el) };
}

function locatorsOf(el, visible = interactableElements()) {
  const found = [];
  const add = (kind, value) => found.push({ kind, value, matches: locatorMatches({ kind, value }).length });
  if (el.matches(INTERACTIVE)) {
    const target = targetOf(el, visible);
    if (target.index) add('target', target);
  }
  const testAttr = TEST_ID_ATTRS.find((attr) => el.getAttribute(attr));
  if (testAttr) add('testId', { attr: testAttr, value: el.getAttribute(testAttr) });
  if (stableId(el.id)) add('id', el.id);
  const role = roleOf(el);
  const name = accessibleName(el);
  if (role && name) add('role', { role, name });
  const label = isFormField(el) ? formLabel(el) : '';
  if (label) add('label', label);
  if (stableId(el.getAttribute('name'))) add('name', el.getAttribute('name'));
  const text = isFormField(el) ? '' : locatorText(el); // alanın değeri asla (şifre olabilir)
  if (text) add('text', { tag: el.tagName.toLowerCase(), text });
  add('css', cssSelector(el));
  return found;
}

// Locator'ın şu an sayfada eşleştiği, çizilmiş elementler (belge sırasıyla). Hem kayıt (matches)
// hem oynatma kullanır.
function locatorMatches({ kind, value }) {
  const query = (selector) => {
    try {
      return [...document.querySelectorAll(selector)];
    } catch {
      return [];
    }
  };
  let all = [];
  switch (kind) {
    case 'target': all = [targetElement(value)].filter(Boolean); break;
    case 'testId': all = query(`[${value.attr}="${CSS.escape(value.value)}"]`); break;
    case 'id': all = query(`[id="${CSS.escape(value)}"]`); break;
    case 'name': all = query(`[name="${CSS.escape(value)}"]`); break;
    case 'css': all = query(value); break;
    case 'role': all = query(`${INTERACTIVE}, [role]`).filter((el) => roleOf(el) === value.role && accessibleName(el) === value.name); break;
    case 'label': all = query('input, textarea, select').filter((el) => isFormField(el) && formLabel(el) === value); break;
    case 'text': all = query(value.tag).filter((el) => !isFormField(el) && locatorText(el) === value.text); break;
    case 'point': {
      const hit = document.elementFromPoint(value.x, value.y);
      all = hit ? [hit.closest(INTERACTIVE) || hit] : [];
      break;
    }
    default: all = [];
  }
  return all.filter(isDrawn);
}

// OYNATMADA ELEMENTİ BULMAK (panelde content.js > replayElement, runner'da lib/actions.js > elementOf):
// locator'lar öncelik sırasıyla denenir, ilk TEKİL eşleşen kazanır. Birden fazla elementle eşleşen
// locator elementi seçemez, atlanır. ref: aksiyonun { target, selector, locators, preferred, label }'ı.
// preferred: kullanıcının oynatmada seçtiği locator türü (plan > C); varsa önce o denenir.
// 'point' (ekrandaki nokta) yalnızca kullanıcı gösterdiyse vardır ve yalnızca ilk sıradaysa denenir.
// Döner:
//   { el, kind, first, note, tried }  bulundu. first: listedeki ilk locator mıydı; değilse note adıma
//                                     yazılacak uyarıdır (hangileri tutmadı, hangisiyle bulundu, başka
//                                     hangi locator'lar aynı elementi gösteriyor). Nokta ile bulunduysa
//                                     point: { x, y } (tıklanacak yer) ve note her zaman vardır.
//   { el: null, tried }               bulunamadı
// tried: denenenler ve eşleşme sayıları, okunur metin ("tür + sıra 0, rol + ad 2, CSS 0").
const LOCATOR_NAMES = { target: 'tür + sıra', testId: 'test id', id: 'id', role: 'rol + ad', label: 'etiket', name: 'name', text: 'yazı', css: 'CSS', point: 'nokta' };

function resolveLocators(ref) {
  const list = actionLocators(ref);
  const tried = [];
  const triedText = () => tried.map((t) => `${LOCATOR_NAMES[t.kind] ?? t.kind} ${t.matches}`).join(', ') || 'locator yok';
  for (const [i, locator] of list.entries()) {
    if (locator.kind === 'point' && i > 0) continue;
    const found = locatorMatches(locator);
    tried.push({ kind: locator.kind, matches: found.length });
    if (found.length !== 1) continue;
    const el = found[0];
    // Nokta: her oynatmada uyarılır; tıklama elementin ortasına değil bu noktaya yapılır (point).
    if (locator.kind === 'point') {
      const { x, y } = locator.value;
      const note = `"${ref.label ?? ''}": oynatmada gösterilen noktaya (${Math.round(x)}, ${Math.round(y)}) koordinatla tıklandı; sayfa düzeni değişirse yanlış yere tıklar (önerilmez).`;
      return { el, kind: 'point', point: { x, y }, first: true, note, tried: triedText() };
    }
    if (i === 0) return { el, kind: locator.kind, first: true, note: null, tried: triedText() };
    const failed = tried.slice(0, -1).map((t) => `${LOCATOR_NAMES[t.kind] ?? t.kind} (${t.matches} eşleşme)`).join(', ');
    const agree = list.slice(i + 1).filter((l) => l.kind !== 'point' && locatorMatches(l).includes(el)).map((l) => LOCATOR_NAMES[l.kind] ?? l.kind);
    const note = `"${ref.label ?? ''}": ${failed} ile bulunamadı, ${LOCATOR_NAMES[locator.kind] ?? locator.kind} ile bulundu`
      + (agree.length ? ` (aynı elementi gösterenler: ${agree.join(', ')}).` : '.');
    return { el, kind: locator.kind, first: false, note, tried: triedText() };
  }
  return { el: null, tried: triedText() };
}

// ADAYLAR: hiçbir locator elementi tekil bulamadığında oynatma kullanıcıya sorar (plan > C); seçenekler
// buradan gelir. İki kaynak:
//   1. Birden fazla elementle eşleşen locator'ların elementleri ("Sil" yazısı 2 butonda): her biri, onu
//      gösteren locator başına puan alır.
//   2. Benzerlik: ekrandaki (çizilmiş) etkileşimli elementler ve kayıttaki elementle aynı etiketli
//      elementler, kayıttaki tarife (profile) göre puanlanır.
// Puanlar (açıklanabilir olsun diye sabit): aynı ad 4, benzer ad 3, aynı etiket 2, aynı rol 2, aynı
// kalıpta id 2 ("ember123" ~ "ember456"), aynı alanda 2, aynı yerde 2 / yakın 1, ortak class başına 1
// (en fazla 3), eşleşen locator başına 3. CANDIDATE_MIN_SCORE'un altındakiler aday sayılmaz: hiç aday
// yoksa ekran beklenen ekran olmayabilir. En yüksek puanlı CANDIDATE_LIMIT aday döner, ilki önerilendir.
// Döner: [{ el, score, reasons: ['aynı ad', 'yakın', …] }]
const CANDIDATE_MIN_SCORE = 5;
const CANDIDATE_LIMIT = 3;
const CANDIDATE_POOL = 2000; // en fazla bu kadar element puanlanır (çok büyük sayfalar)

function locatorCandidates(ref, profile = ref.profile) {
  const found = new Map(); // el -> { score, reasons }
  const bump = (el, points, reason) => {
    const entry = found.get(el) ?? { score: 0, reasons: [] };
    entry.score += points;
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
    found.set(el, entry);
  };
  for (const locator of actionLocators(ref)) {
    if (locator.kind === 'point') continue;
    const matches = locatorMatches(locator);
    if (matches.length > 1 && matches.length <= 20) for (const el of matches) bump(el, 3, `${LOCATOR_NAMES[locator.kind] ?? locator.kind} eşleşiyor`);
  }
  if (profile) {
    const pool = new Set([...document.querySelectorAll(INTERACTIVE)].slice(0, CANDIDATE_POOL));
    for (const el of [...document.querySelectorAll(profile.tag || '*')].slice(0, 500)) pool.add(el);
    for (const el of pool) {
      if (!isDrawn(el) || el.matches(':disabled')) continue;
      for (const [points, reason] of similarity(profile, el)) bump(el, points, reason);
    }
  }
  return [...found].map(([el, entry]) => ({ el, ...entry }))
    .filter((c) => c.score >= CANDIDATE_MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, CANDIDATE_LIMIT);
}

// Adaylar okunur metin olarak: [{ label, score, reasons }]. Runner'ın raporu kullanır (panelde
// content.js > findCandidates elementleri de saklar).
function candidateList(ref, profile = ref.profile) {
  return locatorCandidates(ref, profile).map(({ el, score, reasons }) => ({ label: candidateLabel(el), score, reasons }));
}

// 'button "Log in"' ya da 'input "E-posta"': etiket ve kullanıcının gördüğü ad. Form alanında
// etiketi (formLabel), değeri asla (şifre olabilir).
function candidateLabel(el) {
  const name = isFormField(el) ? formLabel(el) || el.getAttribute('name') || '' : visibleText(el);
  return `${el.tagName.toLowerCase()}${name ? ` "${name}"` : ''}`;
}

// Kayıttaki tarif ile bir elementin benzerliği: [[puan, neden], …]
function similarity(profile, el) {
  const points = [];
  const tag = el.tagName.toLowerCase();
  if (tag === profile.tag) points.push([2, 'aynı etiket']);
  const role = roleOf(el);
  if (role && role === profile.role) points.push([2, 'aynı rol']);
  const was = foldName(profile.name || profile.text || '');
  const now = foldName(accessibleName(el) || (isFormField(el) ? '' : locatorText(el)));
  if (was && now) {
    if (was === now) points.push([4, 'aynı ad']);
    else if (textSimilarity(was, now) >= 0.6) points.push([3, 'benzer ad']);
  }
  if (profile.id && el.id && profile.id !== el.id && profile.id.replace(/\d+/g, '#') === el.id.replace(/\d+/g, '#')) points.push([2, 'aynı kalıpta id']);
  const shared = (profile.classes ?? []).filter((c) => el.classList.contains(c)).length;
  if (shared) points.push([Math.min(shared, 3), 'ortak class']);
  const scope = profile.scopes?.at(-1);
  if (scope && scopeChain(el).includes(scope)) points.push([2, 'aynı alanda']);
  if (profile.rect) {
    const box = el.getBoundingClientRect();
    const dx = box.left + box.width / 2 - (profile.rect.x + profile.rect.w / 2);
    const dy = box.top + box.height / 2 - (profile.rect.y + profile.rect.h / 2);
    const distance = Math.hypot(dx, dy);
    if (distance < 40) points.push([2, 'aynı yerde']);
    else if (distance < 150) points.push([1, 'yakın']);
  }
  return points;
}

// Ad karşılaştırması için: küçük harf, Türkçe İ/ı katlanır, harf ve rakam dışı atılır ("Log in" ~ "Login").
function foldName(text) {
  return String(text).toLowerCase().replace(/̇/g, '').replace(/ı/g, 'i').replace(/[^\p{L}\p{N}]/gu, '');
}

// 0..1: 1 aynı. Düzenleme mesafesine (Levenshtein) göre.
function textSimilarity(a, b) {
  if (!a.length || !b.length) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = row;
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

// Aksiyonun locator listesi. Bu özellikten önce kaydedilmiş aksiyonda locators yoktur: liste
// target ve selector'dan kurulur (önce tür + sıra, sonra CSS; eskiden de bu sırayla aranıyordu).
function actionLocators({ locators, target, selector, preferred } = {}) {
  const list = locators?.length ? [...locators] : [
    ...(target?.index ? [{ kind: 'target', value: target }] : []),
    ...(selector ? [{ kind: 'css', value: selector }] : []),
  ];
  const at = preferred ? list.findIndex((l) => l.kind === preferred) : -1;
  if (at > 0) list.unshift(...list.splice(at, 1));
  return list;
}

// Elementin rolü: role niteliği, yoksa etiketinden (HTML'in örtük rolleri, sık kullanılanlar).
// Bilinmiyorsa boş: o elementin role locator'ı olmaz.
function roleOf(el) {
  const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0];
  if (explicit) return explicit;
  const tag = el.tagName;
  if (tag === 'A' || tag === 'AREA') return el.hasAttribute('href') ? 'link' : '';
  if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
  if (tag === 'TEXTAREA') return 'textbox';
  if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
  if (tag === 'OPTION') return 'option';
  if (tag === 'INPUT') {
    const type = el.type;
    if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
    if (type === 'checkbox' || type === 'radio') return type;
    if (type === 'range') return 'slider';
    if (type === 'number') return 'spinbutton';
    if (type === 'search') return 'searchbox';
    return ['text', 'email', 'tel', 'url', 'password', ''].includes(type) ? 'textbox' : '';
  }
  if (el.isContentEditable) return 'textbox';
  return '';
}

// Erişilebilir ad (ekran okuyucunun okuduğu ad, kısaltılmış): aria-labelledby, form alanında
// etiketi (değeri asla), diğerlerinde aria-label / yazı / title / görselin alt metni.
function accessibleName(el) {
  const ids = el.getAttribute('aria-labelledby');
  if (ids) {
    const text = ids.split(/\s+/).map((id) => document.getElementById(id)?.innerText ?? '').join(' ');
    const name = squeezeText(text);
    if (name) return name.slice(0, LOCATOR_TEXT_MAX);
  }
  if (isFormField(el)) return (squeezeText(el.getAttribute('aria-label') ?? '') || formLabel(el)).slice(0, LOCATOR_TEXT_MAX);
  return visibleText(el);
}

// Form alanının görünen adı: bağlı <label>, yoksa placeholder, yoksa title.
function formLabel(el) {
  return squeezeText(el.labels?.[0]?.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || '').slice(0, LOCATOR_TEXT_MAX);
}

// Elementin kendi görünen yazısı (aria-label değil); uzunsa boş (veri sayılır). Uzun içerikli
// kutularda innerText pahalıdır: önce textContent'in uzunluğuna bakılır.
function locatorText(el) {
  if ((el.textContent?.length ?? 0) > LOCATOR_TEXT_MAX * 5) return '';
  const text = squeezeText(el.innerText || (el.tagName === 'INPUT' ? el.value : '') || '');
  return text.length <= LOCATOR_TEXT_MAX ? text : '';
}

function squeezeText(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

// ELEMENTİN TARİFİ: hiçbir locator tutmayınca benzerlik için. Etiket, rol, ad, yazı, class'lar,
// kayıttaki yeri (görünen alana göre CSS pikseli) ve kapsam zinciri. Form alanının değeri girmez.
function profileOf(el) {
  const box = el.getBoundingClientRect();
  const classes = [...el.classList].filter((c) => !/\d{3,}/.test(c) && !/^(css|sc|jsx|emotion)-/.test(c)).slice(0, 8);
  return {
    tag: el.tagName.toLowerCase(), id: el.id || '', role: roleOf(el), name: accessibleName(el),
    text: isFormField(el) ? '' : locatorText(el), classes,
    rect: { x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) },
    scopes: scopeChain(el),
  };
}

// KAPSAM ZİNCİRİ: elementin kalıcı kimliği olan üst elementleri, dıştan içe:
// ["main#content", "div#mp-itn"]. Kimlik: üretilmemiş id, test id, ya da aria-label'lı bölge
// (section, nav, aside, form, dialog ya da role niteliği olan element). Dinamik alanlar bu
// adlarla tanımlanır (plan > D).
function scopeChain(el) {
  const chain = [];
  for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const name = scopeName(node);
    if (name) chain.unshift(name);
  }
  return chain;
}

function scopeName(node) {
  const tag = node.tagName.toLowerCase();
  if (stableId(node.id)) return `${tag}#${node.id}`;
  const testAttr = TEST_ID_ATTRS.find((attr) => node.getAttribute(attr));
  if (testAttr) return `${tag}[${testAttr}="${node.getAttribute(testAttr)}"]`;
  const label = node.getAttribute('aria-label');
  if (label && (node.matches('section, nav, aside, form, dialog, main, header, footer') || node.hasAttribute('role'))) {
    return `${tag}[aria-label="${squeezeText(label).slice(0, LOCATOR_TEXT_MAX)}"]`;
  }
  return '';
}

// Elementi sayfada TEKİL olarak bulan bir CSS selector üretir.
// Öncelik: #id > [data-testid] > [data-test] > [name] > [aria-label] > body'den yol
// Sıralamanın sebebi: ilk sıradakiler sayfa tasarımı değişse de genelde sabit kalır.
// Kütüphanenin her açılışta yeniden ürettiği id ve name kullanılmaz (isGeneratedId):
// bir sonraki açılışta o selector hiçbir elementi bulmaz.
function cssSelector(el) {
  if (!document.body.contains(el)) return el.tagName.toLowerCase();

  if (stableId(el.id) && isUnique('#' + CSS.escape(el.id))) return '#' + CSS.escape(el.id);

  for (const attr of ['data-testid', 'data-test', 'name', 'aria-label']) {
    const value = el.getAttribute(attr);
    if (!value || (attr === 'name' && isGeneratedId(value))) continue;
    const selector = `${el.tagName.toLowerCase()}[${attr}="${value.replace(/"/g, '\\"')}"]`;
    if (isUnique(selector)) return selector;
  }

  // Yedek plan: body'den elemana uzanan yol. Ör: "body > div:nth-of-type(2) > button"
  const parts = [];
  for (let node = el; node && node !== document.body; node = node.parentElement) {
    let part = node.tagName.toLowerCase();
    const sameTagSiblings = [...node.parentElement.children].filter((c) => c.tagName === node.tagName);
    if (sameTagSiblings.length > 1) part += `:nth-of-type(${sameTagSiblings.indexOf(node) + 1})`;
    parts.unshift(part);
  }
  return ['body', ...parts].join(' > ');
}

function isUnique(selector) {
  try {
    return document.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

// Element çizilmiş mi (display:none ya da içeriği gizlenmiş bir kutunun içinde değil)?
function isDrawn(el) {
  return el.getClientRects().length > 0 && el.checkVisibility?.() !== false;
}


// -----------------------------------------------------------------------------
// METİN SEÇİMİNİ GERİ KURMAK ('select' aksiyonunun oynatılması)
// -----------------------------------------------------------------------------
// Kayıt seçimi şöyle saklar (content.js > selectionOf): metin alanında alanın kendisi ve aralık
// (start, end); aralık vermeyen alanda (email, number) yalnızca metin; sayfada seçimi içeren en
// küçük element ve seçilen metin. Oynatma aynı seçimi kurar: panelde content.js > replayRequest
// ('select'), runner'da lib/actions.js > selectText. İkisi de bu fonksiyonu kullanır.
// Sayfadaki metin elementin metin düğümlerinde aranır. Tarayıcının seçili metni (toString)
// boşlukları sayfanın kaynağından farklı yazar (bloklar arasına satır sonu koyar, boşlukları
// birleştirir); bu yüzden önce birebir, bulunamazsa boşluklar esnek aranır. Seçim kurulunca
// sayfa 'selectionchange' olayını alır (kullanıcı seçtiğindeki gibi). Döner: kurulduysa true.
function selectRecordedText(el, { text = '', start = null, end = null } = {}) {
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    el.focus();
    const from = Number.isInteger(start) ? start : text ? el.value.indexOf(text) : -1;
    const to = Number.isInteger(end) ? end : from + text.length;
    if (from < 0) return false;
    try {
      el.setSelectionRange(from, Math.min(to, el.value.length));
    } catch { // email, number: aralık kurulamaz, ancak tamamı seçilebilir
      if (el.value !== text) return false;
      el.select();
    }
    return true;
  }
  const nodes = []; // [{ node, at }]: metin düğümü ve tüm metindeki başlangıcı
  let all = '';
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push({ node, at: all.length });
    all += node.data;
  }
  let at = text ? all.indexOf(text) : -1;
  let length = text.length;
  if (at < 0 && text.trim()) {
    const words = text.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const match = new RegExp(words.join('\\s*')).exec(all);
    if (match) {
      at = match.index;
      length = match[0].length;
    }
  }
  if (at < 0) return false;
  const point = (offset) => {
    const hit = nodes.find(({ node, at: from }) => offset <= from + node.data.length);
    return hit ? [hit.node, offset - hit.at] : null;
  };
  const from = point(at);
  const to = point(at + length);
  if (!from || !to) return false;
  const range = document.createRange();
  range.setStart(...from);
  range.setEnd(...to);
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}


// -----------------------------------------------------------------------------
// PANO ('clipboard' aksiyonunun oynatılması)
// -----------------------------------------------------------------------------
// Kayıt kopyala / kes / yapıştır'ı, sayfanın işlemi engelleyip engellemediğiyle (blocked) saklar
// (content.js > onClipboard). Oynatma (panelde sidepanel/replay.js > clipboard, runner'da
// lib/actions.js > clipboard) bu fonksiyonlarla sayfaya bakar:
//   - Kopyala / kes gerçek kısayolla yapılır (seçim, önceki 'select' aksiyonuyla kurulmuştur). Önce
//     watchClipboard, kısayoldan sonra clipboardSeen: işlem oldu mu, sayfa engelledi mi?
//   - Yapıştır kullanıcının panosuna dokunmaz: kayıttaki metinle 'paste' olayı odaktaki elemente
//     gönderilir (firePaste; sayfanın yapıştırma dinleyicisi metni görür). Sayfa engellemediyse metin
//     oynatma tarafından alana yazılır (tarayıcının yapıştırması gibi).
let clipboardEvent = null; // watchClipboard'dan sonra gelen kopyalama / kesme: { operation, blocked }

function watchClipboard() {
  clipboardEvent = null;
  const seen = (event) => {
    document.removeEventListener('copy', seen, true);
    document.removeEventListener('cut', seen, true);
    setTimeout(() => { clipboardEvent = { operation: event.type, blocked: event.defaultPrevented }; }); // sayfa olayı işledikten sonra
  };
  document.addEventListener('copy', seen, true);
  document.addEventListener('cut', seen, true);
  return true;
}

function clipboardSeen() {
  return clipboardEvent;
}

function firePaste(el, text) {
  const data = new DataTransfer();
  data.setData('text/plain', String(text ?? ''));
  const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data });
  return { blocked: !(el ?? document.body).dispatchEvent(event) };
}
