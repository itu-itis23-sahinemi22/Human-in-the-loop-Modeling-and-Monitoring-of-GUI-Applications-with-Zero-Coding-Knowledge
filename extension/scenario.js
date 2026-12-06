// =============================================================================
// scenario.js — SENARYO (panel, background ve runner ortak kullanır)
// -----------------------------------------------------------------------------
// Senaryo: modelde başlangıç node'undan başlayan bir ya da birden fazla koşu (edge dizisi).
// Her koşu tarayıcıda temiz bir oturumla baştan oynatılır. Yol çıkmaz bir node'a varırsa
// (oradan çıkan edge yoksa) koşu biter; kalan edge'ler yeni bir koşuyla kapsanır.
// Senaryoyu panel üretir (önizleme, elle yol) ya da runner'ın planlayıcısı; runner oynatır
// (runner/README.md). Bu dosya yalnızca tanımlar; panelde <script>, background'da importScripts,
// runner'da Node'da yüklenir.
//
// Başlangıç node'u varsayılan olarak graph'ın başlangıcıdır; senaryo başka bir node seçebilir
// (dosyada start alanı). Böyle bir senaryo yalnızca panelde oynatılır: runner her koşuyu temiz
// bir tarayıcıda başlattığı için graph'ın ortasındaki bir ekrana doğrudan gidemez.
//
// Graph biçimi: { start, nodes: [{ id, name }], edges: [{ id, name, source, target }] }
// (panelde state, runner'da dışa aktarılan model bu biçime çevrilir). start: senaryonun
// başlangıç node'u.
// =============================================================================

const SCENARIO_FORMAT = 'graph-recorder-scenario/v1';

// Koşular graph'ta yürünebilir mi? Her koşu başlangıç node'undan başlar; her edge bir
// öncekinin vardığı node'dan çıkar. Sorun yoksa null, varsa açıklaması.
function runProblem(graph, runs) {
  const edges = new Map(graph.edges.map((e) => [e.id, e]));
  const nodeName = (id) => graph.nodes.find((n) => n.id === id)?.name ?? id;
  for (const [i, run] of runs.entries()) {
    let at = graph.start;
    for (const id of run) {
      const edge = edges.get(id);
      if (!edge) return `Koşu ${i + 1}: "${id}" modelde yok (graph değişmiş olabilir).`;
      if (edge.source !== at) return `Koşu ${i + 1}: "${edge.name}", "${nodeName(at)}" node'undan çıkmıyor.`;
      at = edge.target;
    }
  }
  return null;
}

// Koşunun vardığı node: boş koşuda başlangıç.
function runEnd(graph, run) {
  const last = graph.edges.find((e) => e.id === run.at(-1));
  return last ? last.target : graph.start;
}

// Kapsama: koşuların geçtiği farklı edge ve node sayısı ile toplamlar. Her koşu başlangıç
// node'unu ziyaret eder.
function coverageOf(graph, runs) {
  const known = new Map(graph.edges.map((e) => [e.id, e]));
  const edges = new Set(runs.flat().filter((id) => known.has(id)));
  const nodes = new Set(runs.some((run) => run.length) ? [graph.start] : []);
  for (const id of edges) nodes.add(known.get(id).target);
  return { edges: [edges.size, graph.edges.length], nodes: [nodes.size, graph.nodes.length] };
}

// KOŞULARIN KULLANDIĞI KISIM: koşuların geçtiği edge'ler, onların uçları ve başlangıç node'u.
// graph: { start, nodes, edges } (ana graph ya da senaryo graph'ı). Senaryo graph'ı ana graph'ın
// tamamı olduğu için değişiklik uyarısı, temizlik siteleri ve "Kullanan senaryolar" yalnızca bu
// kısma bakar.
function runSubgraph(graph, runs) {
  const used = new Set(runs.flat());
  const edges = graph.edges.filter((e) => used.has(e.id));
  const nodeIds = new Set([graph.start, ...edges.flatMap((e) => [e.source, e.target])]);
  return { start: graph.start, nodes: graph.nodes.filter((n) => nodeIds.has(n.id)), edges };
}

// SENARYO GRAPH'I: ana graph'ın kopyası (bütün node'lar ve edge'ler). Koşular bu kopyanın üzerinde
// kurulur (panelde senaryo sekmesi) ve oynatılır; senaryoya özel monitörler buna bağlanır (her node
// ve edge'de monitors). Ana graph sonradan değişse de kopya değişmez; koşular düzenlenince ya da "Ana
// graph'tan yenile" denince yeniden alınır. Ekran görüntüleri kopyalanmaz (node id'siyle ana graph'tan
// okunur). Önceki kopyadaki monitörler id'yle korunur. Background kaydederken, panel anında göstermek
// için aynısını alır.
// graph: { start, nodes, edges, regions } (ana graph; start senaryonun başlangıcı; regions graph geneli
// dinamik alanlar, node'unkiler node'larla gelir)
function scenarioSnapshot(graph, previous = null) {
  const monitors = new Map([...(previous?.nodes ?? []), ...(previous?.edges ?? [])].map((x) => [x.id, x.monitors ?? []]));
  const copy = (item) => {
    const { screenshot, monitors: _, ...rest } = item;
    return { ...rest, monitors: monitors.get(item.id) ?? [] };
  };
  return { start: graph.start, nodes: graph.nodes.map(copy), edges: graph.edges.map(copy), regions: [...(graph.regions ?? [])], copied: Date.now() };
}

// Kopyadan sonra ana graph'ta değişenler, koşuların kullandığı kısımda (runSubgraph): silinen ya da
// değişen (ad, URL şablonu, edge set, uçlar, aksiyonlar) node ve edge'ler; koşuların kullandığı, ana
// graph'ta olan ama kopyada olmayan edge'ler (ör. silme geri alındı). Kopyanın koşuların geçmediği
// kısmındaki değişiklikler sayılmaz: oynatmayı etkilemez.
// [{ kind, id, name, change: 'silindi' | 'değişti' | 'eklendi' }]
function snapshotDrift(graph, snapshot, runs = []) {
  if (!snapshot) return [];
  const inCopy = new Set(snapshot.edges.map((e) => e.id));
  const added = graph.edges.filter((e) => runs.some((run) => run.includes(e.id)) && !inCopy.has(e.id))
    .map((e) => ({ kind: 'edge', id: e.id, name: e.name, change: 'eklendi' }));
  const fields = { node: ['name', 'urlKey', 'elements', 'regions'], edge: ['name', 'source', 'target', 'actions'] };
  const used = runSubgraph(snapshot, runs);
  const drift = [];
  for (const [kind, copied, live] of [['node', used.nodes, graph.nodes], ['edge', used.edges, graph.edges]]) {
    const byId = new Map(live.map((x) => [x.id, x]));
    for (const item of copied) {
      const now = byId.get(item.id);
      if (!now) drift.push({ kind, id: item.id, name: item.name, change: 'silindi' });
      else if (fields[kind].some((f) => sortedJson(now[f]) !== sortedJson(item[f]))) drift.push({ kind, id: item.id, name: item.name, change: 'değişti' });
    }
  }
  return [...drift, ...added];
}

// Anahtar sırasından bağımsız JSON: Chrome storage nesne anahtarlarını alfabetik sıralar, mesajla
// gelen nesne sıralamaz; aynı içerik farklı görünmesin.
function sortedJson(value) {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${sortedJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

// TEMİZLİK (panelde oynatmadan önce; panel.js > TEMİZLİK): senaryonun sitelerinde silinebilecek
// veriler. Panelde oynatma kullanıcının kendi tarayıcısında çalışır; site önceki oturumdan kalan
// verileriyle açılır (giriş yapılmış, sepet dolu). Runner'da gerekmez: her koşuyu temiz bir
// tarayıcıda başlatır. Türler chrome.browsingData'nın site (origin) bazında silebildikleridir
// (type: DataTypeSet'teki adı). Chrome localStorage'ı silerken sitenin sessionStorage'ını da siler
// (açık bütün sekmelerinde); bu yüzden ikisi tek seçenektir, DevTools'taki gibi. hint: panelde
// üzerine gelince görünen açıklama.
// Ayrıntı ve kaynaklar: docs/08-site-verileri.md
const CLEANUP_TYPES = [
  { type: 'cookies', text: 'Çerezler', hint: 'Oturum, sepet ve tercih çerezleri. Sitenin alan adının tamamı için silinir (ör. *.site.com); silinirse bu tarayıcıdaki oturumunuz kapanır.' },
  { type: 'cache', text: 'Önbellek (HTTP)', hint: 'Tarayıcının indirip sakladığı sayfa dosyaları (HTML, CSS, JavaScript, resim). Silinirse site bunları yeniden indirir.' },
  { type: 'cacheStorage', text: 'Cache Storage', hint: 'Sitenin kendi kodunun sakladığı yanıtlar (Cache API): service worker ve çevrimdışı çalışan uygulamalar kullanır.' },
  { type: 'localStorage', text: 'localStorage ve sessionStorage', hint: "Sitenin anahtar-değer verisi. localStorage kalıcıdır (tema, sepet, bazen oturum anahtarı); sessionStorage sekmeye aittir (yarım form, sihirbaz adımı). Chrome ikisini birlikte siler, sessionStorage'ı sitenin açık bütün sekmelerinde." },
  { type: 'indexedDB', text: 'IndexedDB', hint: 'Sitenin tarayıcıdaki veritabanı: büyük veri, çevrimdışı uygulamalar.' },
  { type: 'serviceWorkers', text: "Service worker'lar", hint: 'Sitenin arka planda çalışan betikleri (önbellek, bildirim, çevrimdışı çalışma). Kaydı silinir; site bir sonraki açılışta yeniden kurar.' },
  { type: 'fileSystems', text: 'Dosya sistemi', hint: 'Sitenin tarayıcıdaki özel dosya alanı (File System API). Nadiren kullanılır.' },
];

// Adresin sitesi (origin: şema + alan adı + port); http / https değilse null.
function siteOrigin(url) {
  try {
    const { protocol, origin } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? origin : null;
  } catch {
    return null;
  }
}

// Senaryonun siteleri: graph'taki node'ların adreslerinin origin'leri, başlangıç node'unun sitesi
// önce. graph: senaryo graph'ının koşuların kullandığı kısmı (runSubgraph; node'larda url vardır).
function cleanupSites(graph) {
  const start = siteOrigin(graph.nodes.find((n) => n.id === graph.start)?.url ?? '');
  const origins = new Set([start, ...graph.nodes.map((n) => siteOrigin(n.url ?? ''))].filter(Boolean));
  return [...origins].map((origin) => ({ origin, start: origin === start }));
}

// Senaryonun temizlik seçimi: { origin: [tür, ...] }. Bozuk origin, bilinmeyen tür ve boş liste atılır.
function normalizeCleanup(raw) {
  const known = new Set(CLEANUP_TYPES.map((t) => t.type));
  const cleanup = {};
  for (const [origin, types] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (siteOrigin(origin) !== origin || !Array.isArray(types)) continue;
    const kept = [...new Set(types.filter((t) => known.has(t)))];
    if (kept.length) cleanup[origin] = kept;
  }
  return cleanup;
}
