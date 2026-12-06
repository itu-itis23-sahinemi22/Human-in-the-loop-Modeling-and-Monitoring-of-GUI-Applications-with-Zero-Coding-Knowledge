// =============================================================================
// background.js — BEYİN (Manifest V3 service worker)
// -----------------------------------------------------------------------------
// - Graph'ın tek sahibi ve TEK YAZARIDIR. State'i sadece bu dosya değiştirir.
// - content.js'ten gelen aksiyonları bir "buffer"da biriktirir.
// - Panel "Node oluştur" dediğinde: sayfanın parmak izini ve ekran görüntüsünü alır,
//   etkileşimli element kümesi birebir aynı olan bir node arar, node/edge ekler.
// - State'i chrome.storage.local'a yazar. Panel oradan okur ve çizer.
// - Panelin Ayarlar bölümündeki seçimleri de saklar ve uygular.
//
// Mimari ve mesajların tamamı: docs/01-mimari.md
// =============================================================================

// ACTION_TYPES, INTERACTABLE_TYPES, DEFAULT_SETTINGS, urlKey(), stateCounts(), sameCounts(),
// toPascalCase(), GRAPH_BACKUP_FORMAT, normalizeState()
// scenarioSnapshot() (senaryo graph'ı)
importScripts('settings.js', 'scenario.js');

// Eklenti ikonuna tıklanınca yan panel açılsın.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);


// -----------------------------------------------------------------------------
// STATE
// -----------------------------------------------------------------------------
// Veri modelinin tamamı: docs/04-veri-modeli.md

function emptyState(id) {
  return {
    id,                   // Graph'ın id'si: storage'da graph:<id> anahtarında durur (bkz. GRAPH'LAR)
    tabId: null,          // Kaydın sürdüğü (aktif) sekme. İlk "Node oluştur"da belirlenir.
    tabs: [],             // Kayda katılan sekmeler { id, url } (bkz. SEKMELER)
    declinedTabs: [],     // "Bu sekmede devam edilsin mi?" sorusuna "Hayır" denen sekmeler
    pageOpenedTabs: [],   // Kayıt sekmelerinin açtığı sekmeler (link, popup)
    tabPrompt: null,      // Bekleyen soru: kayda katılmamış bir sekme aktif oldu
    nextId: 1,            // n1, e2, n3... şeklinde id üretmek için sayaç
    startNodeId: null,    // İlk oluşturulan node (graph'ın başlangıcı)
    currentNodeId: null,  // Kullanıcının şu an bulunduğu node. Yeni edge buradan çıkar.
    nodes: [],
    edges: [],
    buffer: [],           // Son node'dan beri yapılan, henüz edge'e dönüşmemiş aksiyonlar
    screen: null,         // Hemen önceki state: en son görülen ekranın edge set'i (bkz. observeScreen)
    idleSince: null,      // Ekranın son aksiyondan sonra durulduğu an; o andan beri aksiyon yok (bkz. BEKLEMELER)
    viewport: null,       // Kayıt sekmesinin son bilinen görünen alanı (bkz. enterTab)
    pending: null,        // Aynı element kümeli node bulunduğunda kullanıcının onayını bekleyen karar
    undo: [],             // Edge'lerden silinen aksiyonlar ("Geri al" için; en yenisi sonda)
    scenarios: [],        // Test yolları (bkz. SENARYOLAR)
    regions: [],          // Graph geneli dinamik alanlar (bkz. DİNAMİK ALANLAR; node'a özgüler node.regions)
    nextRegions: [],      // Oluşturulacak node'a işaretlenen dinamik alanlar (node oluşunca ona geçer)
  };
}

// MV3 service worker boşta kalınca Chrome onu kapatır; RAM'deki her şey silinir.
// Bu yüzden state'in asıl yeri chrome.storage.local. Worker her uyandığında aktif graph'ın
// state'i bir kez okunur ve sonraki tüm mesajlar AYNI nesne üzerinde çalışır.
let statePromise = null;

function getState() {
  statePromise ??= getGraphs().then(({ active }) => loadGraph(active));
  return statePromise;
}

async function loadGraph(id) {
  const key = graphKey(id);
  const stored = (await chrome.storage.local.get(key))[key];
  return stored ? normalizeState({ ...stored, id }) : emptyState(id);
}

// Graph kendi anahtarına yazılır; liste girdisi (sayılar, otomatik ad) değiştiyse o da.
// Silinmiş bir graph'a (elinde eski referans kalan bir işlem) yazılmaz.
async function save(state) {
  const graphs = await getGraphs();
  const entry = graphs.list.find((g) => g.id === state.id);
  if (!entry) return;
  // Kayıtta geçerli dinamik alanlar: content.js aksiyon hedefinin sırasını bunlarla hesaplar.
  const items = { [graphKey(state.id)]: state, recordScopes: currentRegions(state) };
  if (refreshEntry(graphs, entry, state)) items.graphs = graphs.list;
  return chrome.storage.local.set(items);
}


// -----------------------------------------------------------------------------
// GRAPH'LAR: birden fazla graph saklanır, kayıt aktif olana yapılır
// -----------------------------------------------------------------------------
// Storage:
//   graphs       : [{ id, name, auto, created, updated, nodes, edges }] (panelde liste; sayılar
//                  ve ad değişince yazılır, her aksiyonda değil)
//   activeGraph  : aktif graph'ın id'si
//   graph:<id>   : graph'ın state'i (emptyState'in şekli)
// Ad: kullanıcı yeniden adlandırmadıysa (auto) başlangıç node'unun sayfasından gelir.
// Geçişte bırakılan graph'ın bekleyen aksiyonları ve sekme bağları silinir (panel önce sorar):
// kayıt sekmesiyle bağ kopunca kayda dönüş (resumeInTab) bekleyen aksiyonları zaten siler.
// Geçilen graph'ta kayıt, şu anki node'un ekranındaki bir sekmede sürer ("Kayıt sekmesi
// kapandı" ile aynı); aktif sekme için hemen sorulur.
// Eski sürümün tek 'state' anahtarı ilk açılışta bir graph'a taşınır.
const NEW_GRAPH_NAME = 'Yeni graph';
let graphsPromise = null;

function graphKey(id) {
  return 'graph:' + id;
}

function getGraphs() {
  graphsPromise ??= loadGraphs();
  return graphsPromise;
}

async function loadGraphs() {
  const r = await chrome.storage.local.get(['graphs', 'activeGraph', 'state']);
  const list = r.graphs ?? [];
  if (list.some((g) => g.id === r.activeGraph)) return { list, active: r.activeGraph };
  if (list.length) {
    await chrome.storage.local.set({ activeGraph: list[0].id });
    return { list, active: list[0].id };
  }
  // İlk açılış ya da eski sürümden taşıma: tek 'state' graph olur. Yeni anahtar yazılıp
  // okunduktan sonra eskisi silinir.
  const graphs = { list: [], active: null };
  const entry = addEntry(graphs);
  graphs.active = entry.id;
  const state = r.state ? normalizeState({ ...r.state, id: entry.id }) : emptyState(entry.id);
  Object.assign(state, detachedFields());
  refreshEntry(graphs, entry, state);
  await chrome.storage.local.set({ [graphKey(entry.id)]: state, graphs: graphs.list, activeGraph: entry.id });
  if (r.state && (await chrome.storage.local.get(graphKey(entry.id)))[graphKey(entry.id)]) await chrome.storage.local.remove('state');
  return graphs;
}

function addEntry(graphs, name = null) {
  const now = Date.now();
  const entry = {
    id: now.toString(36) + Math.random().toString(36).slice(2, 6),
    name: uniqueGraphName(graphs, name ?? NEW_GRAPH_NAME), auto: !name, created: now, updated: now, nodes: 0, edges: 0, scenarios: 0,
  };
  graphs.list.push(entry);
  return entry;
}

// Sayılar ya da otomatik ad değiştiyse girdi güncellenir; değişti mi döner.
function refreshEntry(graphs, entry, state) {
  const name = entry.auto ? uniqueGraphName(graphs, autoGraphName(state), entry.id) : entry.name;
  const counts = { nodes: state.nodes.length, edges: state.edges.length, scenarios: state.scenarios.length };
  if (entry.name === name && Object.entries(counts).every(([key, value]) => entry[key] === value)) return false;
  Object.assign(entry, { name, ...counts, updated: Date.now() });
  return true;
}

function autoGraphName(state) {
  const start = state.nodes.find((n) => n.id === state.startNodeId) ?? state.nodes[0];
  if (!start) return NEW_GRAPH_NAME;
  try {
    return start.title?.trim() || new URL(start.url).hostname || NEW_GRAPH_NAME;
  } catch {
    return start.title?.trim() || NEW_GRAPH_NAME;
  }
}

function uniqueGraphName(graphs, name, exceptId = null) {
  const taken = new Set(graphs.list.filter((g) => g.id !== exceptId).map((g) => g.name));
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name} (${n})`)) n++;
  return `${name} (${n})`;
}

// Kayıt sekmesiyle bağ: geçişte bırakılan ve geçilen graph'ta sıfırlanır.
function detachedFields() {
  return { tabId: null, tabs: [], declinedTabs: [], pageOpenedTabs: [], tabPrompt: null, buffer: [], screen: null, idleSince: null };
}

async function guardSwitch(state) {
  if (state.pending) throw new Error('Önce bekleyen "aynı node mu?" sorusunu cevaplayın.');
  if (await isReplaying()) throw new Error('Panelde oynatma sürüyor. Bitince ya da durdurunca graph değiştirebilirsiniz.');
}

// Aktif graph'ı bırakıp id'li graph'a geçer.
async function activateGraph(state, id) {
  const graphs = await getGraphs();
  if (!graphs.list.some((g) => g.id === id)) throw new Error('Graph bulunamadı.');
  const previousTab = state.tabId;
  if (id !== state.id) {
    Object.assign(state, detachedFields());
    await save(state);
  }
  graphs.active = id;
  await chrome.storage.local.set({ activeGraph: id });
  const next = await loadGraph(id);
  Object.assign(next, detachedFields());
  statePromise = Promise.resolve(next);
  notifyMonitor(next, await getSettings(), previousTab); // önceki kayıt sekmesi izlemeyi bırakır
  if (next.nodes.length) {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab) await askForTab(next, tab.id);
  }
  await save(next);
}

async function switchGraph(state, id) {
  if (id === state.id) return;
  await guardSwitch(state);
  await activateGraph(state, id);
}

async function newGraph(state) {
  await guardSwitch(state);
  const graphs = await getGraphs();
  const entry = addEntry(graphs);
  await chrome.storage.local.set({ [graphKey(entry.id)]: emptyState(entry.id), graphs: graphs.list });
  await activateGraph(state, entry.id);
}

async function renameGraph(id, name) {
  const graphs = await getGraphs();
  const entry = graphs.list.find((g) => g.id === id);
  const trimmed = name?.trim();
  if (!entry || !trimmed) throw new Error("Graph'ın adı boş olamaz.");
  Object.assign(entry, { name: uniqueGraphName(graphs, trimmed, id), auto: false });
  await chrome.storage.local.set({ graphs: graphs.list });
}

// Aktif graph silinirse en son değişen diğerine, o da yoksa yeni boş graph'a geçilir.
async function deleteGraph(state, id) {
  const graphs = await getGraphs();
  if (!graphs.list.some((g) => g.id === id)) return;
  if (id === state.id) await guardSwitch(state);
  graphs.list = graphs.list.filter((g) => g.id !== id);
  await chrome.storage.local.remove(graphKey(id));
  const next = id === state.id ? [...graphs.list].sort((a, b) => b.updated - a.updated)[0] ?? addEntry(graphs) : null;
  await chrome.storage.local.set({ graphs: graphs.list });
  if (next) await activateGraph(state, next.id);
}

// Dışa aktarılan graph (panel.js > graphBackup) yeni bir graph olarak eklenir ve ona geçilir.
// Kayda ait geçici alanlar (sekmeler, bekleyen aksiyonlar, geri al) dosyada yoktur.
async function importGraph(state, data) {
  await guardSwitch(state);
  const problem = backupProblem(data);
  if (problem) throw new Error(`Graph yüklenemedi: ${problem}`);
  const graphs = await getGraphs();
  const entry = addEntry(graphs, data.name ? String(data.name) : null);
  const imported = Object.assign(emptyState(entry.id), {
    nodes: data.nodes, edges: data.edges, startNodeId: data.startNodeId, scenarios: data.scenarios ?? [],
    nextId: Math.max(data.nextId ?? 0, ...[...data.nodes, ...data.edges].map((x) => Number(String(x.id).slice(1)) + 1 || 0)),
  });
  refreshEntry(graphs, entry, imported);
  await chrome.storage.local.set({ [graphKey(entry.id)]: imported, graphs: graphs.list });
  await activateGraph(state, entry.id);
  return { notice: `"${entry.name}" yüklendi: ${imported.nodes.length} node, ${imported.edges.length} edge.` };
}

function backupProblem(data) {
  if (data?.format !== GRAPH_BACKUP_FORMAT) return `dosya bir graph yedeği değil (format: ${data?.format ?? 'yok'}).`;
  if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) return 'node ya da edge listesi yok.';
  const ids = [...data.nodes, ...data.edges].map((x) => x?.id);
  if (ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length) return 'id\'ler eksik ya da tekrar ediyor.';
  const nodes = new Set(data.nodes.map((n) => n.id));
  const broken = data.edges.find((e) => !nodes.has(e.source) || !nodes.has(e.target) || !Array.isArray(e.actions));
  if (broken) return `"${broken.name ?? broken.id}" edge'inin ucu ya da aksiyonları yok.`;
  if (data.nodes.length && !nodes.has(data.startNodeId)) return 'başlangıç node\'u yok.';
  if (data.scenarios !== undefined && !Array.isArray(data.scenarios)) return 'senaryo listesi bozuk.';
  const scenario = (data.scenarios ?? []).find((sc) => typeof sc?.id !== 'string' || scenarioProblem(sc));
  if (scenario) return `"${scenario?.name ?? scenario?.id}" senaryosu bozuk: ${(scenario && scenarioProblem(scenario)) || 'id yok.'}`;
  return null;
}


// -----------------------------------------------------------------------------
// SENARYOLAR: graph'ın test yolları
// -----------------------------------------------------------------------------
// Senaryoyu panel kurar (elle yol, yükleme, planlayıcı), background graph'ın içinde saklar:
// state.scenarios = [{ id, name, start, planner, runs, cleanup, graph, created, updated }]. Alanlar senaryo
// dosyasıyla aynıdır (scenario.js). Yürünebilirlik burada denetlenmez: graph sonradan
// değişebilir, panel yürünemeyen senaryoyu işaretler. Id'yi panel verir (çalışma kopyası
// kayıttan önce de seçili olabilsin); ad graph içinde tekildir.
// graph: senaryo graph'ı, ana graph'ın kopyası (scenario.js > scenarioSnapshot). Yeni senaryoda
// ve koşular düzenlenince (panel copy: true gönderir; "Ana graph'tan yenile" de böyle) yeniden
// alınır, yeniden adlandırmada alınmaz.
async function newScenario(state, data) {
  const problem = scenarioProblem(data);
  if (problem) throw new Error(`Senaryo kaydedilemedi: ${problem}`);
  if (typeof data.id !== 'string' || state.scenarios.some((sc) => sc.id === data.id)) throw new Error('Senaryo kaydedilemedi: id eksik ya da kullanılıyor.');
  const now = Date.now();
  const scenario = { id: data.id, name: uniqueScenarioName(state, data.name?.trim() || 'Senaryo'), ...scenarioFields(data), created: now, updated: now };
  scenario.graph = snapshotOf(state, scenario);
  state.scenarios.push(scenario);
  await save(state);
  return { name: scenario.name, graph: scenario.graph };
}

async function saveScenario(state, data) {
  const scenario = state.scenarios.find((sc) => sc.id === data?.id);
  if (!scenario) throw new Error('Senaryo bulunamadı (silinmiş olabilir).');
  const problem = scenarioProblem(data);
  if (problem) throw new Error(`Senaryo kaydedilemedi: ${problem}`);
  const name = data.name?.trim() ? uniqueScenarioName(state, data.name.trim(), scenario.id) : scenario.name;
  // Temizlik seçimi gönderilmediyse (ör. listede başka senaryonun adı değişti) olduğu gibi kalır.
  Object.assign(scenario, { name, ...scenarioFields({ cleanup: scenario.cleanup, ...data }), updated: Date.now() });
  if (data.copy || !scenario.graph) scenario.graph = snapshotOf(state, scenario, scenario.graph);
  await save(state);
  return { name, graph: scenario.graph };
}

function deleteScenario(state, id) {
  state.scenarios = state.scenarios.filter((sc) => sc.id !== id);
  return save(state);
}

// Senaryonun başlangıcı silinmişse graph'ın başlangıcı (panel > scenarioGraphOf ile aynı kural).
function snapshotOf(state, scenario, previous = null) {
  const start = state.nodes.some((n) => n.id === scenario.start) ? scenario.start : state.startNodeId;
  return scenarioSnapshot({ start, nodes: state.nodes, edges: state.edges, regions: state.regions }, previous);
}

// cleanup: oynatmadan önce silinecek site verileri (scenario.js > CLEANUP_TYPES; panel.js > TEMİZLİK).
function scenarioFields({ start = null, planner = null, runs, cleanup = null }) {
  return { start, planner: planner ?? { engine: 'manual' }, runs: runs.map((run) => [...run]), cleanup: normalizeCleanup(cleanup) };
}

function scenarioProblem(data) {
  if (!Array.isArray(data?.runs) || data.runs.some((run) => !Array.isArray(run) || run.some((id) => typeof id !== 'string'))) return 'koşu listesi bozuk.';
  if (data.start != null && typeof data.start !== 'string') return 'başlangıç bozuk.';
  return null;
}

function uniqueScenarioName(state, name, exceptId = null) {
  const taken = new Set(state.scenarios.filter((sc) => sc.id !== exceptId).map((sc) => sc.name));
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name} (${n})`)) n++;
  return `${name} (${n})`;
}

// Ayarlar state'ten ayrı bir anahtarda durur; "Sıfırla" onlara dokunmaz.
// Şekli: settings.js > DEFAULT_SETTINGS. State gibi bir kez okunur ve bellekte tutulur.
let settingsPromise = null;

function getSettings() {
  settingsPromise ??= chrome.storage.local.get('settings').then((r) => ({ ...DEFAULT_SETTINGS, ...r.settings }));
  return settingsPromise;
}

async function setSettings(state, settings) {
  const merged = { ...DEFAULT_SETTINGS, ...settings };
  if (!(merged.minWaitSeconds >= 0)) merged.minWaitSeconds = DEFAULT_SETTINGS.minWaitSeconds;
  if (!(Number.isInteger(merged.autoWaitMs) && merged.autoWaitMs >= 0 && merged.autoWaitMs <= MAX_AUTO_WAIT_MS)) merged.autoWaitMs = DEFAULT_SETTINGS.autoWaitMs;
  settingsPromise = Promise.resolve(merged);
  await chrome.storage.local.set({ settings: merged });
  notifyMonitor(state, merged);
}


// -----------------------------------------------------------------------------
// MESAJLAR
// -----------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handle(message, sender).then(
    (result) => sendResponse(result ?? { ok: true }),
    (error) => sendResponse({ error: error.message }),
  );
  return true; // Chrome'a "cevabı asenkron göndereceğim" demek
});

async function handle(message, sender) {
  const state = await getState();
  if (await isReplaying()) {
    if (message.type === 'ACTION' || message.type === 'SCREEN') return watchOf(await getSettings(), false);
    if (message.type === 'CREATE_NODE') throw new Error('Panelde oynatma sürüyor. Bitince ya da durdurunca node oluşturabilirsiniz.');
  }
  switch (message.type) {
    // content.js -> background
    case 'ACTION': return addAction(state, sender.tab?.id, message.action, message).then(() => monitorFor(state, sender.tab?.id));
    case 'SCREEN': return onScreen(state, sender.tab?.id, message.screen, message.viewport, sender.tab?.url).then(() => monitorFor(state, sender.tab?.id));
    // panel -> background
    case 'CREATE_NODE': return createNode(state, message.tabId, message.windowId, message.allowScrolled);
    case 'RESOLVE': return resolvePending(state, message.targetId);
    case 'CANCEL_PENDING': return cancelPending(state);
    case 'RESOLVE_TAB': return inTabQueue(() => resolveTab(state, message.follow));
    case 'RENAME': return rename(state, message.id, message.name);
    case 'DELETE': return remove(state, message.id);
    case 'SET_CURRENT': return setCurrent(state, message.id, message.tabId);
    case 'RESET': return reset(state);
    case 'SET_SETTINGS': return setSettings(state, message.settings);
    case 'REMOVE_ACTION': return removeAction(state, message.edgeId, message.index);
    case 'REMOVE_BUFFERED': return removeBuffered(state, message.index, message.time);
    case 'SET_WAIT': return setWait(state, message.edgeId, message.index, message.ms);
    case 'SET_BUFFERED_WAIT': return setBufferedWait(state, message.index, message.time, message.ms);
    case 'SET_BOT': return setBot(state, message.edgeId, message.index, message.bot);
    case 'SET_BUFFERED_BOT': return setBufferedBot(state, message.index, message.time, message.bot);
    case 'SET_REGIONS': return setRegions(state, message);
    case 'REFRESH_NODE': return refreshNodeElements(state, message.nodeId, message.tabId);
    case 'SET_LOCATORS': return setLocators(state, message.edgeId, message.index, message.time, message);
    case 'MERGE_NODES': return mergeNodes(state, message.keepId, message.removeId);
    case 'UNDO': return undo(state);
    case 'REPLAY': return setReplay(state, message);
    case 'NEW_GRAPH': return newGraph(state);
    case 'SWITCH_GRAPH': return switchGraph(state, message.id);
    case 'RENAME_GRAPH': return renameGraph(message.id, message.name);
    case 'DELETE_GRAPH': return deleteGraph(state, message.id);
    case 'IMPORT_GRAPH': return importGraph(state, message.graph);
    case 'NEW_SCENARIO': return newScenario(state, message.scenario);
    case 'SAVE_SCENARIO': return saveScenario(state, message.scenario);
    case 'DELETE_SCENARIO': return deleteScenario(state, message.id);
    case 'RECORD_NAVIGATE': return addAction(state, message.tabId, navigateAction(message.url, Date.now()));
    case 'CLEAR_BUFFER': return clearBuffer(state);
  }
}


// -----------------------------------------------------------------------------
// PANELDE OYNATMA: oynatma sürerken kayıt durur
// -----------------------------------------------------------------------------
// Panel bir koşuyu kullanıcının kendi tarayıcısında oynatırken (sidepanel/replay.js) fare ve
// klavye olayları gerçek kullanıcı olayı gibi gelir (isTrusted); kaydedilmemelidir. Oynatma
// sürerken kayda giden her yol (aksiyon, ekran, gezinme, yakınlaştırma, sekme olayları) yok
// sayılır. Bayrak chrome.storage.session'dadır: service worker uyuyup uyansa da kalır,
// tarayıcı kapanınca silinir. Oynatmadan önce bekleyen aksiyonlar atılır (panel önce sorar).
// Oynatma bitince tarayıcı başka bir ekrandadır: koşu geçtiyse kayıt vardığı node'dan ve
// oynatmanın bittiği sekmede sürer ("Buradan devam et" gibi); geçmediyse ya da durdurulduysa
// şu anki node bilinmez, kullanıcı bir node seçip "Buradan devam et"e basar.
let replayPromise = null;

function isReplaying() {
  replayPromise ??= chrome.storage.session.get('replay').then((r) => Boolean(r.replay));
  return replayPromise;
}

async function setReplay(state, { active, endNodeId = null, tabId = null }) {
  replayPromise = Promise.resolve(Boolean(active));
  await chrome.storage.session.set({ replay: Boolean(active) });
  const settings = await getSettings();
  if (active) {
    state.buffer = [];
    notifyMonitor({ tabId: null }, settings, state.tabId); // kayıt sekmesi izlemeyi bıraksın
    return save(state);
  }
  // Oynatma sekme kapatmış olabilir: kapananlar kayıttan düşer.
  const open = await Promise.all(state.tabs.map((t) => chrome.tabs.get(t.id).then(() => t, () => null)));
  state.tabs = open.filter(Boolean);
  if (!state.tabs.some((t) => t.id === state.tabId)) state.tabId = null;
  const previous = state.tabId;
  const node = state.nodes.find((n) => n.id === endNodeId);
  const tab = node && tabId !== null ? await chrome.tabs.get(tabId).catch(() => null) : null;
  Object.assign(state, { buffer: [], idleSince: Date.now() });
  if (node) {
    Object.assign(state, { currentNodeId: node.id, screen: node.elements });
    if (tab) Object.assign(state, { tabId: tab.id, tabs: [{ id: tab.id, url: tab.url, title: tab.title }], viewport: node.viewport ?? null });
  } else {
    Object.assign(state, { currentNodeId: null, screen: null });
  }
  notifyMonitor(state, settings, previous);
  return save(state);
}


// -----------------------------------------------------------------------------
// AKSİYONLAR
// -----------------------------------------------------------------------------

// screen: aksiyonun yapıldığı andaki ekran (content.js gönderir; background'ın yakaladığı
// aksiyonlarda yok). Yalnızca önceki aksiyon hâlâ açıksa, onun sonrası olarak kullanılır.
// Önceki aksiyon kapandıysa kullanılmaz: yazmada bu ekran yazılanın sonrasıdır; aksiyonun
// öncesi, son görülen state'tir.
// replaces: bu aksiyonun yerini aldığı, aynı hareketten önceki aksiyonun zamanı. Çift/üçlü
// tıklamayla metin seçilince hareketin ilk tıklaması ya da kelime seçimi düşer (content.js > onMouseUp);
// çoklu tıklama da hareketin önceki tıklamasının yerine geçer (content.js > onClick).
// clickLabel: çoklu tıklamada tek tıklamanın etiketi. Çoklu tıklama kaydedilmiyorsa (Ayarlar)
// aksiyon sıradan bir tıklama olarak eklenir, öncekinin yerine geçmez: N ayrı tıklama.
// gestureScreen: çoklu tıklamada hareketin ilk tıklamasının öncesi (aksiyonun öncesi odur).
// viewport: aksiyonun gönderildiği andaki sayfa boyutu (content.js gönderir; bkz. observeScreen).
// typingSince: yazma aksiyonunda yazmaya başlanan an (bkz. waitBefore).
async function addAction(state, tabId, action, options = {}) {
  const settings = await getSettings();
  // Kayıt başlamadıysa ya da aksiyon başka bir sekmeden geldiyse yok say.
  if (state.tabId === null || tabId !== state.tabId) return;
  return pushAction(state, settings, action, options);
}

// Aksiyonu buffer'a ekler (sekme kontrolünden sonra; sekme aksiyonlarını background kendisi ekler).
function pushAction(state, settings, action, { screen = null, replaces = null, viewport = null, typingSince = null, clickLabel = null, gestureScreen = null } = {}) {
  if (action.type === 'multiclick' && !isActionEnabled(settings, 'multiclick')) {
    const { count: _, ...click } = action;
    action = { ...click, type: 'click', label: clickLabel ?? click.label };
    replaces = null;
  } else if (action.type === 'multiclick') {
    screen = gestureScreen ?? screen; // öncesi: hareketin ilk tıklamasının öncesi
  }
  if (viewport) state.viewport = viewport;
  noteTabUrl(state, action.url);
  if (replaces && state.buffer.at(-1)?.time === replaces) state.buffer.pop();
  // Aynı tuşa sayfa durulmadan yeniden basıldıysa (basılı tutma dahil) tek aksiyondur.
  const open = openAction(state);
  if (action.type === 'key' && open?.type === 'key' && open.key === action.key && open.selector === action.selector) {
    open.count++;
    open.label = `Press ${open.key} ×${open.count}`;
    return save(state);
  }
  // Pencere boyutu sayfa durulmadan yine değiştiyse (sürükleme sürüyor) tek aksiyondur:
  // varılan boyut güncellenir.
  if (action.type === 'resize' && open?.type === 'resize') {
    open.viewport = action.viewport;
    return save(state);
  }
  if (open) observeScreen(state, screen, settings, viewport);
  else waitBefore(state, settings, action, screen, typingSince);
  // Ayarlarda işaretli olmayan tipteki aksiyon "Bekleyen aksiyonlar"a eklenmez.
  if (isActionEnabled(settings, action.type)) state.buffer.push(action);
  state.idleSince = null; // aksiyon yapıldı: boşluk, etkisi durulunca yeniden başlar
  return save(state);
}
//bufferı temizler
function clearBuffer(state) {
  if (state.pending) throw new Error('Önce bekleyen "aynı node mu?" sorusunu cevaplayın.');
  state.buffer = [];
  return save(state);
}
// Sayfa durulunca gelen ekran: açık aksiyonu kapatır; açık aksiyon yoksa ekran aksiyonsuz
// değişmiş olabilir (bkz. observeIdle).
async function onScreen(state, tabId, screen, viewport, url) {
  if (state.tabId === null || tabId !== state.tabId) return;
  const settings = await getSettings();
  if (viewport) state.viewport = viewport;
  noteTabUrl(state, url);
  if (openAction(state)) observeScreen(state, screen, settings, viewport);
  else observeIdle(state, settings, screen, Date.now(), url);
  return save(state);
}

// ACTION ve SCREEN'in cevabı: bu sekme ekranı aksiyonsuz da izlesin mi (monitor), fareyle
// üzerine gelmeyi kaydetsin mi (hover)? Yalnızca kayıt sekmesi. İzleme "Beklemeleri kaydet"
// ya da "Üzerine gelme" açıkken gerekir: JS ile açılan menü DOM'u fare hareketinden sonra
// değiştirir (bkz. content.js > setWatch). Yeni yüklenen sayfa bunu ilk bildiriminin cevabından öğrenir.
async function monitorFor(state, tabId) {
  return watchOf(await getSettings(), state.tabId !== null && tabId === state.tabId);
}

function watchOf(settings, recording) {
  const hover = recording && isActionEnabled(settings, 'hover');
  return { monitor: recording && (settings.recordWaits || hover), hover };
}

// Ayar değişince ya da kayıt bir sekmeye bağlanınca o sekmeye hemen bildirilir; kayıt başka
// sekmeye geçtiyse önceki sekme izlemeyi bırakır.
function notifyMonitor(state, settings, previousTabId = null) {
  if (previousTabId !== null && previousTabId !== state.tabId) {
    chrome.tabs.sendMessage(previousTabId, { type: 'MONITOR', ...watchOf(settings, false) }).catch(() => { });
  }
  if (state.tabId === null) return;
  chrome.tabs.sendMessage(state.tabId, { type: 'MONITOR', ...watchOf(settings, true) }).catch(() => { });
}


// -----------------------------------------------------------------------------
// AKSİYONUN ETKİSİ: "state'i değiştirdi mi?"
// -----------------------------------------------------------------------------
// Hafızada tek bir state tutulur: hemen önceki (state.screen). Node oluşturulunca ya da
// "Buradan devam et" denince o node'un state'i olur. Aksiyondan sonra sayfa durulunca content.js
// yeni ekranı bildirir (SCREEN); aksiyon, önceki state ile bu ekran karşılaştırılarak
// işaretlenir (changed) ve ekran yeni "hemen önceki state" olur. Ekranın kendisi aksiyonda
// saklanmaz. İşaret yalnızca edge düzenlemedeki silme uyarısı içindir (docs/01 > Edge
// düzenleme) ve işaretlendiği andaki Ayarlar'la hesaplanır.
//
// Sonrası bildirilmeden yeni aksiyon gelirse (ör. yazıp hemen Enter) açık aksiyon, yeni
// aksiyonun yapıldığı andaki ekranla kapatılır. Ekransız gelen aksiyonda (background'ın
// yakaladıkları ve pencere boyutu) iki aksiyonun etkisi ayrılamaz; ikisi de "bilinmiyor" (null) olur.

// Sonrası henüz görülmemiş aksiyon: buffer'ın sonundaki işaretsiz aksiyon.
function openAction(state) {
  const last = state.buffer.at(-1);
  return last && last.changed === undefined ? last : null;
}

// viewport: ekranın görüldüğü andaki sayfa boyutu. Yakınlaştırma sayfanın CSS piksel boyutunu
// ve piksel oranını da değiştirir; kapanan yakınlaştırma aksiyonu varılan boyutu saklar.
// Tekrar oynatırken tarayıcı yakınlaştırması olmayan araçlar (Playwright) aynı ekranı bu
// boyutla kurar.
function observeScreen(state, screen, settings, viewport = null) {
  const open = openAction(state);
  if (open) {
    const regions = currentRegions(state);
    const before = stateCounts(state.screen, settings, regions);
    const after = stateCounts(screen, settings, regions);
    open.changed = before && after ? !sameCounts(before, after) : null;
    if (open.type === 'zoom' && viewport) open.viewport = viewport;
    // Tab ile odak ve fareyle üzerine gelme yalnızca state'i değiştirdiyse aksiyondur; formda
    // alandan alana geçmek, fareyi bir butonun üzerinden geçirmek gürültüdür.
    if ((open.type === 'focus' || open.type === 'hover') && open.changed === false) state.buffer.pop();
    state.idleSince = Date.now(); // aksiyonun etkisi duruldu: boşluk başlar
  }
  state.screen = screen;
}


// -----------------------------------------------------------------------------
// BEKLEMELER (Ayarlar > Beklemeleri kaydet)
// -----------------------------------------------------------------------------
// Bazı durumlara hiçbir tıklamayla ulaşılmaz, yalnızca beklenerek ulaşılır: internet
// bankacılığında oturum zaman aşımı kullanıcıyı çıkışa atar. Anahtar açıkken aksiyonlar
// arasındaki süre 'wait' aksiyonu olarak kaydedilir. Bekleme sayfaya dokunmaz ama ekranı
// değiştirebilir; bunu görmek için kayıt sekmesinin ekranı aksiyonsuz da izlenir
// (content.js > setWatch). Bekleme elle eklenmez, kaydedilir: gözlenmiş bir aksiyondur.
//
// state.idleSince: ekranın son aksiyondan (ya da node'dan) sonra durulduğu an. Aksiyon
// yapılınca null olur, etkisi durulunca (observeScreen) yeniden başlar.
//   - Ekran bu sırada kendiliğinden değişirse bekleme o anda kapanır ve "ekranı değiştirdi"
//     işaretini alır; süresi değişime kadar geçen süredir, ne kadar kısa olursa olsun
//     kaydedilir. Sonraki boşluk yeni bir beklemedir.
//   - Ekran değişmediyse iki aksiyon arasındaki boşluk en az minWaitSeconds sürdüyse
//     "ekranı değiştirmedi" bekleme olarak ikinci aksiyondan önce eklenir. Node oluştuktan
//     (ya da "Buradan devam et"ten) sonraki ilk aksiyona kadar geçen süre de böyledir: bekleme
//     edge'in ilk aksiyonu olur.
//   - Son aksiyondan "Node oluştur"a kadar geçen süre aksiyonlar arasında değildir; ekran
//     değişmediyse kaydedilmez.

// Açık aksiyon yokken görülen ekran: önceki ekrandan farklıysa aradaki bekleme ekranı
// değiştirmiştir. Ayar kapalıyken yalnızca ekranı "hemen önceki state" yapar.
function observeIdle(state, settings, screen, now, url) {
  const regions = currentRegions(state);
  const before = stateCounts(state.screen, settings, regions);
  const after = stateCounts(screen, settings, regions);
  if (settings.recordWaits && state.idleSince !== null && before && after && !sameCounts(before, after)) {
    state.buffer.push(waitAction(state.idleSince, now, url, true));
    state.idleSince = now;
  }
  state.idleSince ??= now; // önceki aksiyon kaydedilmeyen bir tipteydi: boşluk şimdi başlar
  state.screen = screen;
}

// Aksiyondan önceki boşluk. Aksiyonun ekranı (yapıldığı an) öncekinden farklıysa izlemenin
// henüz bildirmediği bir değişim vardır. Boşluk alt sınırdan uzunsa bu, ekranı değiştiren bir
// beklemedir; kısaysa değişim aksiyona yaklaşırken olmuştur (ör. fare tıklanacak butona
// giderken bir menüden çıktı) ve aksiyonun öncesine katılır. Yazmada aksiyonun ekranı
// yazılanın sonrasıdır, karşılaştırılmaz; bekleme yazmaya başlanan anda biter. Kaydırmada da
// öyle: ekran kaydırma başladıktan sonra alınır (content.js > onScroll); karşılaştırılsa
// kaydırma "ekranı değiştirmedi" görünürdü.
function waitBefore(state, settings, action, screen, typingSince) {
  const end = typingSince ?? action.time;
  const long = state.idleSince !== null && end - state.idleSince >= settings.minWaitSeconds * 1000;
  if (screen && action.type !== 'input' && action.type !== 'scroll' && !typingSince) {
    if (long) observeIdle(state, settings, screen, end, action.url);
    else state.screen = screen;
  }
  const previous = state.buffer.at(-1);
  const counts = !previous || previous.type !== 'wait'; // node'dan sonraki ilk aksiyon ya da iki aksiyonun arası
  if (settings.recordWaits && counts && long) {
    state.buffer.push(waitAction(state.idleSince, end, action.url, false));
  }
}

function waitAction(from, to, url, changed) {
  return { type: 'wait', ms: Math.round(to - from), label: 'Wait', selector: null, url, time: Math.round(from), changed };
}

// OTOMATİK BEKLEME (Ayarlar > Aksiyon sonrası bekleme): edge kaydedilirken bekleme olmayan her
// aksiyonun arkasına autoWaitMs süreli bir bekleme eklenir; edge bu yüzden her zaman bir
// beklemeyle biter. Aksiyonun arkasında zaten kaydedilmiş bir bekleme varsa (Beklemeleri kaydet)
// o kalır, kendi süresiyle otomatiğin yerine geçer. Kayıt sırasında "Bekleyen aksiyonlar"a
// eklenmez: buffer'ın son aksiyonu açık aksiyondur (sonrası bekleniyor, yazma ve kaydırma
// birleşir); bekleme yalnızca liste edge olunca girer.
// Etkisi ölçülmez (changed: null): önceki aksiyonun yüklemesi bekleme sırasında sürebilir;
// runner onu sapma saymasın. Panel 'auto' işaretinden "otomatik eklendi" gösterir.
const MAX_AUTO_WAIT_MS = 60000;

function withAutoWaits(actions, settings) {
  return actions.flatMap((action, i) => action.type === 'wait' || actions[i + 1]?.type === 'wait'
    ? [action]
    : [action, { type: 'wait', ms: settings.autoWaitMs, label: 'Wait', selector: null, url: action.url, time: action.time, changed: null, auto: true }]);
}

// Adres çubuğuna yazma, geri/ileri ve yenileme sayfanın İÇİNDE olmadığı için
// content.js bunları göremez. Tarayıcı seviyesindeki bu gezinmeleri buradan yakalıyoruz.
//   onCommitted           : klasik sayfa geçişleri (yeni HTML yüklenir)
//   onHistoryStateUpdated : SPA geçişleri (React/Vue router; sayfa yeniden yüklenmez)
chrome.webNavigation.onCommitted.addListener(onNavigation);
chrome.webNavigation.onHistoryStateUpdated.addListener(onNavigation);

async function onNavigation(details) {
  if (details.frameId !== 0) return; // sadece ana sayfa, iframe'ler değil
  if (await isReplaying()) return;
  const action = navigationAction(details);
  if (action) addAction(await getState(), details.tabId, action);
}

function navigationAction({ url, transitionType, transitionQualifiers, timeStamp }) {
  const base = { url, selector: null, time: Math.round(timeStamp) };
  if (transitionQualifiers.includes('forward_back')) return { ...base, type: 'history', label: 'Back' };
  if (transitionType === 'reload') return { ...base, type: 'reload', label: 'Reload' };
  if (['typed', 'auto_bookmark', 'generated'].includes(transitionType)) return navigateAction(url, timeStamp);
  return null; // Link tıklaması / form gönderimi: content.js zaten 'click' / 'enter' olarak kaydetti.
}

// Adrese gitme. Panelin açtığı gezinme (oynatmadan önce "Başlangıç node'una dön") de böyle
// kaydedilir (RECORD_NAVIGATE): Chrome eklentinin açtığı gezinmeyi bağlantı sayar, burada
// görülmez; ama tarayıcı gerçekten gitti, kayıt sürerse edge'e girmelidir.
function navigateAction(url, time) {
  return { type: 'navigate', label: 'GoTo ' + (lastPathSegment(url) || new URL(url).hostname), url, selector: null, time: Math.round(time) };
}

// Tarayıcı yakınlaştırması (Ctrl + / Ctrl -, Ctrl + tekerlek, menü) da sayfanın içinde
// olmadığı için buradan yakalanır. State yalnızca ekrana sığan elementlerden oluştuğu için
// yakınlaştırma da kaydırma gibi state'i değiştirebilir. Varılan oran ve sayfa boyutu
// (bkz. observeScreen) kaydedilir: tekrar oynatırken sekme aynı orana ayarlanır ya da
// otomasyon aracında aynı boyut kurulur. Chrome oranı site başına sakladığı için başka bir
// siteye geçince oran kendiliğinden de değişebilir; oran mutlak olduğu için bu zararsızdır.
// Art arda gelen yakınlaştırmalar (tekerleğin her çentiği) sayfa durulmadan geldiği için tek
// aksiyondur: açık bir yakınlaştırma aksiyonu varsa oranı güncellenir, başlangıç oranına
// (fromZoom) dönüldüyse aksiyon düşer. Olaylar sırayla işlenir; yoksa iki çentik aynı anda
// "açık aksiyon yok" görüp iki ayrı aksiyon eklerdi.
let zoomQueue = Promise.resolve();
chrome.tabs.onZoomChange.addListener((change) => {
  zoomQueue = zoomQueue.then(() => onZoom(change)).catch(console.error);
});

async function onZoom({ tabId, oldZoomFactor, newZoomFactor }) {
  if (newZoomFactor === oldZoomFactor || await isReplaying()) return;
  const state = await getState();
  if (state.tabId !== tabId) return;
  const open = openAction(state);
  if (open?.type === 'zoom') {
    if (newZoomFactor === open.fromZoom) state.buffer.pop();
    else Object.assign(open, { zoom: newZoomFactor, label: zoomLabel(open.fromZoom, newZoomFactor) });
    return save(state);
  }
  const { url } = await chrome.tabs.get(tabId);
  return addAction(state, tabId, {
    type: 'zoom', zoom: newZoomFactor, fromZoom: oldZoomFactor, label: zoomLabel(oldZoomFactor, newZoomFactor),
    selector: null, url, time: Date.now(),
  });
}

function zoomLabel(from, to) {
  return to > from ? 'Zoom in' : 'Zoom out';
}


// -----------------------------------------------------------------------------
// SEKMELER: kayıt birden fazla sekmeye yayılabilir
// -----------------------------------------------------------------------------
// Akış bir sekmede başlar ama başka sekmede sürebilir: site yeni sekme ya da pencere açar
// (target=_blank, ödeme / OAuth penceresi) ya da kullanıcı başka bir sitenin sekmesine geçer
// (e-postadaki doğrulama linki). Kayda katılmamış bir sekme aktif olunca panel sorar
// (state.tabPrompt): "Evet" -> kayıt o sekmede sürer; "Hayır" -> sekme hatırlanır, bir daha
// sorulmaz, kayıt eski sekmede kalır ve o sekmedeki aksiyonlar yok sayılır. Kullanıcı kayıt
// sekmesine dönünce kayıt kaldığı yerden sürer.
//   state.tabs           : kayda katılan sekmeler { id, url } (url: son bilinen adres)
//   state.tabId          : bunlardan aktif olanı; aksiyonlar yalnızca ondan kabul edilir
//   state.declinedTabs   : "Hayır" denen sekmeler
//   state.pageOpenedTabs : kayıt sekmelerinin açtığı sekmeler: açılış önceki aksiyonun sonucudur
// Sekme geçişleri 'tab' aksiyonudur: open (sayfa açtı / kullanıcı açtı), switch, close. Kayda
// katılmış sekmeler arası geçiş sorulmaz. Tekrar oynatırken sekme adresiyle (URL şablonu)
// bulunur: Chrome'un sekme id'si tekrar oynatmada aynı kalmaz, yol da kayıttaki sırayla
// yürümeyebilir (bkz. runner/lib/actions.js).
// Olaylar sırayla işlenir: kapanan sekmenin ve yerine aktif olan sekmenin olayları birlikte gelir.
let tabQueue = Promise.resolve();

function inTabQueue(fn) {
  const run = tabQueue.then(fn);
  tabQueue = run.catch(console.error);
  return run;
}

// Panelde oynatma sürerken sekme olayları kayda girmez (bkz. PANELDE OYNATMA).
const unlessReplaying = (fn) => async () => (await isReplaying() ? undefined : fn());

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => inTabQueue(unlessReplaying(() => onTabOpenedByPage(details))));
chrome.tabs.onActivated.addListener(({ tabId }) => inTabQueue(unlessReplaying(() => onTabActivated(tabId))));
chrome.tabs.onUpdated.addListener((tabId, change) => inTabQueue(unlessReplaying(() => onTabUpdated(tabId, change))));
chrome.tabs.onRemoved.addListener((tabId, info) => inTabQueue(unlessReplaying(() => onTabRemoved(tabId, info))));

// Sekmenin aktif olduğu olay bundan önce gelebilir; bekleyen soru varsa o da güncellenir.
async function onTabOpenedByPage({ sourceTabId, tabId }) {
  const state = await getState();
  if (!state.tabs.some((t) => t.id === sourceTabId)) return;
  state.pageOpenedTabs.push(tabId);
  if (state.tabPrompt?.tabId === tabId) state.tabPrompt.openedByPage = true;
  return save(state);
}

async function onTabActivated(tabId) {
  const state = await getState();
  if (state.nodes.length === 0) return;
  if (tabId === state.tabId) return clearTabPrompt(state); // kayıt sekmesine dönüldü
  if (state.tabs.some((t) => t.id === tabId)) return enterTab(state, tabId, 'switch');
  if (state.declinedTabs.includes(tabId)) return clearTabPrompt(state);
  return askForTab(state, tabId);
}

// Soru: kayda katılmamış sekme. Eklentinin kendi sayfaları (panel bir sekmede açıldıysa) sorulmaz.
async function askForTab(state, tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.url?.startsWith(chrome.runtime.getURL(''))) return;
  state.tabPrompt = { tabId, url: tab.url ?? '', title: tab.title ?? '', openedByPage: state.pageOpenedTabs.includes(tabId) };
  return save(state);
}

function clearTabPrompt(state) {
  if (!state.tabPrompt) return;
  state.tabPrompt = null;
  return save(state);
}

// Soru beklerken kullanıcı o sekmede adres yazabilir (Ctrl+T ile açılan boş sekme): kart güncellenir.
async function onTabUpdated(tabId, change) {
  const state = await getState();
  if (state.tabPrompt?.tabId !== tabId || !(change.url || change.title)) return;
  if (change.url) state.tabPrompt.url = change.url;
  if (change.title) state.tabPrompt.title = change.title;
  return save(state);
}

// Kayda katılmış bir sekme kapanırsa ve kayıtta başka sekme kaldıysa kapanış bir aksiyondur.
// Aktif sekme kapandıysa Chrome'un aktif yaptığı sekmeye geçilir (kayda katılmışsa). Kayıtta
// sekme kalmadıysa kayıt durur: başka bir sekmede "Evet" ya da "Buradan devam et" ile sürer.
async function onTabRemoved(tabId, { windowId }) {
  const state = await getState();
  if (state.tabPrompt?.tabId === tabId) state.tabPrompt = null;
  state.declinedTabs = state.declinedTabs.filter((t) => t !== tabId);
  state.pageOpenedTabs = state.pageOpenedTabs.filter((t) => t !== tabId);
  const closed = state.tabs.find((t) => t.id === tabId);
  if (!closed) return save(state);
  state.tabs = state.tabs.filter((t) => t.id !== tabId);
  const active = tabId === state.tabId;
  if (active) state.tabId = null;
  if (state.tabs.length) {
    pushAction(state, await getSettings(), tabAction('close', closed, { active }));
    const [now] = active ? await chrome.tabs.query({ active: true, windowId }) : [];
    if (now && state.tabs.some((t) => t.id === now.id)) return enterTab(state, now.id, 'switch');
  }
  return save(state);
}

// Panelin cevabı. "Evet": kayıt bu sekmede sürer. Kayıt sekmesi kapanmışsa sekme şu anki
// node'un ekranında olmalıdır (bkz. resumeInTab).
async function resolveTab(state, follow) {
  const prompt = state.tabPrompt;
  if (!prompt) return;
  state.tabPrompt = null;
  if (!follow) {
    state.declinedTabs.push(prompt.tabId);
    return save(state);
  }
  if (state.tabId === null) return resumeInTab(state, prompt.tabId);
  return enterTab(state, prompt.tabId, 'open', { by: prompt.openedByPage ? 'page' : 'user' });
}

// Kayıt bu sekmede sürer: sekme geçişi aksiyon olarak eklenir; sekmenin ekranı geçişin sonrası
// olur. Sekmenin görünen alanı öncekinden farklıysa (başka pencere) ardından bir 'resize'
// eklenir: tekrar oynatırken o sekme de aynı boyutta olsun.
async function enterTab(state, tabId, operation, extra = {}) {
  const settings = await getSettings();
  const tab = await chrome.tabs.get(tabId);
  const previous = state.tabId;
  pushAction(state, settings, tabAction(operation, tab, extra));
  state.tabId = tabId;
  if (!state.tabs.some((t) => t.id === tabId)) state.tabs.push({ id: tabId, url: tab.url, title: tab.title });
  const page = await chrome.tabs.sendMessage(tabId, { type: 'GET_FINGERPRINT' }).catch(() => null);
  if (page) {
    const resized = state.viewport && !sameViewport(state.viewport, page.viewport);
    observeScreen(state, page.elements, settings, page.viewport);
    if (resized) {
      pushAction(state, settings, { type: 'resize', selector: null, viewport: page.viewport, label: 'Resize', url: page.url, time: Date.now() });
      observeScreen(state, page.elements, settings);
    }
    state.viewport = page.viewport;
  }
  notifyMonitor(state, settings, previous);
  return save(state);
}

// Kayıt sekmesi kapanmıştı: kayıt yalnızca bu sekme şu anki node'un ekranındaysa sürer (URL
// şablonu ve edge set'i aynı); değilse sonraki edge'ler kayıttaki ekranlarla tutmazdı.
async function resumeInTab(state, tabId) {
  const settings = await getSettings();
  const node = state.nodes.find((n) => n.id === state.currentNodeId);
  const page = await chrome.tabs.sendMessage(tabId, { type: 'GET_FINGERPRINT' }).catch(() => null);
  const same = node && page && urlKey(page.url) === node.urlKey
    && sameCounts(stateCounts(node.elements, settings, regionsOf(state, node)), stateCounts(page.elements, settings, regionsOf(state, node)));
  if (!same) {
    await save(state);
    return { notice: `Bu sekme şu anki node'un${node ? ` (${node.name})` : ''} ekranında değil. O ekrana gidip tekrar deneyin ya da graph'ta bir node seçip "Buradan devam et"e basın.` };
  }
  Object.assign(state, { tabId, tabs: [{ id: tabId, url: page.url, title: page.title }], buffer: [], screen: page.elements, viewport: page.viewport, idleSince: Date.now() });
  notifyMonitor(state, settings);
  await save(state);
  return { notice: `Kayıt bu sekmede sürüyor (${node.name}).` };
}

// tab: { url, title } (Chrome sekmesi ya da state.tabs girdisi)
function tabAction(operation, tab, extra = {}) {
  const verb = { open: 'Open tab', switch: 'Switch to tab', close: 'Close tab' }[operation];
  return { type: 'tab', operation, url: tab.url, ...extra, selector: null, label: `${verb} ${pageName(tab)}`.trim(), time: Date.now() };
}

// Sekmenin kısa adı: adresin son anlamlı parçası, yoksa sayfa başlığı, o da yoksa alan adı.
function pageName({ url, title }) {
  try {
    return lastPathSegment(url) || title || new URL(url).hostname;
  } catch {
    return title ?? '';
  }
}

function sameViewport(a, b) {
  return a.width === b.width && a.height === b.height && a.devicePixelRatio === b.devicePixelRatio;
}

// Aktif kayıt sekmesinin son bilinen adresi (kapanırken ya da geçişte bilinsin).
function noteTabUrl(state, url) {
  const tab = state.tabs.find((t) => t.id === state.tabId);
  if (tab && url) tab.url = url;
}


// -----------------------------------------------------------------------------
// NODE OLUŞTURMA — projenin çekirdeği
// -----------------------------------------------------------------------------
// Akış (docs/01-mimari.md > "Node oluştur akışı"):
//   1) İlk node değilse ve bekleyen aksiyon yoksa: node oluşturma, sadece bildir
//   2) Sayfanın parmak izini al, aynı state'teki node'ları ara (URL şablonu + element kümesi birebir aynı)
//   3) Ekran görüntüsünü al, buffer'daki aksiyonları al (yeni edge'in aksiyonları)
//   4) Element kümesi birebir aynı node var mı?
//        evet  -> kararı kullanıcıya bırak (pending); panel onay kartı TÜM eşleşenleri
//                 seçenek olarak gösterir, kullanıcı birini seçer ya da yeni node der
//        hayır -> yeni node oluştur, SORU SORULMAZ (küme tek elementle bile farklıysa)
//   5) Mevcut node'dan hedef node'a edge çiz
// allowScrolled: ilk node kaydırılmış sayfada oluşturulsun mu (kullanıcı uyarıya "Yine de
// oluştur" dedi). Bkz. aşağıda "Başlangıç node'u sayfanın en üstünde".

async function createNode(state, tabId, windowId, allowScrolled = false) {
  if (state.pending) throw new Error('Önce bekleyen "aynı node mu?" sorusunu cevaplayın.');
  // Kayda katılmamış bir sekme: "bu sekmede devam edilsin mi?" sorusu (yeniden) sorulur. Daha
  // önce "Hayır" denmiş olabilir; "Node oluştur"a basan kullanıcı fikrini değiştirmiştir.
  if (state.nodes.length > 0 && tabId !== state.tabId) {
    if (state.tabs.some((t) => t.id === tabId)) throw new Error('Kayıt başka bir sekmede sürüyor. O sekmeye dönün.');
    state.declinedTabs = state.declinedTabs.filter((t) => t !== tabId);
    await askForTab(state, tabId);
    return { notice: 'Farklı bir sekmedesiniz. Grafa bu sekmede devam etmek için paneldeki soruyu cevaplayın.' };
  }
  // Aksiyonsuz bir edge tekrar oynatılamaz. Bu yüzden ilk node dışında, son node'dan beri
  // hiç aksiyon kaydedilmediyse node oluşturulmaz. (Panel bu durumda butonu zaten kilitler.)
  // Beklemeler kaydediliyorsa ekran beklerken değişmiş olabilir; önce ekrana bakılır.
  const settings = await getSettings();
  if (state.nodes.length > 0 && state.buffer.length === 0 && !settings.recordWaits) {
    return { notice: 'Bekleyen aksiyon yok. Node oluşturmak için önce sayfada bir aksiyon yapın.' };
  }

  let page;
  try {
    page = await chrome.tabs.sendMessage(tabId, { type: 'GET_FINGERPRINT' });
  } catch {
    throw new Error('Bu sayfaya erişilemedi. Sayfayı yenileyip (F5) tekrar deneyin. (chrome:// sayfaları desteklenmez.)');
  }

  // Başlangıç node'u sayfanın en üstünde: test (panelde "Başlangıç node'una dön", runner)
  // başlangıç adresini açınca sayfa en üstte gelir. Başlangıç kaydırılmış ekranda alınırsa
  // ekran tutmaz; kullanıcı kaydırmayı her testte elle yapmak zorunda kalır. Node oluşturulmaz,
  // panel uyarır (panel.js > confirmScrolledStart); kullanıcı "Yine de oluştur" derse tekrar gelir.
  if (state.nodes.length === 0 && !allowScrolled && (page.scroll?.x || page.scroll?.y)) return { scrolled: page.scroll };

  const capture = { ...page, urlKey: urlKey(page.url) };
  const matches = findSameStateNodes(state, capture, settings);
  // Bu ekran açık aksiyonun sonrasıdır; sıradaki aksiyonun öncesi de node'un state'i. Açık
  // aksiyon yoksa ekran beklerken değişmiş olabilir (bkz. observeIdle).
  if (openAction(state)) observeScreen(state, page.elements, settings, page.viewport);
  else if (state.nodes.length > 0) observeIdle(state, settings, page.elements, Date.now(), page.url);
  // Bekleyen tek aksiyon state'i değiştirmeyen bir odaktıysa düşmüştür (bkz. observeScreen).
  if (state.nodes.length > 0 && state.buffer.length === 0) {
    await save(state);
    return { notice: 'Bekleyen aksiyon yok. Node oluşturmak için önce sayfada bir aksiyon yapın.' };
  }

  capture.screenshot = await takeScreenshot(windowId);
  const actions = state.buffer;
  state.buffer = [];
  state.screen = page.elements;
  state.idleSince = Date.now(); // node'un ekranında boşluk başlar
  state.viewport = page.viewport;
  state.tabId = tabId;
  if (!state.tabs.length) state.tabs = [{ id: tabId, url: page.url, title: page.title }];
  notifyMonitor(state, settings);

  if (matches.length) {
    state.pending = { capture, actions, candidateIds: matches.map((n) => n.id) };
  } else {
    commit(state, capture, actions, null, settings);
  }
  await save(state);
}

// Chrome ekran görüntüsünü saniyede en fazla 2 kez izin verir. Hızlı art arda
// basılırsa sınır aşılır; bu durumda 1 sn bekleyip bir kez daha deniyoruz.
async function takeScreenshot(windowId) {
  const options = { format: 'jpeg', quality: 40 };
  try {
    return await chrome.tabs.captureVisibleTab(windowId, options);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return chrome.tabs.captureVisibleTab(windowId, options);
  }
}

// Kullanıcı şu anki node'u seçip "node oluşturma, aksiyonlara devam et" dedi: yakalama
// atılır, kesilen aksiyonlar buffer'a geri döner. Karar beklerken yapılan aksiyonlar zaten
// buffer'daydı; zaman sırası korunsun diye geri dönenler onların önüne eklenir.
function cancelPending(state) {
  const pending = state.pending;
  if (!pending) return;
  state.pending = null;
  state.buffer = [...pending.actions, ...state.buffer];
  return save(state);
}

// Kullanıcı onay kartında aday node'lardan birini seçti (targetId) ya da "yeni node" dedi (null).
async function resolvePending(state, targetId) {
  const pending = state.pending;
  if (!pending) return;
  if (targetId && !pending.candidateIds.includes(targetId)) return; // aday olmayan node'a bağlanmaz
  state.pending = null;
  // Node şimdi oluştu: karar beklerken aksiyon yapılmadıysa bekleme buradan başlar.
  if (!state.buffer.length) state.idleSince = Date.now();
  commit(state, pending.capture, pending.actions, targetId ?? null, await getSettings());
  return save(state);
}

// targetId verilmişse o node'a bağlan, verilmemişse yeni node oluştur. Edge'in aksiyonlarına
// otomatik beklemeler eklenir (withAutoWaits).
function commit(state, capture, actions, targetId, settings) {
  if (!state.nodes.some((n) => n.id === targetId)) {
    const node = {
      id: 'n' + state.nextId++,
      name: uniqueNodeName(state, 'v_' + (toPascalCase(lastPathSegment(capture.url)) || toPascalCase(capture.title) || 'Page')),
      url: capture.url,
      urlKey: capture.urlKey,
      title: capture.title,
      elements: capture.elements,
      viewport: capture.viewport, // kümenin alındığı sayfa boyutu: test aynı boyutta çalıştırılır
      screenshot: capture.screenshot,
    };
    state.nodes.push(node);
    state.startNodeId ??= node.id;
    targetId = node.id;
  }
  // Ekran henüz bir node değilken "yalnızca bu node" diye işaretlenen alanlar bu node'un olur
  if (state.nextRegions.length) {
    const target = state.nodes.find((n) => n.id === targetId);
    target.regions = [...new Set([...(target.regions ?? []), ...state.nextRegions])];
    state.nextRegions = [];
  }

  // Edge kuralı: mevcut node varsa ondan hedefe HER ZAMAN edge çizilir. Hedef mevcut
  // node'un kendisiyse bu bir self-loop'tur. (Aksiyonsuz edge buraya hiç gelmez;
  // createNode() bekleyen aksiyon yoksa baştan durur.)
  const from = state.currentNodeId;
  if (from) {
    // Edge'e adını son aksiyon verir. Kaydırma, pencere boyutu ve bekleme çoğu zaman asıl
    // aksiyonun yan ürünü olduğu için (sayfa tıklamadan sonra kendisi de kaydırabilir, arada
    // DevTools açılabilir) atlanır; edge sadece bunlardan oluşuyorsa adı onlardan gelir:
    // e_ScrollDown, e_Resize, e_Wait (ör. oturum zaman aşımı).
    const lastLabel = (actions.findLast((a) => !['scroll', 'resize', 'wait'].includes(a.type)) ?? actions.at(-1))?.label;
    state.edges.push({
      id: 'e' + state.nextId++,
      name: 'e_' + (toPascalCase(lastLabel ?? '') || 'Transition'),
      source: from,
      target: targetId,
      actions: withAutoWaits(actions, settings),
    });
  }

  state.currentNodeId = targetId;
}


// -----------------------------------------------------------------------------
// STATE EŞLEŞTİRME — "Bu sayfa zaten bir node mu?"
// -----------------------------------------------------------------------------
// Algoritmanın açıklaması ve örnekler: docs/03-state-eslestirme.md
//
// KURAL: Bir node'un etkileşimli elementleri (edge set) o node'dan çıkabilecek edge'leri
// belirler. Bu yüzden iki sayfa ancak URL şablonu VE edge set'i BİREBİR aynıysa aynı state
// olabilir. Edge set bir SAYILI kümedir: her element türü (anahtar) ve ekranda kaç tane
// olduğu. Tek bir tür ya da sayı bile farklıysa (5 "Sil" butonu yerine 4), ne kadar benzer
// olursa olsun yeni node oluşur ve kullanıcıya sorulmaz. Farklı edge set'leri tek node
// saymak, o node'dan çıkan edge'lerin bir kısmının sayfada olmayan elementlere
// dayanmasına (çakışmaya) yol açar.
//
// Edge'lerin hedefi de aynı düzeyde tutulur: "anahtar + ekrandaki sırası" (content.js >
// targetOf). Sayılar eşitse her "bu türün n'incisi" iki ekranda da vardır; çakışma olmaz.
//
// Element kümesine yalnızca Ayarlar'da işaretli etkileşimli türler girer. Seçim, yeni
// sayfaya ve TÜM mevcut node'lara karşılaştırma anında uygulanır: ayar kayıt ortasında
// değişse de her iki taraf aynı tanımla karşılaştırılır.

// Birebir eşleşen TÜM node'lar (yoksa boş dizi). Birden fazla olabilir: kullanıcı daha
// önce aynı küme için "yeni node" demiş ya da Ayarlar'da bir türün işaretini kaldırmış
// olabilir. Hepsi onay kartında seçenek olur; sıra: şu anki node önce, sonra oluşturulma sırası.
// Dinamik alanlar node'a göre değişebilir: her node kendi alanlarıyla (graph geneli + kendisininkiler)
// karşılaştırılır, ekran da aynı alanlarla.
function findSameStateNodes(state, capture, settings) {
  return state.nodes
    .filter((node) => {
      const regions = regionsOf(state, node);
      return node.urlKey === capture.urlKey && sameCounts(stateCounts(node.elements, settings, regions), stateCounts(capture.elements, settings, regions));
    })
    .sort((a, b) => (b.id === state.currentNodeId) - (a.id === state.currentNodeId));
}
// urlKey(), stateCounts() ve sameCounts(): settings.js (panel ve runner da kullanır)


// -----------------------------------------------------------------------------
// DİNAMİK ALANLAR (plan > D; settings.js > regionsOf)
// -----------------------------------------------------------------------------
// İçeriği veri gibi değişen bölgeler: içlerindeki etkileşimli elementler state'e girmez (node
// eşleştirme, "aksiyon state'i değiştirdi mi?", birleştirme, oynatma doğrulaması), aksiyon hedefinin
// sırası alanların dışındaki elementlerle hesaplanır (fingerprint.js > targetOf). Graph geneli
// alanlar state.regions'ta, yalnızca bir node'unkiler node.regions'ta.

// Kayıtta şu anki ekranın alanları: graph geneli + şu anki node'unkiler + oluşturulacak node'a
// işaretlenenler (nextRegions: ekran henüz bir node değilken "yalnızca bu node" denildi).
function currentRegions(state) {
  return [...new Set([...regionsOf(state, state.nodes.find((n) => n.id === state.currentNodeId)), ...state.nextRegions])];
}

// Birleştirilecek iki node'un karşılaştırması: graph geneli + iki node'un alanları.
function mergeRegions(state, a, b) {
  return [...new Set([...regionsOf(state, a), ...(b.regions ?? [])])];
}

// Alan listesini değiştirir (panel: Ekrandaki elementler menüsü, node detayındaki Alanlar, Dinamik
// alanlar kartı). Nereye: nodeId verilirse o node'un, next ise oluşturulacak node'un (kayıt ekranı
// henüz bir node değil; node oluşunca ona geçer, bkz. commit), ikisi de yoksa graph genelinin.
// regions: kapsam adları ("div#mp-itn"). add: listeyi değiştirmek yerine eklenir (oynatmadaki öneri, sidepanel/
// replay.js > askRegion: oynatılan kopyanın listesi ana graph'ınkinden eski olabilir). Geri alınabilir
// (oluşturulacak node'unki hariç).
// Döner: { notice, mergeable }. mergeable: alanlar yüzünden ayrı kalmış, şimdi birebir aynı olan node
// çiftleri [[id, id], …]; panel birleştirmeyi önerir, kendiliğinden birleştirmez (plan > S12).
async function setRegions(state, { nodeId = null, next = false, add = false, regions }) {
  if (state.pending) throw new Error('Önce bekleyen "aynı node mu?" sorusunu cevaplayın.');
  if (!Array.isArray(regions) || regions.some((r) => typeof r !== 'string' || !r.trim())) throw new Error('alan listesi geçersiz');
  const node = nodeId === null ? null : state.nodes.find((n) => n.id === nodeId);
  if (nodeId !== null && !next && !node) throw new Error('node bulunamadı');
  const old = next ? state.nextRegions : node ? node.regions ?? [] : state.regions;
  const list = [...new Set([...(add ? old : []), ...regions.map((r) => r.trim())])];
  const settings = await getSettings();
  const before = new Set(sameNodePairs(state, settings).map((pair) => pair.join()));
  let where;
  if (next) {
    state.nextRegions = list;
    where = 'oluşturulacak node';
  } else if (nodeId === null) {
    pushUndo(state, { kind: 'regions', nodeId: null, regions: state.regions });
    state.regions = list;
    where = "graph'ın bütün node'ları";
  } else {
    pushUndo(state, { kind: 'regions', nodeId, regions: node.regions ?? [] });
    if (list.length) node.regions = list;
    else delete node.regions;
    where = `"${node.name}" node'u`;
  }
  await save(state);
  const mergeable = sameNodePairs(state, settings).filter((pair) => !before.has(pair.join()));
  return { notice: `Dinamik alanlar (${where}): ${list.length ? list.join(', ') : 'yok'}.`, mergeable };
}

// URL şablonu ve edge set'i (dinamik alanlar düşülerek) birebir aynı node çiftleri: birleştirilebilirler.
function sameNodePairs(state, settings) {
  const pairs = [];
  for (const [i, a] of state.nodes.entries()) {
    for (const b of state.nodes.slice(i + 1)) {
      if (a.urlKey !== b.urlKey) continue;
      const regions = mergeRegions(state, a, b);
      if (sameCounts(stateCounts(a.elements, settings, regions), stateCounts(b.elements, settings, regions))) pairs.push([a.id, b.id]);
    }
  }
  return pairs;
}

// Kapsam zinciri olmadan (4. adımdan önce) kaydedilmiş node'un elementleri, sekme o node'un ekranındayken
// canlı ekrandan yeniden alınır: sayılar aynıysa (URL şablonu ve edge set'i) yalnızca kapsamlar eklenmiş
// olur ve dinamik alan bu node'dan da düşülebilir. Ekran farklıysa yazılmaz.
async function refreshNodeElements(state, nodeId, tabId) {
  const node = state.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error('node bulunamadı');
  const page = await chrome.tabs.sendMessage(tabId, { type: 'GET_FINGERPRINT' }, { frameId: 0 }).catch(() => null);
  if (!page) throw new Error('Sekmedeki sayfa okunamadı. Sayfayı yenileyip (F5) tekrar deneyin.');
  const settings = await getSettings();
  const same = urlKey(page.url) === node.urlKey && sameCounts(stateCounts(node.elements, settings), stateCounts(page.elements, settings));
  if (!same) throw new Error(`Sekme "${node.name}" node'unun ekranında değil (URL şablonu ya da edge set'i farklı). O ekrana gidip tekrar deneyin.`);
  node.elements = page.elements;
  await save(state);
  return { notice: `"${node.name}" node'unun elementleri ekrandan güncellendi; alanları artık listede.` };
}


// -----------------------------------------------------------------------------
// PANELDEN GELEN DÜZENLEME İSTEKLERİ
// -----------------------------------------------------------------------------

function rename(state, id, name) {
  const item = [...state.nodes, ...state.edges].find((x) => x.id === id);
  if (!item || !name.trim()) return;
  item.name = name.trim();
  return save(state);
}

// Node silinirse ona bağlı edge'ler de silinir. Silinenler eski yerleriyle geri al
// yığınına yazılır (bkz. undo). Son node silinse de graph sıfırlanmaz: geri alınabilsin.
async function remove(state, id) {
  const nodeIndex = state.nodes.findIndex((n) => n.id === id);
  const edgeIndex = state.edges.findIndex((e) => e.id === id);
  if (nodeIndex < 0 && edgeIndex < 0) return;
  const name = (state.nodes[nodeIndex] ?? state.edges[edgeIndex]).name;
  if (nodeIndex >= 0) {
    const edges = state.edges.map((edge, index) => ({ edge, index })).filter(({ edge }) => edge.source === id || edge.target === id);
    pushUndo(state, { kind: 'node', node: state.nodes[nodeIndex], index: nodeIndex, edges, startNodeId: state.startNodeId, currentNodeId: state.currentNodeId });
  } else {
    pushUndo(state, { kind: 'edge', edge: state.edges[edgeIndex], index: edgeIndex });
  }

  state.nodes = state.nodes.filter((n) => n.id !== id);
  state.edges = state.edges.filter((e) => e.id !== id && e.source !== id && e.target !== id);
  if (state.pending) state.pending.candidateIds = state.pending.candidateIds.filter((c) => c !== id); // silinen aday seçilemez
  if (state.currentNodeId === id) state.currentNodeId = null; // kullanıcı "Buradan devam et" ile seçer
  if (state.startNodeId === id) state.startNodeId = state.nodes[0]?.id ?? null;
  await save(state);
  return { notice: `"${name}" silindi. Geri almak için "Geri al" ya da Ctrl+Z.` };
}

// EDGE DÜZENLEME: Kullanıcı bir edge'den gereksiz aksiyonları silebilir; en az bir aksiyon
// kalır (aksiyonsuz edge tekrar oynatılamaz). Aksiyon EKLENEMEZ: eklenen aksiyon hiç
// gözlemlenmemiş olurdu; eksik aksiyon için edge yeniden kaydedilir. Hangi silmenin riskli
// olduğunu panel, aksiyonların kayıtta aldığı "state'i değiştirdi mi?" işaretinden gösterir.
// İlk silmede kayıttaki orijinal liste recordedActions'ta saklanır (izlenebilirlik).
function removeAction(state, edgeId, index) {
  const edge = state.edges.find((e) => e.id === edgeId);
  if (!edge || !(index >= 0 && index < edge.actions.length)) return;
  if (edge.actions.length === 1) throw new Error("Edge'de en az bir aksiyon kalmalı.");
  edge.recordedActions ??= [...edge.actions];
  const [action] = edge.actions.splice(index, 1);
  pushUndo(state, { kind: 'action', edgeId, index, action });
  return save(state);
}

// BEKLEYEN AKSİYONU SİLME: node oluşturulmadan önce yanlışlıkla yapılan bir aksiyon
// "Bekleyen aksiyonlar"dan silinebilir. Yalnızca silme: aksiyon eklenmez, sırası değişmez.
// Silme geri alınmaz; aksiyon sayfada yeniden yapılabilir. Karar beklerken silinmez: o
// sırada bekleyen aksiyonların bir kısmı kararın içindedir. Aksiyon sırası ve zamanıyla
// bulunur: panel listeyi çizdikten sonra buffer değiştiyse (yeni aksiyon, yazmanın
// birleşmesi) başka bir aksiyon silinmez. Silinen aksiyon açıksa (sonrası henüz
// görülmediyse) sayfa durulunca gelen ekran aksiyonsuz bir değişim gibi işlenir (observeIdle).
function removeBuffered(state, index, time) {
  checkBuffered(state, index, time);
  state.buffer.splice(index, 1);
  return save(state);
}

function checkBuffered(state, index, time) {
  if (state.pending) throw new Error('Önce bekleyen "aynı node mu?" sorusunu cevaplayın.');
  if (state.buffer[index]?.time !== time) throw new Error('Bekleyen aksiyonlar bu arada değişti. Listeye bakıp tekrar deneyin.');
}

// BEKLEME SÜRESİ: kaydedilen beklemenin süresi elle değiştirilebilir (ör. düşünme süresinden
// doğan uzun bir beklemeyi kısaltmak). Yalnızca süre değişir: bekleme yine gözlenmiş bir
// aksiyondur, tipi, sırası ve "ekranı değiştirdi mi?" işareti kalır. Edge'de ilk değişiklikte
// kayıttaki orijinal liste recordedActions'ta saklanır ve değişiklik geri alınabilir (silme
// gibi); aksiyon nesnesi değiştirilmez, yenisiyle yer değiştirir (orijinal listede kalsın).
// Bekleyen aksiyonda geri alma yoktur (silme gibi); süre yeniden değiştirilebilir.
const MAX_WAIT_MS = 3600 * 1000;

function setWait(state, edgeId, index, ms) {
  const edge = state.edges.find((e) => e.id === edgeId);
  const action = edge?.actions[index];
  if (action?.type !== 'wait') return;
  checkWaitMs(ms);
  if (ms === action.ms) return;
  edge.recordedActions ??= [...edge.actions];
  pushUndo(state, { kind: 'wait', edgeId, index, action });
  edge.actions[index] = { ...action, ms };
  return save(state);
}

function setBufferedWait(state, index, time, ms) {
  checkBuffered(state, index, time);
  const action = state.buffer[index];
  if (action.type !== 'wait') return;
  checkWaitMs(ms);
  state.buffer[index] = { ...action, ms };
  return save(state);
}

function checkWaitMs(ms) {
  if (!(Number.isInteger(ms) && ms >= 0 && ms <= MAX_WAIT_MS)) throw new Error(`Bekleme süresi 0 ile ${MAX_WAIT_MS / 1000} sn arasında olmalı.`);
}

// BOT TIKLAMA: çoklu tıklama "bot gibi" oynatılabilir (bot: true; sidepanel/replay.js > click):
// tıklamalar sayfanın cevabı beklenmeden bir anda gönderilir. Kayıt bunu bilemez, kullanıcı
// işaretler. Bekleme süresi gibi düzenlenir: edge'de recordedActions saklanır, geri alınabilir;
// aksiyon nesnesi değiştirilmez, yenisiyle yer değiştirir. İşaret kalkınca alan da silinir
// (kayıttaki aksiyonda alan yoktur): geri alınınca edge kayıttaki haline dönebilir (dropRecordedIfSame).
function setBot(state, edgeId, index, bot) {
  const edge = state.edges.find((e) => e.id === edgeId);
  const action = edge?.actions[index];
  if (action?.type !== 'multiclick' || Boolean(action.bot) === Boolean(bot)) return;
  edge.recordedActions ??= [...edge.actions];
  pushUndo(state, { kind: 'bot', edgeId, index, action });
  edge.actions[index] = withBot(action, bot);
  return save(state);
}

function setBufferedBot(state, index, time, bot) {
  checkBuffered(state, index, time);
  const action = state.buffer[index];
  if (action.type !== 'multiclick') return;
  state.buffer[index] = withBot(action, bot);
  return save(state);
}

function withBot({ bot: _old, ...action }, bot) {
  return bot ? { ...action, bot: true } : action;
}

// LOCATOR DÜZELTME (panelde oynatma, element bulunamadı; sidepanel/replay.js > askElement): kullanıcının
// seçtiği elementin locator'ları aksiyona yazılır (settings.js > withLocators). Aksiyon kopyadaki edge
// id'si ve sırasıyla bulunur; ana graph kopyadan sonra değiştiyse zamanı (time) tutmaz, yazılmaz. Edge
// "düzenlendi" sayılmaz (aksiyonlar aynı); eski locator'lar aksiyonun recordedLocators'ında kalır.
// Geri alınabilir.
function setLocators(state, edgeId, index, time, { locators, profile, preferred }) {
  const edge = state.edges.find((e) => e.id === edgeId);
  const action = edge?.actions[index];
  if (!action || action.time !== time) throw new Error("aksiyon ana graph'ta bulunamadı (edge değişmiş ya da silinmiş olabilir)");
  if (!Array.isArray(locators) || !locators.length) throw new Error('locator listesi boş');
  if (preferred && !locators.some((l) => l.kind === preferred)) throw new Error(`öncelikli locator (${preferred}) listede yok`);
  pushUndo(state, { kind: 'locators', edgeId, index, action });
  edge.actions[index] = withLocators(action, { locators, profile, preferred });
  return save(state);
}


// -----------------------------------------------------------------------------
// GERİ AL: node, edge ve edge'den aksiyon silmeleri ("Geri al" butonu / Ctrl+Z)
// -----------------------------------------------------------------------------
// Yanlışlıkla silinen bir node ya da edge graph'ı bozabilir. Her silme, silineni ve eski
// yerini bir yığına yazar; geri al son silmeyi tersine çevirir (en yenisi önce). Tüm
// graph'ın kopyası tutulmaz: kopyalar ekran görüntüleriyle depolamayı şişirirdi.
const UNDO_LIMIT = 20;

function pushUndo(state, entry) {
  state.undo = [...(state.undo ?? []), entry].slice(-UNDO_LIMIT);
}

async function undo(state) {
  const entry = state.undo?.pop();
  if (!entry) return { notice: 'Geri alınacak bir silme yok.' };
  const insert = (list, index, item) => list.splice(Math.min(index, list.length), 0, item);
  let notice;

  if (entry.kind === 'node') {
    // Node ve onunla birlikte silinen edge'ler eski sıralarına döner
    insert(state.nodes, entry.index, entry.node);
    for (const { edge, index } of entry.edges) insert(state.edges, index, edge);
    if (entry.startNodeId === entry.node.id || !state.startNodeId) state.startNodeId = entry.startNodeId ?? entry.node.id;
    if (entry.currentNodeId === entry.node.id && !state.currentNodeId) state.currentNodeId = entry.node.id;
    notice = `"${entry.node.name}" node'u` + (entry.edges.length ? ` ve ${entry.edges.length} edge'i` : '') + ' geri getirildi.';
  } else if (entry.kind === 'regions') {
    const node = entry.nodeId === null ? null : state.nodes.find((n) => n.id === entry.nodeId);
    if (entry.nodeId !== null && !node) return save(state).then(() => ({ notice: 'Dinamik alan değişikliği geri alınamadı: node artık yok.' }));
    if (!node) state.regions = entry.regions;
    else if (entry.regions.length) node.regions = entry.regions;
    else delete node.regions;
    notice = `Dinamik alanlar geri alındı (${node ? `"${node.name}"` : 'graph geneli'}: ${entry.regions.join(', ') || 'yok'}).`;
  } else if (entry.kind === 'merge') {
    // Kaldırılan node eski yerine döner, taşınan edge'ler eski uçlarına bağlanır
    insert(state.nodes, entry.index, entry.node);
    const keep = state.nodes.find((n) => n.id === entry.keepId);
    if (keep && entry.keepRegions !== undefined) {
      if (entry.keepRegions) keep.regions = entry.keepRegions;
      else delete keep.regions;
    }
    for (const { id, source, target } of entry.edges) {
      const edge = state.edges.find((e) => e.id === id);
      if (edge) Object.assign(edge, { source, target });
    }
    if (entry.startNodeId === entry.node.id && state.startNodeId === entry.keepId) state.startNodeId = entry.node.id;
    if (entry.currentNodeId === entry.node.id && state.currentNodeId === entry.keepId) state.currentNodeId = entry.node.id;
    notice = `"${entry.node.name}" node'unun birleştirilmesi geri alındı.`;
  } else if (entry.kind === 'edge') {
    const ends = [entry.edge.source, entry.edge.target].every((id) => state.nodes.some((n) => n.id === id));
    if (!ends) return save(state).then(() => ({ notice: `"${entry.edge.name}" geri getirilemedi: uçlarındaki node artık yok.` }));
    insert(state.edges, entry.index, entry.edge);
    notice = `"${entry.edge.name}" edge'i geri getirildi.`;
  } else if (entry.kind === 'wait') {
    // Bekleme süresi değişikliği: eski aksiyon yerine döner.
    const edge = state.edges.find((e) => e.id === entry.edgeId);
    if (edge?.actions[entry.index]?.type !== 'wait') return save(state).then(() => ({ notice: 'Bekleme süresi geri alınamadı: edge ya da bekleme artık yok.' }));
    edge.actions[entry.index] = entry.action;
    dropRecordedIfSame(edge);
    notice = `"${edge.name}" edge'indeki bekleme ${(entry.action.ms / 1000).toFixed(1).replace('.', ',')} sn'ye döndü.`;
  } else if (entry.kind === 'locators') {
    // Oynatmada seçilen elementle güncellenen locator'lar: eski aksiyon yerine döner.
    const edge = state.edges.find((e) => e.id === entry.edgeId);
    if (edge?.actions[entry.index]?.time !== entry.action.time) return save(state).then(() => ({ notice: 'Locator değişikliği geri alınamadı: edge ya da aksiyon artık yok.' }));
    edge.actions[entry.index] = entry.action;
    notice = `"${entry.action.label}" yine kayıttaki locator'larıyla aranacak.`;
  } else if (entry.kind === 'bot') {
    // Bot işaretinin değişmesi: eski aksiyon yerine döner.
    const edge = state.edges.find((e) => e.id === entry.edgeId);
    if (edge?.actions[entry.index]?.type !== 'multiclick') return save(state).then(() => ({ notice: 'Bot işareti geri alınamadı: edge ya da çoklu tıklama artık yok.' }));
    edge.actions[entry.index] = entry.action;
    dropRecordedIfSame(edge);
    notice = `"${entry.action.label}" yine ${entry.action.bot ? 'bot gibi (bir anda)' : 'normal'} tıklanacak.`;
  } else {
    // Edge'den silinen aksiyon. Tüm düzenlemeler geri alınınca edge kayıttaki haline döner.
    const edge = state.edges.find((e) => e.id === entry.edgeId);
    if (!edge) return save(state).then(() => ({ notice: 'Aksiyon geri getirilemedi: edge artık yok.' }));
    insert(edge.actions, entry.index, entry.action);
    dropRecordedIfSame(edge);
    notice = `"${entry.action.label}" aksiyonu "${edge.name}" edge'ine geri getirildi.`;
  }
  await save(state);
  return { notice };
}

// Edge kayıttaki haline döndüyse (silmeler ve süre değişiklikleri geri alındı) orijinal liste düşer.
function dropRecordedIfSame(edge) {
  if (edge.recordedActions && JSON.stringify(edge.recordedActions) === JSON.stringify(edge.actions)) delete edge.recordedActions;
}

// NODE BİRLEŞTİRME: removeId node'u keepId'ye katılır. Ona bağlı tüm edge'ler keepId'ye
// bağlanır (aradaki edge'ler kendine dönen edge olur), removeId silinir; kalan node kendi
// adını, ekran görüntüsünü ve parmak izini korur. YALNIZCA URL şablonu ve edge set'i
// (şu anki ayarlarla) birebir aynı node'lar birleştirilebilir: edge set'i farklı iki node'u
// birleştirmek, kaldırılan node'dan gelen edge'lerin hedefi kalan node'un ekranında
// olmayabileceği için çakışma yaratır. Birleştirme sonrası aynı uçlara ve aksiyonlara sahip
// (tekrar eden) edge'lere dokunulmaz; yönetimi kullanıcıya aittir, sadece sayısı bildirilir.
async function mergeNodes(state, keepId, removeId) {
  if (state.pending) throw new Error('Önce bekleyen "aynı node mu?" sorusunu cevaplayın.');
  const keep = state.nodes.find((n) => n.id === keepId);
  const index = state.nodes.findIndex((n) => n.id === removeId);
  const removed = state.nodes[index];
  if (!keep || !removed || keepId === removeId) return;
  const settings = await getSettings();
  const regions = mergeRegions(state, keep, removed);
  if (keep.urlKey !== removed.urlKey || !sameCounts(stateCounts(keep.elements, settings, regions), stateCounts(removed.elements, settings, regions))) {
    throw new Error("URL şablonu ya da edge set'i farklı node'lar birleştirilemez.");
  }

  const moved = state.edges.filter((e) => e.source === removeId || e.target === removeId);
  pushUndo(state, {
    kind: 'merge', keepId, node: removed, index,
    edges: moved.map((e) => ({ id: e.id, source: e.source, target: e.target })),
    startNodeId: state.startNodeId, currentNodeId: state.currentNodeId, keepRegions: keep.regions ?? null,
  });
  // Kaldırılan node'un dinamik alanları kalan node'a geçer (birleştirmede ikisinin alanları düşülmüştü)
  const nodeRegions = [...new Set([...(keep.regions ?? []), ...(removed.regions ?? [])])];
  if (nodeRegions.length) keep.regions = nodeRegions;
  for (const e of moved) {
    if (e.source === removeId) e.source = keepId;
    if (e.target === removeId) e.target = keepId;
  }
  state.nodes.splice(index, 1);
  if (state.startNodeId === removeId) state.startNodeId = keepId;
  if (state.currentNodeId === removeId) state.currentNodeId = keepId;
  await save(state);

  const duplicates = countDuplicateEdges(state.edges);
  return {
    notice: `"${removed.name}", "${keep.name}" ile birleştirildi; ${moved.length} edge "${keep.name}"e bağlandı.`
      + (duplicates ? ` Aynı uçlara ve aksiyonlara sahip ${duplicates} tekrar eden edge var; istersen silebilirsin.` : '')
      + ' Geri almak için "Geri al" ya da Ctrl+Z.',
  };
}

// Aynı kaynak, hedef ve aksiyon dizisine sahip edge'lerden fazla olanların sayısı.
function countDuplicateEdges(edges) {
  const signature = (e) => JSON.stringify([e.source, e.target, e.actions.map((a) => [a.type, a.target ?? a.selector, a.value, a.x, a.y, a.zoom, a.viewport, a.ms, a.key, a.count, a.text, a.operation, a.type === 'tab' && a.url, a.by, a.active])]);
  const seen = new Set();
  let duplicates = 0;
  for (const e of edges) {
    const key = signature(e);
    if (seen.has(key)) duplicates++;
    else seen.add(key);
  }
  return duplicates;
}

// "Buradan devam et": kullanıcı tarayıcıda zaten bilinen bir state'e döndüğünde,
// bir sonraki edge'in hangi node'dan çıkacağını elle seçer. Buffer temizlenir.
// Kayıt sekmesi kapatılmışsa kayıt, butona basılan sekmede sürer: aksi halde hiçbir
// aksiyon kaydedilemez ve bekleyen aksiyon olmadan node da oluşturulamaz.
async function setCurrent(state, id, tabId) {
  const node = state.nodes.find((n) => n.id === id);
  if (!node) return;
  state.currentNodeId = id;
  state.nextRegions = []; // başka bir ekrandan sürülüyor: oluşturulacak node'a işaretlenenler geçersiz
  state.buffer = [];
  state.screen = node.elements; // kullanıcı bu node'un ekranında: sıradaki aksiyonun öncesi
  state.idleSince = Date.now();
  // Kayıt sekmesi kapanmışsa kayıt butona basılan sekmede sürer.
  if (state.tabId === null) {
    state.tabId = tabId ?? null;
    state.tabs = state.tabId === null ? [] : [{ id: state.tabId, url: '' }];
  }
  notifyMonitor(state, await getSettings());
  return save(state);
}

// Nesneyi yerinde sıfırlıyoruz ki elinde eski referansı tutan başka bir işlem kalmasın.
function reset(state) {
  Object.assign(state, emptyState(state.id));
  return save(state);
}


// -----------------------------------------------------------------------------
// İSİMLENDİRME YARDIMCILARI
// -----------------------------------------------------------------------------
// GraphWalker geleneği: node (vertex) isimleri "v_", edge isimleri "e_" ile başlar.
// İsimler ileride Java/JS metot adına dönüşeceği için sadece harf ve rakam içerir
// (settings.js > toPascalCase).

// "https://site.com/shop/inventory.html" -> "inventory"
function lastPathSegment(url) {
  const segments = new URL(url).pathname.split('/').filter((s) => s && !/^\d+$/.test(s));
  return (segments.at(-1) ?? '').replace(/\.\w+$/, '');
}

// Aynı isim varsa sonuna _2, _3... ekler.
function uniqueNodeName(state, name) {
  const taken = new Set(state.nodes.map((n) => n.name));
  if (!taken.has(name)) return name;
  let i = 2;
  while (taken.has(`${name}_${i}`)) i++;
  return `${name}_${i}`;
}
