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
  const groups = new Map(); // "anahtar|türler" -> { key, types, count }
  for (const el of visible) {
    const key = elementKey(el);
    const types = INTERACTABLE_TYPES.filter((t) => el.matches(t.selector)).map((t) => t.selector);
    const id = key + '|' + types.join(' ');
    if (groups.has(id)) groups.get(id).count++;
    else groups.set(id, { key, types, count: 1 });
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key) || a.types.join().localeCompare(b.types.join()));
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
const GENERATED_ID = /:[rR][0-9a-z]+:|«[rR][0-9a-z]+»|_[rR]_[0-9a-z]+_|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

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
function targetOf(el, visible = interactableElements()) {
  const key = elementKey(el);
  const index = visible.filter((x) => elementKey(x) === key).indexOf(el);
  return { key, index: index >= 0 ? index + 1 : null };
}

// targetOf'un tersi: hedefin şu anki ekrandaki elementi, yoksa null. Runner aksiyonu
// tekrar oynatırken elementi bununla bulur.
function targetElement({ key, index }) {
  if (!index) return null;
  return interactableElements().filter((el) => elementKey(el) === key)[index - 1] ?? null;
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
