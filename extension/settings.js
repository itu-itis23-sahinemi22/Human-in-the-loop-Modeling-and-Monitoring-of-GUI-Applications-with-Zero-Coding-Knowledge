// =============================================================================
// settings.js — AYARLAR (ortak tanımlar)
// -----------------------------------------------------------------------------
// Panelin "Ayarlar" bölümündeki iki listenin TEK tanımı ve ayarlara bağlı state
// karşılaştırması. Build adımı olmadığı için her parça bu dosyayı ayrıca yükler ve
// buradaki global sabit ve fonksiyonları kullanır:
//   content.js    : manifest.json > content_scripts > js (content.js'ten önce)
//   background.js : importScripts('settings.js')
//   panel.js      : panel.html'de <script> (panel.js'ten önce)
//   runner        : test edilen sayfaya ve Node tarafına (runner/lib/state.js)
//
// Kullanıcının seçimi chrome.storage.local'da 'settings' anahtarında durur (bkz.
// background.js > getSettings). Şekli DEFAULT_SETTINGS ile aynıdır.
// =============================================================================

// Kaydedilebilen aksiyon tipleri. Ayarlarda işaretli olmayan tipteki aksiyonlar
// "Bekleyen aksiyonlar" listesine eklenmez. `text`, panelde görünen addır.
// `optional`: varsayılan kapalıdır; Ayarlar'da işaretlenince kaydedilir (bkz. isActionEnabled).
// `requires`: yalnızca o tip de kaydedilirken kaydedilir; Ayarlar'da o tipin işareti
// kaldırılınca bu tipin işareti de kalkar ve kutusu pasif olur (panel.js > syncRequiredActions).
const ACTION_TYPES = [
  { type: 'click', text: 'Tıkla' },
  { type: 'multiclick', text: 'Çoklu tıklama', requires: 'click' },
  { type: 'input', text: 'Yaz' },
  { type: 'enter', text: 'Enter' },
  { type: 'key', text: 'Tuş' },
  { type: 'select', text: 'Metin seç' },
  { type: 'clipboard', text: 'Kopyala/Kes/Yapıştır' },
  { type: 'contextmenu', text: 'Sağ tık menüsü' },
  { type: 'drag', text: 'Sürükle-bırak' },
  { type: 'focus', text: 'Odak (Tab)' },
  { type: 'hover', text: 'Üzerine gelme (fare)', optional: true },
  { type: 'scroll', text: 'Kaydır' },
  { type: 'zoom', text: 'Yakınlaştır/Uzaklaştır' },
  { type: 'resize', text: 'Pencere boyutu' },
  { type: 'tab', text: 'Sekme' },
  { type: 'navigate', text: 'Git' },
  { type: 'history', text: 'Geri/İleri' },
  { type: 'reload', text: 'Yenile' },
];

// Etkileşimli (tıklanabilir / doldurulabilir) sayılabilecek element türleri. Ayarlarda
// işaretli olmayan türdeki elementler state'e (edge set'e) dahil edilmez. Bir element
// birden fazla türe uyabilir (ör. <a role="button">); işaretli türlerden birine uyması yeter.
const INTERACTABLE_TYPES = [
  { selector: 'a', text: 'Link' },
  { selector: 'button', text: 'Buton' },
  { selector: 'input', text: 'Input' },
  { selector: 'select', text: 'Açılır liste' },
  { selector: 'textarea', text: 'Çok satırlı metin' },
  { selector: 'label', text: 'Etiket' },
  { selector: 'summary', text: 'Açılır bölüm başlığı' },
  { selector: '[role="button"]', text: 'ARIA buton' },
  { selector: '[role="link"]', text: 'ARIA link' },
  { selector: '[role="tab"]', text: 'Sekme' },
  { selector: '[role="menuitem"]', text: 'Menü öğesi' },
  { selector: '[onclick]', text: 'onclick niteliği olan' },
];

// Varsayılan: her şey işaretli. İşareti KALDIRILANLAR listelenir; böylece listelere
// ileride eklenen yeni bir tip kendiliğinden işaretli gelir. İsteğe bağlı aksiyon tipleri
// (optional) bunun tersidir: İŞARETLENENLER enabledActions'ta listelenir.
// Beklemeler (docs/01 > Beklemeler): recordWaits açıkken aksiyonlar arasındaki en az
// minWaitSeconds saniyelik boşluklar 'wait' aksiyonu olarak kaydedilir ve kayıt sekmesinin
// ekranı sürekli izlenir. Varsayılan kapalı: izleme her sayfada maliyetlidir.
// autoWaitMs: edge'e her aksiyondan sonra eklenen otomatik beklemenin süresi (her zaman açık;
// background.js > withAutoWaits). Kaydedilen bekleme onun yerine geçer.
const DEFAULT_SETTINGS = { disabledActions: [], enabledActions: [], disabledInteractables: [], recordWaits: false, minWaitSeconds: 1, autoWaitMs: 10 };

// Bu tipteki aksiyonlar kaydediliyor mu? İsteğe bağlı tipler işaretlenince, diğerleri işareti
// kaldırılmadıkça kaydedilir; bağlı olduğu tip (requires) kaydedilmiyorsa hiçbiri.
function isActionEnabled(settings, type) {
  const { optional, requires } = ACTION_TYPES.find((a) => a.type === type) ?? {};
  if (requires && !isActionEnabled(settings, requires)) return false;
  return optional ? settings.enabledActions.includes(type) : !settings.disabledActions.includes(type);
}


// -----------------------------------------------------------------------------
// STATE KARŞILAŞTIRMASI (background, panel ve runner ortak kullanır)
// -----------------------------------------------------------------------------
// İki ekran ancak URL şablonu ve edge set'i birebir aynıysa aynı state olabilir
// (docs/03-state-eslestirme.md). Edge set Ayarlar'daki element türü seçimine bağlı olduğu
// için burada durur. Background node eşleştirmede ve "bu aksiyon state'i değiştirdi mi?"
// işaretinde, panel node birleştirmede, runner varılan ekranı doğrularken kullanır.

// URL'yi "sayfa şablonu"na indirger. Sorgu (?..) ve hash (#..) atılır,
// sayısal ve uzun hex/UUID path parçaları ":id" olur.
//   https://site.com/product/42?ref=x  ->  https://site.com/product/:id
function urlKey(url) {
  const { origin, pathname } = new URL(url);
  const path = pathname
    .split('/')
    .map((segment) => (/^\d+$/.test(segment) || /^[0-9a-f-]{16,}$/i.test(segment) ? ':id' : segment))
    .join('/')
    .replace(/\/+$/, '');
  return origin + (path || '/');
}

// Ekranın edge set'i, SAYILI küme olarak: anahtar -> ekranda kaç tane. Yalnızca Ayarlar'da
// işaretli türlerden en az birine uyan elementler sayılır (content.js > fingerprint).
// Önceki sürümlerin biçimiyle (sayısız küme) kaydedilmiş veri karşılaştırılamaz: null döner.
// regions: dinamik alanlar (regionsOf); içlerindeki elementler sayılmaz. Element girdisinin
// scopes'u ({ chain, count }: o kapsam zincirindeki element sayısı; fingerprint.js > countElements)
// alanın adını içeriyorsa o kadar düşülür. Bu alan olmadan kaydedilmiş node'dan düşülemez.
// Alan yoksa sonuç alanların eklenmesinden önceki tanımla birebir aynıdır.
function stateCounts(elements, settings, regions = []) {
  if (!Array.isArray(elements) || elements.some((e) => typeof e !== 'object')) return null;
  const counts = new Map();
  for (const { key, types, count, scopes } of elements) {
    if (!types.some((t) => !settings.disabledInteractables.includes(t))) continue;
    const inside = regions.length && scopes
      ? scopes.filter((s) => s.chain.some((name) => regions.includes(name))).reduce((sum, s) => sum + s.count, 0)
      : 0;
    if (count > inside) counts.set(key, (counts.get(key) ?? 0) + count - inside);
  }
  return counts;
}

// DİNAMİK ALANLAR (plan > D): içeriği veri gibi değişen bölgeler (Wikipedia ana sayfasındaki
// "Haberlerde"). Alan, kalıcı kimliği olan bir elementin kapsam adıdır (fingerprint.js > scopeName:
// "div#mp-itn"). İki yerde tanımlanır: graph geneli (graph.regions) ve yalnızca bir node'un
// (node.regions). Bir ekran bir node'la, ikisinin birleşimi düşülerek karşılaştırılır (iki taraf
// aynı filtreyle). graph: ana graph'ın state'i, senaryonun kopyası ya da runner'ın modeli.
function regionsOf(graph, node) {
  return [...new Set([...(graph?.regions ?? []), ...(node?.regions ?? [])])];
}

// KOŞU DÜŞÜNCE ALAN ÖNERİSİ (plan > E): varılan ekran beklenen node'la tutmadı (URL şablonu aynı, sayılar
// farklı). Fark, kimlikli bir bölgenin (kapsam adı) içinde toplanmışsa o bölge dinamik olabilir: bölge iki
// taraftan da düşülünce sayılar aynı oluyorsa aday olur. Önce tek bölge denenir, olmazsa iki bölge (fark iki
// yere dağılmış). Birden fazla aday varsa en küçüğü (en az element içeren; iç içe bölgelerde en içteki)
// önerilir. Kapsam zinciri olmayan (dinamik alanlardan önce kaydedilmiş) node'da öneri çıkmaz.
// regions: zaten düşülen alanlar. Döner: { scopes, changes: [{ key, expected, actual }] } ya da null.
// Panel (sidepanel/replay.js > askRegion) ve runner (run.js > mismatchOf) aynı kuralı kullanır.
const REGION_SUGGESTION_MAX_SCOPES = 40; // ikili deneme bu kadar bölgeyle sınırlı (40 → 780 çift)

function regionSuggestion(expectedElements, actualElements, settings, regions = []) {
  const counts = (elements, extra = []) => stateCounts(elements, settings, [...regions, ...extra]);
  const expected = counts(expectedElements);
  const actual = counts(actualElements);
  if (!expected || !actual || sameCounts(expected, actual)) return null;
  const names = new Set();
  for (const list of [expectedElements, actualElements]) {
    for (const { scopes } of list) for (const { chain } of scopes ?? []) for (const name of chain) if (!regions.includes(name)) names.add(name);
  }
  const explains = (extra) => sameCounts(counts(expectedElements, extra), counts(actualElements, extra));
  // Bölgelerdeki element sayısı (iki tarafın toplamı): küçük olan önerilir
  const size = (extra) => [expectedElements, actualElements]
    .reduce((sum, elements) => sum + countTotal(counts(elements)) - countTotal(counts(elements, extra)), 0);
  let found = [...names].filter((name) => explains([name])).map((name) => [name]);
  if (!found.length) {
    const list = [...names].slice(0, REGION_SUGGESTION_MAX_SCOPES);
    found = list.flatMap((a, i) => list.slice(i + 1).map((b) => [a, b])).filter(explains);
  }
  if (!found.length) return null;
  const [scopes] = found.sort((a, b) => size(a) - size(b));
  return { scopes, changes: insideChanges(expectedElements, actualElements, settings, scopes, regions) };
}

// Bölgelerin içindeki sayıların farkı (kayıtta → ekranda): her iki tarafta bölge düşülmeden ve düşülerek
// sayılır, aradaki fark bölgenin içidir. Soruda "link 5 → 3" gibi gösterilir.
function insideChanges(expectedElements, actualElements, settings, scopes, regions = []) {
  const inside = (elements) => {
    const all = stateCounts(elements, settings, regions);
    const outside = stateCounts(elements, settings, [...regions, ...scopes]);
    return new Map([...all].map(([key, n]) => [key, n - (outside.get(key) ?? 0)]).filter(([, n]) => n > 0));
  };
  return diffCounts(inside(expectedElements), inside(actualElements)).map(({ key, a, b }) => ({ key, expected: a, actual: b }));
}

function countTotal(counts) {
  return [...counts.values()].reduce((sum, n) => sum + n, 0);
}

// Önerinin metni (panel kartı, oynatma sonucu, runner raporu).
function regionSuggestionText({ scopes, changes }) {
  const where = scopes.map((s) => `"${s}"`).join(' ve ');
  const what = changes.map(({ key, expected, actual }) => `${key} ${expected} → ${actual}`).join(', ');
  return `Fark ${where} içinde (${what}). Burası dinamik olabilir: içeriği veri gibi değişiyorsa dinamik alan olarak işaretleyin.`;
}

// İki sayılı küme birebir aynı mı? (aynı anahtarlar, aynı sayılar)
function sameCounts(a, b) {
  return a !== null && b !== null && a.size === b.size && [...a].every(([key, n]) => b.get(key) === n);
}

// İki sayılı kümenin farkı: sayısı farklı her anahtar için { key, a, b } (bir kümede yoksa 0).
// Örnek: [{ key: "button:Sil", a: 5, b: 4 }]. Kümeler aynıysa boş dizi.
function diffCounts(a, b) {
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((key) => (a.get(key) ?? 0) !== (b.get(key) ?? 0))
    .map((key) => ({ key, a: a.get(key) ?? 0, b: b.get(key) ?? 0 }));
}


// Aksiyonun, kullanıcının oynatmada seçtiği elementin locator'larıyla yeni hali (docs/04 > Aksiyon >
// recordedLocators). Panel oynatılan kopyada (sidepanel/replay.js > askElement), background ana graph'ta
// (background.js > setLocators) aynı şekilde kullanır. target ve selector da yeni elementten gelir;
// kayıttaki liste ilk düzeltmede recordedLocators'ta kalır, sonrakiler onu değiştirmez. preferred: önce
// denenecek locator türü (kullanıcı ekranda nokta gösterdiyse 'point'); verilmezse eskisi de kalkar.
function withLocators({ preferred: _old, ...action }, { locators, profile, preferred }) {
  const target = locators.find((l) => l.kind === 'target')?.value;
  const css = locators.find((l) => l.kind === 'css')?.value;
  return {
    ...action, locators, profile, ...(preferred && { preferred }),
    ...(target && { target }), ...(css && { selector: css }),
    // Locator'ları olmayan eski kayıtta kayıttaki hedef ve selector (oynatmanın da denediği ikisi)
    recordedLocators: action.recordedLocators ?? action.locators ?? [
      ...(action.target?.index ? [{ kind: 'target', value: action.target }] : []),
      ...(action.selector ? [{ kind: 'css', value: action.selector }] : []),
    ],
  };
}


// Aksiyonun hedefi kayıtta bir dinamik alanın içindeydi (fingerprint.js > targetOf > region): aksiyon
// kaydedildi ama alanın içeriği değişince tutmayabilir. Panel (bekleyen aksiyonlar, edge detayı), panelde
// oynatma ve runner aynı uyarıyı yazar. Yoksa null.
function dynamicTargetNote(action) {
  const region = action.target?.region;
  return region ? `"${action.label}": dinamik alandaki (${region}) bir element; alanın içeriği değişince bu aksiyon oynatılamayabilir.` : null;
}


// İsimler: node ve edge adları (background), dışa aktarılan modelin ve dosyasının adı (panel).
// GraphWalker geleneğinde isimler ileride metot / sınıf adına dönüşür: yalnızca harf ve rakam.
// "add to cart" -> "AddToCart",  "Giriş yap" -> "GirisYap"
function toPascalCase(text) {
  return text
    .replace(/ı/g, 'i')
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // aksanları at: ş->s, ç->c, ğ->g...
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join('')
    .slice(0, 40);
}

// Graph yedeği (dışa aktarılan tam graph, ekran görüntüleriyle): panel yazar, background okur.
const GRAPH_BACKUP_FORMAT = 'graph-recorder-graph/v1';

// -----------------------------------------------------------------------------
// ESKİ SÜRÜMLERDEN KALAN STATE (background ve panel ortak kullanır)
// -----------------------------------------------------------------------------
// Eklenti güncellenince storage'daki state silinmez; önceki sürümün şekliyle okunur.
// Eksik alanlar tamamlanır, ilk sürümün tek adaylı onay sorusu ({ candidateId })
// aday listesine ({ candidateIds }) çevrilir. Aynı nesne döner.
function normalizeState(state) {
  state.nodes ??= [];
  state.edges ??= [];
  state.buffer ??= [];
  state.undo ??= [];
  state.scenarios ??= [];
  state.regions ??= [];
  state.nextRegions ??= [];
  state.pending ??= null;
  state.screen ??= null;
  state.idleSince ??= null;
  state.viewport ??= null;
  state.tabs ??= state.tabId != null ? [{ id: state.tabId, url: '' }] : [];
  state.declinedTabs ??= [];
  state.pageOpenedTabs ??= [];
  state.tabPrompt ??= null;
  const pending = state.pending;
  if (pending && !Array.isArray(pending.candidateIds)) {
    pending.candidateIds = pending.candidateId ? [pending.candidateId] : [];
    delete pending.candidateId;
    delete pending.similarity;
  }
  if (pending) pending.actions ??= [];
  return state;
}
