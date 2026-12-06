// =============================================================================
// replay.js — PANELDE OYNATMA
// -----------------------------------------------------------------------------
// Seçili koşu, kullanıcının kendi tarayıcısında, kullanıcının o an açık sekmesinde oynatılır;
// kullanıcı her adımı görür. Runner'ın (runner/run.js) aynı işi Playwright'la ve temiz bir
// tarayıcıda yapar; burada:
//   - Başlangıç sayfası kullanıcının sorumluluğudur: oynatma sayfaya kendisi gitmez. Panel
//     önce ekranı koşunun ilk node'uyla karşılaştırır, farklıysa uyarır; uyarı kartındaki
//     buton sekmeyi başlangıç node'unun adresine getirir (goToAddress). Ekranın tutması yine
//     kullanıcıya kalır (giriş gerektiren sayfa gibi). Görünen alanı oynatma kendisi kurar
//     (fitStart): başlangıç node'unun kaydedildiği boyut, panel ve pencereden bağımsız.
//   - Fare ve klavye DevTools protokolüyle (chrome.debugger) gönderilir: gerçek kullanıcı
//     olayı gibidir (isTrusted), CSS :hover ve sayfanın tuş dinleyicileri çalışır. Chrome
//     oynatma boyunca üstte "hata ayıklama başlatıldı" çubuğu gösterir; çubukta "İptal"e
//     basılırsa oynatma durur.
//   - Elementi bulmak, sayfanın durulmasını beklemek ve parmak izi content.js'tedir (PANELDE
//     OYNATMA); tanımlar kayıttakiyle aynıdır (fingerprint.js).
//   - Doğrulama kayıttaki kuralın aynısıdır: URL şablonu ve edge set'i, şu anki Ayarlar'la
//     birebir aynı olmalı (settings.js > stateCounts, diffCounts).
// Oynatma sürerken background kaydı durdurur (background.js > PANELDE OYNATMA).
// =============================================================================

// Element ve doğrulama için en fazla bekleme (runner'ın --timeout varsayılanı).
const REPLAY_TIMEOUT_MS = 10000;
// Yavaş oynatma: element aksiyondan önce bu süre çerçevelenir, aksiyonlar arasında beklenir.
const REPLAY_FLASH_MS = 500;
const REPLAY_PAUSE_MS = 400;
const REPLAY_STOPPED = 'Oynatma durduruldu.';

// Oynatmayı başlatır. edges: koşunun edge'leri (state'teki biçim: { id, name, source, target,
// actions }), nodes: id -> node, secrets: maskeli alanların değerleri (anahtar: hedefin türü ya da
// selector; bkz. maskedKeys), onUpdate(replay): her adımda ve aksiyonda çağrılır.
// scenario: oynatılan senaryo { id, graph } (graph: senaryonun kendi graph'ı; edges ve nodes
// ondan alınır). Oynatma buradan yalnızca graph geneli dinamik alanları okur (graph.regions; ekran
// karşılaştırması). replay.scenario'da durur, oynatmaya bağlanan kod (ör. senaryoya özel monitörler)
// hangi senaryonun hangi graph'ının oynatıldığını buradan okur.
// ask(question): kullanıcıya sorar, cevapla çözülen bir Promise döner. Verilmezse sorulmaz, adım düşer.
//   - element bulunamadı (bkz. SORU): { choice: 'candidate', id } | { choice: 'element', fields } |
//     { choice: 'point', x, y } | { choice: 'skip' } | { choice: 'stop' }
//   - question.kind === 'region': doğrulama düştü, fark bir bölgenin içinde (bkz. ALAN ÖNERİSİ):
//     { choice: 'region', where: 'node' | 'graph' } | { choice: 'no' } | { choice: 'stop' }
// Döner: { stop(), done } ve done şuna çözülür:
//   { status: passed | failed | stopped, endNodeId, tabId, steps: [{ edgeId, name, target,
//     status: pending | running | passed | failed | stopped | skipped, error?, mismatch?,
//     warnings, duration }], fixes: [{ edgeId, index, label }] (soruyla düzeltilen aksiyonlar),
//     regions: [{ nodeId, scopes }] (öneriyle eklenen dinamik alanlar; nodeId null: graph geneli) }
function startReplay({ tabId, edges, nodes, settings, secrets, slow, scenario = null, ask = null, onUpdate }) {
  const replay = {
    tabId, tabs: [tabId], settings, secrets, slow, scenario, ask, edges, nodes, question: null, fixes: [], regions: [],
    steps: edges.map((edge) => ({ edgeId: edge.id, name: edge.name, target: edge.target, status: 'pending', warnings: [] })),
    step: -1, action: -1, actionLabel: '',
    attached: new Set(), emulated: new Set(), opened: [], stopped: false, stopReason: null,
    viewport: null, // oynatmanın kurduğu görünen alan; yeni açılan sekmeye de kurulur (bkz. fitViewport)
    update: () => onUpdate?.(replay),
  };
  replay.stop = (reason = REPLAY_STOPPED) => {
    replay.stopped = true;
    replay.stopReason ??= reason;
  };
  replay.done = playRun(replay, edges, nodes);
  return replay;
}

async function playRun(replay, edges, nodes) {
  // Sayfanın açtığı sekmeler ('tab' open, by: page); kullanıcı oynatma sırasında açsa da girer.
  const onOpened = ({ sourceTabId, tabId }) => { if (replay.tabs.includes(sourceTabId)) replay.opened.push(tabId); };
  // Hata ayıklama çubuğunda "İptal" ya da sekme kapandı.
  const onDetach = ({ tabId }, reason) => {
    if (!replay.attached.delete(tabId)) return;
    if (reason === 'canceled_by_user') replay.stop('Oynatma durduruldu: hata ayıklama çubuğunda "İptal"e basıldı.');
  };
  chrome.webNavigation.onCreatedNavigationTarget.addListener(onOpened);
  chrome.debugger.onDetach.addListener(onDetach);
  try {
    await attach(replay, replay.tabId);
    await fitStart(replay, nodes.get(edges[0]?.source));
    for (const [i, edge] of edges.entries()) {
      const step = replay.steps[i];
      const started = Date.now();
      Object.assign(replay, { step: i, action: -1, actionLabel: '' });
      step.status = 'running';
      replay.update();
      try {
        for (const [j, action] of edge.actions.entries()) {
          Object.assign(replay, { action: j, actionLabel: action.label });
          replay.update();
          try {
            await playAction(replay, action, step);
            await afterAction(replay);
          } catch (error) {
            if (replay.stopped) throw error;
            if (error.skip) { // kullanıcı soruda "Aksiyonu atla" dedi
              warnStep(step, error.message);
              continue;
            }
            throw new Error(`Aksiyon ${j + 1}/${edge.actions.length} ("${action.label}") oynatılamadı: ${error.message}`);
          }
        }
        Object.assign(replay, { action: -1, actionLabel: '' });
        replay.update();
        const verdict = await verify(replay, nodes.get(edge.target));
        if (!verdict.ok) step.mismatch = { ...verdict, fallbacks: step.fallbacks ?? [] };
      } catch (error) {
        step.error = replay.stopped ? replay.stopReason : error.message;
      }
      step.duration = Date.now() - started;
      step.status = replay.stopped ? 'stopped' : step.error || step.mismatch ? 'failed' : 'passed';
      // Kalınan ekran: beklenen node'un ekran görüntüsüyle karşılaştırmak için (görünen alan
      // ayarı kaldırılmadan önce).
      if (step.status === 'failed') step.screenshot = await capture(replay);
      replay.update();
      if (step.status !== 'passed') break;
    }
  } catch (error) {
    // Oynatma başlayamadı (sekmeye bağlanılamadı)
    const step = replay.steps[0];
    if (step) Object.assign(step, { status: 'failed', error: error.message, duration: 0 });
  } finally {
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(onOpened);
    chrome.debugger.onDetach.removeListener(onDetach);
    await release(replay);
  }
  for (const step of replay.steps) if (step.status === 'pending') step.status = 'skipped';
  const broken = replay.steps.find((s) => s.status !== 'passed' && s.status !== 'skipped');
  Object.assign(replay, { step: -1, action: -1, actionLabel: '' });
  replay.update();
  return {
    status: broken ? broken.status : 'passed',
    endNodeId: broken ? null : edges.at(-1)?.target ?? null,
    tabId: replay.tabId,
    steps: replay.steps,
    fixes: replay.fixes,
    regions: replay.regions,
  };
}

// Edge set ve URL şablonu karşılaştırması (oynatmanın başında ve her edge'in sonunda).
// diff: sayısı farklı her tür; expected node'daki, actual ekrandaki sayı.
// graphRegions: oynatılan graph'ın graph geneli dinamik alanları; node'unkiler node'dan (settings.js >
// regionsOf). İki taraftan da aynı alanlar düşülür.
function compareScreen(node, screen, settings, graphRegions = []) {
  const regions = regionsOf({ regions: graphRegions }, node);
  const expected = stateCounts(node.elements, settings, regions);
  const actual = stateCounts(screen.elements, settings, regions);
  const diff = expected && actual ? diffCounts(expected, actual).map(({ key, a, b }) => ({ key, expected: a, actual: b })) : [];
  const url = urlKey(screen.url);
  return { ok: Boolean(expected && actual) && url === node.urlKey && diff.length === 0, url, expectedUrl: node.urlKey, diff, screen };
}

// BAŞLANGIÇ BOYUTU: oynatma, başlangıç node'unun kaydedildiği görünen alanda başlar. State ekrana
// sığan elementlerden oluştuğu için boyut piksel piksel tutmalı. Pencereyi büyütmek yan panel,
// kenarlıklar ve ekran ölçeği yüzünden birkaç piksel kaçırabilir (eklenti panelin genişliğini
// değiştiremez); bu yüzden 'resize' aksiyonu gibi taklit kullanılır (DevTools'un cihaz modu):
// panelden ve pencereden bağımsızdır, oynatma bitince kaldırılır (release).
//   1. Piksel oranı = ekran ölçeği × yakınlaştırma: oran farklıysa sekmenin yakınlaştırması
//      ayarlanır (Chrome bunu site başına saklar, oynatmadan sonra da kalır).
//   2. Taklidin boyutu ekran pikseli, görünen alan CSS pikselidir; yakınlaştırmada ikisi ayrılır.
//      Boyut kurulur, ölçülür, kalan fark yakınlaştırmayla çarpılıp düzeltilir.
// Sonra ekran başlangıç node'uyla karşılaştırılır: tutmazsa ilk adıma uyarı yazılır, oynatma
// sürer (uyarı kartındaki "Yine de oynat" gibi; ilk edge'in doğrulaması asıl sonucu verir).
async function fitStart(replay, start) {
  if (!start?.viewport) return;
  const target = start.viewport;
  const now = await fitViewport(replay, target);
  const step = replay.steps[0];
  if (now.width !== target.width || now.height !== target.height) {
    step.warnings.push(`Görünen alan tam tutturulamadı: "${start.name}" ${target.width}×${target.height} boyutunda kaydedildi, ulaşılan ${now.width}×${now.height}.`);
  }
  const check = compareScreen(start, await inPage(replay, { op: 'settled' }), replay.settings, replay.scenario?.graph?.regions);
  if (!check.ok) step.warnings.push(`Oynatma başında ekran "${start.name}" node'una uymuyor: koşu doğru sonuç vermeyebilir.`);
}

// Aktif sekmenin görünen alanını target'a (node'daki biçim: { width, height, devicePixelRatio })
// getirir (yukarıdaki 1. ve 2. adım) ve oynatmanın görünen alanı olarak saklar: oynatma sırasında
// açılan sekmeye de aynısı kurulur (openTab; runner her sayfaya run.viewport'u kurar). Ulaşılan
// görünen alanı döner.
async function fitViewport(replay, target) {
  replay.viewport = target;
  let now = await measureViewport(replay);
  if (Math.abs(now.devicePixelRatio - target.devicePixelRatio) > 0.001) {
    const screenScale = now.devicePixelRatio / await chrome.tabs.getZoom(replay.tabId);
    await chrome.tabs.setZoom(replay.tabId, target.devicePixelRatio / screenScale);
    now = await measureViewport(replay);
  }
  const zoom = await chrome.tabs.getZoom(replay.tabId);
  let size = { width: Math.round(target.width * zoom), height: Math.round(target.height * zoom) };
  for (let attempt = 0; attempt < 3; attempt++) {
    await cdp(replay, 'Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 0, mobile: false });
    replay.emulated.add(replay.tabId);
    now = await measureViewport(replay);
    if (now.width === target.width && now.height === target.height) break;
    size = { width: size.width + Math.round((target.width - now.width) * zoom), height: size.height + Math.round((target.height - now.height) * zoom) };
  }
  return now;
}

// Sayfanın görünen alanı (content.js > GET_FINGERPRINT). Yeni açılmış sekmede content.js henüz
// yüklenmemiş olabilir: timeout boyunca tekrar sorulur.
async function measureViewport(replay) {
  const deadline = Date.now() + REPLAY_TIMEOUT_MS;
  for (;;) {
    await pause(replay, 200);
    const page = await chrome.tabs.sendMessage(replay.tabId, { type: 'GET_FINGERPRINT' }, { frameId: 0 }).catch(() => null);
    if (page?.viewport) return page.viewport;
    if (Date.now() > deadline) throw new Error('sayfanın görünen alanı ölçülemedi (sayfaya ulaşılamadı).');
  }
}

// BAŞLANGIÇ NODE'UNUN ADRESİNE GİTMEK (uyarı kartındaki "Başlangıç node'una dön"). Sekme adrese
// gider, yeni sayfa durulunca ekranı döner. Site başka bir adrese yönlendirebilir (giriş
// gerektiren sayfa); varılan adres ekranda (url) döner, karşılaştırmayı panel yapar. Gezinme
// kayıt sekmesindeyse adres çubuğuna yazmak gibi kaydedilir (background.js > navigateAction).
async function goToAddress(tabId, url) {
  await chrome.runtime.sendMessage({ type: 'RECORD_NAVIGATE', tabId, url });
  const committed = new Promise((resolve) => {
    const timer = setTimeout(done, REPLAY_TIMEOUT_MS);
    function done() {
      clearTimeout(timer);
      chrome.webNavigation.onCommitted.removeListener(onCommitted);
      resolve();
    }
    function onCommitted(details) {
      if (details.tabId === tabId && details.frameId === 0) done();
    }
    chrome.webNavigation.onCommitted.addListener(onCommitted);
  });
  await chrome.tabs.update(tabId, { url });
  await committed; // eski sayfanın content.js'i artık cevap vermez
  const deadline = Date.now() + REPLAY_TIMEOUT_MS;
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    const screen = tab.status === 'complete'
      ? await chrome.tabs.sendMessage(tabId, { type: 'REPLAY', op: 'settled' }, { frameId: 0 }).catch(() => null)
      : null;
    if (screen && !screen.error) return screen;
    if (Date.now() > deadline) throw new Error('sayfa yüklenmedi ya da sayfaya ulaşılamadı.');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// Koşudaki maskeli (******) alanların anahtarları: oynatmadan önce kullanıcıya sorulur.
function maskedKeys(edges) {
  const keys = edges.flatMap((e) => e.actions).filter((a) => a.type === 'input' && a.value === '******').map((a) => a.target?.key ?? a.selector);
  return [...new Set(keys)];
}


// -----------------------------------------------------------------------------
// AKSİYONLAR (runner/lib/actions.js ile aynı tablo)
// -----------------------------------------------------------------------------

async function playAction(replay, action, step) {
  switch (action.type) {
    case 'click': return click(replay, action, step);
    case 'multiclick': return click(replay, action, step, 'left', action.count);
    case 'contextmenu': return click(replay, action, step, 'right');
    case 'hover': return moveMouse(replay, await locate(replay, action, step));
    case 'focus': return focus(replay, action, step);
    case 'input': return fill(replay, action, step);
    case 'enter':
      await focus(replay, action, step);
      return press(replay, 'Enter');
    case 'key': return pressKey(replay, action, step);
    case 'scroll': {
      const result = await inPage(replay, { op: 'scroll', selector: action.selector, x: action.x, y: action.y });
      if (result.missing) throw new Error(`kaydırılan kutu bulunamadı (${action.selector}).`);
      return;
    }
    case 'navigate': return navigate(replay, () => chrome.tabs.update(replay.tabId, { url: action.url }));
    case 'history': return history(replay, action);
    case 'reload': return navigate(replay, () => chrome.tabs.reload(replay.tabId));
    case 'resize': return resize(replay, action.viewport);
    case 'zoom':
      if (action.viewport) replay.viewport = action.viewport; // sonra açılan sekme bu boyutta açılsın
      return chrome.tabs.setZoom(replay.tabId, action.zoom);
    // Ekranı değiştiren bekleme biraz geç sonuçlansa da doğrulamadaki tekrar deneme onu yakalar.
    case 'wait': return pause(replay, action.ms);
    case 'tab': return tab(replay, action, step);
    case 'select': return selectText(replay, action, step);
    case 'drag': return drag(replay, action, step);
    case 'clipboard': return clipboard(replay, action, step);
    default: return skipAction(action, step);
  }
}

// PANO (kopyala / kes / yapıştır; sayfadaki yardımcılar: fingerprint.js > PANO; runner/lib/actions.js >
// clipboard aynısını yapar):
//   - Kopyala / kes: gerçek kısayol (Ctrl+C / Ctrl+X, macOS'ta Cmd), tarayıcının düzenleme komutuyla. Seçim
//     önceki 'select' aksiyonuyla kurulmuştur. Kopyalama kullanıcının panosuna yazar (kayıtta da öyleydi).
//   - Yapıştır: kullanıcının panosu okunmaz da yazılmaz da. Kayıttaki metinle 'paste' olayı odaktaki elemente
//     gönderilir (sayfanın dinleyicisi metni görür); sayfa engellemediyse metin alana yazılır (Input.insertText,
//     tarayıcının yapıştırması gibi). Şifre alanına yapıştırılan metin kayıtta maskelidir: oynatmadan önce
//     girilen değer kullanılır, yoksa olay boş metinle gider ve uyarı yazılır (alanın değerini ardından gelen
//     'input' aksiyonu kurar).
// Sayfanın işlemi engelleyip engellemediği (blocked) kayıttakiyle karşılaştırılır: farklıysa (ör. site
// kopyalamayı artık engellemiyor) ya da kopyalama hiç olmadıysa adıma uyarı yazılır; adım durmaz.
const CLIPBOARD_WAIT_MS = 500; // kısayoldan sonra kopyalama / kesme olayının gelmesi için en fazla

async function clipboard(replay, action, step) {
  const verb = { copy: 'kopyalama', cut: 'kesme', paste: 'yapıştırma' }[action.operation] ?? action.operation;
  const verbObject = { copy: 'kopyalamayı', cut: 'kesmeyi', paste: 'yapıştırmayı' }[action.operation] ?? action.operation; // "…yı engelledi"
  let blocked;
  if (action.operation === 'paste') {
    let text = action.text ?? '';
    if (text === '******') {
      text = replay.secrets[action.target?.key] ?? replay.secrets[action.selector] ?? '';
      if (!text) warnStep(step, `"${action.label}": yapıştırılan metin maskeli (******) ve değeri girilmedi; boş metinle yapıştırıldı.`);
    }
    if (action.target || action.selector) await focus(replay, action, step);
    ({ blocked } = await inPage(replay, { op: 'paste', text }));
    if (!blocked && text) await cdp(replay, 'Input.insertText', { text });
  } else {
    await inPage(replay, { op: 'clipboardWatch' });
    const mod = /Mac/i.test(navigator.userAgentData?.platform ?? navigator.platform) ? 'Meta' : 'Control';
    await press(replay, `${mod}+${action.operation === 'cut' ? 'x' : 'c'}`, [action.operation]);
    const deadline = Date.now() + CLIPBOARD_WAIT_MS;
    let seen = null;
    while (!(seen = (await inPage(replay, { op: 'clipboardSeen' })).seen) && Date.now() < deadline) await pause(replay, 50);
    if (!seen) return warnStep(step, `"${action.label}": sayfada ${verb} olmadı (seçili bir şey yok mu?).`);
    ({ blocked } = seen);
  }
  if (Boolean(blocked) !== Boolean(action.blocked)) {
    warnStep(step, `"${action.label}": kayıtta sayfa ${verbObject} ${action.blocked ? 'engellemişti' : 'engellememişti'}, oynatmada ${blocked ? 'engelledi' : 'engellemedi'}.`);
  }
}

// Oynatılamayan aksiyon oynatmayı durdurmaz: atlanır, adıma uyarı yazılır (bugün böyle bir kayıt türü yok;
// eski bir eklentiyle kaydedilmiş ya da yeni eklenip oynatması yazılmamış bir tür olabilir).
// Çoğu zaman yan bir harekettir (yanlışlıkla seçilen metin, kopyalanan yazı); aksiyon gerçekten
// gerekliyse adım doğrulamada kalır ve uyarı nedenini söyler. runner/lib/actions.js aynısını yapar.
function skipAction(action, step) {
  const name = ACTION_TYPES.find((t) => t.type === action.type)?.text ?? action.type; // settings.js
  warnStep(step, `"${action.label}": "${name}" aksiyonu henüz oynatılamıyor; atlandı.`);
}

function warnStep(step, text) {
  if (!step.warnings.includes(text)) step.warnings.push(text);
}

// Metin seçme: kayıttaki seçim sayfada kurulur (fingerprint.js > selectRecordedText). Element sayfa
// durulduktan sonra da gelebilir: timeout boyunca tekrar denenir. Element ya da metin bulunamazsa
// adım durmaz, uyarı yazılır: seçim çoğu zaman yan bir harekettir (yanlışlıkla sürüklenen fare).
// Tıklamadaki gibi "üstü kapalı mı?" diye bakılmaz: seçimi içeren element bir kapsayıcı olabilir.
async function selectText(replay, action, step) {
  const deadline = Date.now() + REPLAY_TIMEOUT_MS;
  for (;;) {
    const result = await inPage(replay, { op: 'select', ...ref(action), text: action.text, start: action.start, end: action.end });
    if (!result.missing) {
      if (result.fallback) warnStep(step, result.fallback);
      if (!result.selected) warnStep(step, `"${action.label}": seçilen metin sayfada bulunamadı; seçim kurulmadı.`);
      return;
    }
    if (Date.now() > deadline) return warnStep(step, `"${action.label}": seçimin yapıldığı element bulunamadı; seçim kurulmadı.`);
    await pause(replay, 200);
  }
}

// Elementin tıklanacak noktası ve türü. Element sayfa durulduktan sonra da gelebilir ya da bir
// süre başka bir katmanın altında kalabilir: timeout boyunca tekrar denenir. Element aksiyonun
// locator'larıyla, öncelik sırasıyla bulunur (fingerprint.js > resolveLocators); ilk locator tutmayıp
// başkası bulduysa adıma uyarı yazılır (fallback). flash: yavaş oynatmada vurgulansın mı. hidden: gizli checkbox /
// radio da kabul edilir (yalnızca doldurma; bkz. checkHidden); o zaman cevapta nokta yoktur.
async function locate(replay, action, step, flash = true, hidden = false) {
  let deadline = Date.now() + REPLAY_TIMEOUT_MS;
  for (;;) {
    const found = await inPage(replay, { op: 'locate', ...ref(action), highlight: flash && replay.slow ? REPLAY_FLASH_MS : 0, hidden });
    if (found.hidden) return found;
    if (!found.missing && !found.covered) {
      if (found.fallback) {
        warnStep(step, found.fallback);
        // Doğrulama düşerse "yanlış elemente tıklamış olabiliriz" notu için (bkz. ALAN ÖNERİSİ)
        step.fallbacks = [...new Set([...(step.fallbacks ?? []), action.label])];
      }
      const dynamic = dynamicTargetNote(action); // settings.js: dinamik alandaki elemente
      if (dynamic) warnStep(step, dynamic);
      return found;
    }
    if (Date.now() > deadline) {
      const target = action.target ? `${action.target.key} #${action.target.index}` : 'hedef yok';
      if (found.covered) throw new Error(`element başka bir katmanın altında (${target}).`);
      if (!replay.ask) throw new Error(`element bulunamadı (denenenler: ${found.tried ?? 'yok'}).`);
      await askElement(replay, action, step, found.tried); // seçilen adayla locator'lar güncellendi
      deadline = Date.now() + REPLAY_TIMEOUT_MS;
      continue;
    }
    await pause(replay, 200);
  }
}

// SORU (plan > C): hiçbir locator elementi tekil bulamadı. Oynatma durur, panel sorar; cevaptan sonra
// koşu kaldığı yerden sürer:
//   - aday: sayfadaki adaylar (fingerprint.js > locatorCandidates; content.js > ADAYLAR). Seçilenin
//     locator'ları yeniden çıkarılır (o tek aksiyonu yeniden kaydetmek gibi), aksiyon hem burada (oynatılan
//     kopya) hem ana graph'ta güncellenir (background.js > setLocators); element yeniden aranır.
//   - ağaçtan seç: "Ekrandaki elementler" kartında bir satır (sidepanel/dom-tree.js > pickTreeElement);
//     adaydaki gibi, locator'lar o elementten.
//   - ekranda göster (önerilmez): kullanıcının sayfada tıkladığı nokta 'point' locator'ı olarak öne geçer
//     (pointFields); bundan sonraki her oynatmada adıma "koordinatla tıklandı" uyarısı yazılır.
//   - atla: aksiyon oynatılmaz, adıma uyarı yazılır, sıradaki aksiyona geçilir (playRun).
//   - durdur: oynatma durur.
// Cevap beklenirken oynatma durdurulursa (Durdur, hata ayıklama çubuğunda "İptal") soru kapanır.
async function askElement(replay, action, step, tried) {
  const { candidates } = await inPage(replay, { op: 'candidates', ...ref(action), profile: action.profile });
  replay.question = { label: action.label, tried, candidates, note: await scopeNote(replay, action) };
  replay.update();
  let answer;
  try {
    answer = await Promise.race([replay.ask(replay.question), untilStopped(replay)]);
  } finally {
    replay.question = null;
    // Adayın çerçevesi ve nokta gösterme katmanı sayfada kalmasın. Doğrudan gönderilir (inPage değil):
    // oynatma durdurulduysa inPage hiç göndermezdi.
    const tidy = (request) => chrome.tabs.sendMessage(replay.tabId, { type: 'REPLAY', ...request }, { frameId: 0 }).catch(() => { });
    await tidy({ op: 'mark', id: null });
    await tidy({ op: 'pickPoint', cancel: true });
    replay.update();
  }
  checkStopped(replay);
  if (answer?.choice === 'skip') {
    throw Object.assign(new Error(`"${action.label}": element bulunamadı (denenenler: ${tried ?? 'yok'}); aksiyon atlandı.`), { skip: true });
  }
  let fields;
  if (answer?.choice === 'candidate') {
    fields = await inPage(replay, { op: 'adopt', id: answer.id });
    if (fields.missing) throw new Error('seçilen element artık sayfada yok.');
  } else if (answer?.choice === 'element') {
    fields = answer.fields; // ağaçtan seçilen (sidepanel/dom-tree.js > pickTreeElement)
  } else if (answer?.choice === 'point') {
    fields = pointFields(action, answer);
  } else {
    replay.stop(`Oynatma durduruldu: "${action.label}" elementi bulunamadı.`);
    checkStopped(replay);
  }
  const edge = replay.edges[replay.step];
  const index = replay.action;
  const fixed = withLocators(action, fields); // settings.js
  const saved = await chrome.runtime.sendMessage({
    type: 'SET_LOCATORS', edgeId: edge.id, index, time: action.time,
    locators: fixed.locators, profile: fixed.profile, preferred: fixed.preferred,
  }).catch((error) => ({ error: error.message }));
  for (const key of Object.keys(action)) delete action[key];
  Object.assign(action, fixed); // oynatılan kopyadaki aksiyon da (koşu yeni locator'larla sürer)
  replay.fixes.push({ edgeId: edge.id, index, label: action.label });
  const what = answer.choice === 'point' ? 'gösterdiğiniz nokta' : 'seçtiğiniz element';
  warnStep(step, saved?.error
    ? `"${action.label}": ${what} kullanıldı, ama ana graph'a yazılamadı (${saved.error}).`
    : answer.choice === 'point'
      ? `"${action.label}": element bulunamadı; gösterdiğiniz nokta kaydedildi, aksiyon bundan sonra önce bu noktayla (koordinatla) oynatılır.`
      : `"${action.label}": element bulunamadı; seçtiğiniz element kullanıldı ve aksiyonun locator'ları güncellendi.`);
}

// Sorudaki not (plan > E.4): elementin kayıttaki kapsamlarından (profile.scopes) birinde, edge'in çıktığı
// node'un kaydına göre sayılar değiştiyse o bölge dinamik olabilir (element bu yüzden bulunamamış olabilir).
// Yoksa null.
async function scopeNote(replay, action) {
  const source = replay.nodes.get(replay.edges[replay.step]?.source);
  const scopes = action.profile?.scopes ?? [];
  if (!source?.elements || !scopes.length) return null;
  const regions = regionsOf({ regions: replay.scenario?.graph?.regions }, source);
  const screen = await inPage(replay, { op: 'settled' });
  // İçten dışa: değişen en içteki bölge
  for (const scope of [...scopes].reverse().filter((s) => !regions.includes(s))) {
    const changes = insideChanges(source.elements, screen.elements, replay.settings, [scope], regions); // settings.js
    if (changes.length) return `${regionSuggestionText({ scopes: [scope], changes })} (Ekrandaki elementler kartında sağ tık.)`;
  }
  return null;
}

// ALAN ÖNERİSİ (plan > E): edge'in sonunda varılan ekran beklenen node'la tutmadı, ama URL şablonu aynı ve
// fark kimlikli bir bölgenin içinde toplanmış (settings.js > regionSuggestion). Oynatma durur, panel sorar:
// "Burası dinamik olabilir, dinamik alan olarak kaydedeyim mi?" (bölge sayfada çerçevelenir). Evet: alan
// kapsamıyla (bu node / bütün graph) ana graph'a eklenir (SET_REGIONS, add; geri alınabilir) ve oynatılan
// kopyaya da; doğrulama tekrarlanır, geçerse koşu sürer. Hayır: adım bugünkü gibi düşer, öneri sonuçta kalır.
// Döner: yeni doğrulama sonucu (düşerse suggestion'lı).
async function askRegion(replay, node, verdict, step) {
  if (verdict.url !== verdict.expectedUrl || !node?.elements) return verdict;
  const graph = replay.scenario?.graph;
  const regions = regionsOf({ regions: graph?.regions }, node);
  const suggestion = regionSuggestion(node.elements, verdict.screen.elements, replay.settings, regions);
  if (!suggestion) return verdict;
  const failed = { ...verdict, suggestion: { ...suggestion, text: regionSuggestionText(suggestion) } };
  if (!replay.ask) return failed;
  replay.question = { kind: 'region', node: node.name, ...failed.suggestion, fallbacks: step.fallbacks ?? [] };
  replay.update();
  let answer;
  const asked = Date.now();
  try {
    answer = await Promise.race([replay.ask(replay.question), untilStopped(replay)]);
  } finally {
    replay.waited = (replay.waited ?? 0) + Date.now() - asked; // cevap beklemesi süre monitörlerine sayılmaz
    replay.question = null;
    chrome.tabs.sendMessage(replay.tabId, { type: 'REGION_HIGHLIGHT', scope: null }, { frameId: 0 }).catch(() => { });
    replay.update();
  }
  checkStopped(replay);
  if (answer?.choice === 'stop') {
    replay.stop(`Oynatma durduruldu: "${node.name}" ekranı tutmadı.`);
    checkStopped(replay);
  }
  if (answer?.choice !== 'region') return failed;
  const toGraph = answer.where === 'graph';
  const saved = await chrome.runtime.sendMessage({ type: 'SET_REGIONS', nodeId: toGraph ? null : node.id, add: true, regions: suggestion.scopes })
    .catch((error) => ({ error: error.message }));
  // Oynatılan kopya (koşu bu alanlarla sürer; bitince kopya ana graph'tan yenilenir)
  const add = (list) => [...new Set([...(list ?? []), ...suggestion.scopes])];
  if (toGraph && graph) graph.regions = add(graph.regions);
  else node.regions = add(node.regions);
  replay.regions.push({ nodeId: toGraph ? null : node.id, scopes: suggestion.scopes });
  const where = toGraph ? "graph'ın bütün node'ları" : `"${node.name}" node'u`;
  warnStep(step, saved?.error
    ? `Dinamik alan (${suggestion.scopes.join(', ')}) bu oynatmada kullanıldı, ama ana graph'a yazılamadı (${saved.error}).`
    : `Dinamik alan eklendi (${where}): ${suggestion.scopes.join(', ')}; doğrulama alan düşülerek tekrarlandı.`);
  const again = await verifyScreen(replay, node);
  return again.ok ? again : { ...again, suggestion: failed.suggestion };
}

// Kullanıcının ekranda gösterdiği nokta (sorunun "Ekranda göster" seçeneği; önerilmez): 'point' locator'ı
// listenin başına eklenir ve öncelikli olur (preferred); kayıttaki locator'lar listede kalır. Tarif aynı
// kalır (nokta bir elementi anlatmaz). Locator'ları olmayan eski kayıtta liste target ve selector'dan.
function pointFields(action, { x, y }) {
  const old = action.locators?.length ? action.locators : [
    ...(action.target?.index ? [{ kind: 'target', value: action.target }] : []),
    ...(action.selector ? [{ kind: 'css', value: action.selector }] : []),
  ];
  return {
    locators: [{ kind: 'point', value: { x: Math.round(x), y: Math.round(y) }, matches: 1 }, ...old.filter((l) => l.kind !== 'point')],
    profile: action.profile,
    preferred: 'point',
  };
}

// Oynatma durdurulunca çözülür (soru beklerken Durdur ya da "İptal").
async function untilStopped(replay) {
  while (!replay.stopped) await new Promise((resolve) => setTimeout(resolve, 200));
  return { choice: 'stop' };
}

async function focus(replay, action, step) {
  await locate(replay, action, step); // ekranda olana kadar bekle (ve vurgula)
  const result = await inPage(replay, { op: 'focus', ...ref(action) });
  if (result.missing) throw new Error('element odaklanamadı.');
}

// Elementi bulmak için sayfaya gidenler (content.js > replayRequest).
function ref({ target, selector, locators, preferred, label }) {
  return { target, selector, locators, preferred, label };
}

// Kayıttaki değer alanın türüne göre: açılır liste (seçenek değeri), checkbox / radio (işaretli
// mi; değilse tıklanır), metin (içerik seçilip yerine yazılır; boşsa silinir).
async function fill(replay, action, step) {
  const value = valueOf(action, replay.secrets);
  const found = await locate(replay, action, step, true, true);
  if (found.hidden) return checkHidden(replay, action, step, Boolean(value), found.checked);
  if (found.kind === 'select') return inPage(replay, { op: 'choose', ...ref(action), value });
  if (found.kind === 'check') return found.checked === Boolean(value) ? undefined : click(replay, action, step);
  const focused = await inPage(replay, { op: 'focus', ...ref(action), select: true });
  if (focused.missing) throw new Error('element odaklanamadı.');
  const text = String(value ?? '');
  if (text) await cdp(replay, 'Input.insertText', { text });
  else await press(replay, 'Delete');
}

// GİZLİ CHECKBOX / RADIO (content.js > hiddenToggle; runner/lib/actions.js > checkHidden aynısını
// yapar): fare ulaşamaz. Kayıttaki durumdaysa yapılacak bir şey yoktur: onu bir önceki aksiyon
// (label tıklaması) ya da sitenin kendi kodu zaten kurmuştur. Değilse sayfanın içinden tıklanır
// (el.click(); sitenin kendi kodunun yaptığı gibi, sayfa 'change' olayını görür) ve adıma uyarı
// yazılır: bu adımı gerçek bir fare değil oynatma yaptı.
async function checkHidden(replay, action, step, value, checked) {
  if (checked === value) return;
  const result = await inPage(replay, { op: 'toggle', ...ref(action) });
  const verb = value ? 'işaretlendi' : 'işareti kaldırıldı';
  if (result.missing) throw new Error(`gizli checkbox bulunamadı (selector: ${action.selector}).`);
  if (result.checked !== value) throw new Error(`gizli checkbox ${value ? 'işaretlenemedi' : 'işareti kaldırılamadı'} (selector: ${action.selector}).`);
  warnStep(step, `"${action.label}": checkbox ekranda görünmüyor (gizli); fareyle tıklanamadığı için sayfanın içinden ${verb}.`);
}

// Şifre alanları kayıtta "******" olarak saklanır; gerçek değeri kullanıcı oynatmadan önce girer.
function valueOf(action, secrets) {
  if (action.value !== '******') return action.value;
  const secret = secrets[action.target?.key] ?? secrets[action.selector];
  if (secret === undefined || secret === '') throw new Error(`değer maskeli (******); oynatmadan önce "${action.target?.key ?? action.selector}" değerini girin.`);
  return secret;
}

// Tuş, kayıttaki gibi Playwright biçimindedir ("Escape", "Control+Enter"); count kez basılır.
// Hedef yoksa (odakta bir element yoktu) sayfaya basılır.
async function pressKey(replay, action, step) {
  if (action.target || action.selector) await focus(replay, action, step);
  for (let i = 0; i < (action.count ?? 1); i++) await press(replay, action.key);
}

// Geri/İleri: kayıt yönü bilmez, varılan adresi bilir (runner'daki gibi).
async function history(replay, { url }) {
  const now = async () => (await chrome.tabs.get(replay.tabId)).url;
  await navigate(replay, () => chrome.tabs.goBack(replay.tabId));
  if (await now() === url) return;
  await navigate(replay, () => chrome.tabs.goForward(replay.tabId)).catch(() => { });
  await navigate(replay, () => chrome.tabs.goForward(replay.tabId)).catch(() => { });
  if (await now() !== url) await navigate(replay, () => chrome.tabs.update(replay.tabId, { url }));
}

async function navigate(replay, go) {
  await go();
  await loaded(replay);
}

// Pencere boyutu: görünen alan kayıttaki boyuta ayarlanır (DevTools'taki cihaz modu gibi);
// oynatma bitince kaldırılır.
async function resize(replay, viewport) {
  await cdp(replay, 'Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 0, mobile: false });
  replay.emulated.add(replay.tabId);
  replay.viewport = { ...replay.viewport, ...viewport }; // sonra açılan sekme bu boyutta açılsın
}


// -----------------------------------------------------------------------------
// SEKMELER (runner/lib/actions.js > SEKMELER ile aynı kural: sekme adresiyle bulunur)
// -----------------------------------------------------------------------------

async function tab(replay, action, step) {
  if (action.operation === 'open') return openTab(replay, action, step);
  if (action.operation === 'switch') {
    if (sameAddress((await chrome.tabs.get(replay.tabId)).url, action.url)) return;
    return activate(replay, await otherTab(replay, action));
  }
  const id = action.active ? replay.tabId : await otherTab(replay, action);
  replay.tabs = replay.tabs.filter((t) => t !== id);
  replay.attached.delete(id);
  await chrome.tabs.remove(id);
  if (action.active && replay.tabs.length) await activate(replay, replay.tabs.at(-1));
}

// Sayfanın açtığı sekme önceki aksiyonla açılmıştır (henüz oynatmaya katılmamış, açılan ilk
// sekme). Kullanıcının açtığı sekme yenidir; kayıttaki adrese gidilir.
// Yeni sekme de oynatmanın görünen alanına getirilir (fitViewport): getirilmezse pencerenin kendi
// boyutunda açılır; kayıttan farklıdır (oynatmada üstte hata ayıklama çubuğu durur, yan panel
// kapalı olabilir) ve ekrana sığan elementler değişir, adım doğrulamada kalır.
async function openTab(replay, { by, url, label }, step) {
  let id;
  if (by === 'page') {
    const deadline = Date.now() + REPLAY_TIMEOUT_MS;
    while ((id = replay.opened.find((t) => !replay.tabs.includes(t))) === undefined) {
      if (Date.now() > deadline) throw new Error(`"${label}": sayfanın açacağı sekme açılmadı.`);
      await pause(replay, 100);
    }
  } else {
    id = (await chrome.tabs.create({ url: /^https?:/.test(url) ? url : undefined, active: true })).id;
  }
  await activate(replay, id);
  await loaded(replay);
  const target = replay.viewport;
  if (!target) return;
  const now = await fitViewport(replay, target);
  if (now.width !== target.width || now.height !== target.height) {
    warnStep(step, `"${label}": görünen alan yeni sekmede tam tutturulamadı: ${target.width}×${target.height} olmalıydı, ulaşılan ${now.width}×${now.height}.`);
  }
}

async function activate(replay, id) {
  replay.tabs = [...replay.tabs.filter((t) => t !== id), id];
  replay.tabId = id;
  const tab = await chrome.tabs.update(id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  await attach(replay, id);
}

async function otherTab(replay, action) {
  const others = replay.tabs.filter((t) => t !== replay.tabId);
  const urls = await Promise.all(others.map((t) => chrome.tabs.get(t).then((x) => x.url, () => null)));
  const matching = others.filter((_, i) => urls[i] && sameAddress(urls[i], action.url));
  const id = matching.at(-1) ?? (others.length === 1 ? others[0] : undefined);
  if (id === undefined) throw new Error(`"${action.label}": ${action.url} adresinde açık bir sekme yok.`);
  return id;
}

function sameAddress(a, b) {
  try {
    return urlKey(a) === urlKey(b);
  } catch {
    return a === b;
  }
}


// -----------------------------------------------------------------------------
// FARE VE KLAVYE (DevTools protokolü: Input.dispatchMouseEvent / dispatchKeyEvent)
// -----------------------------------------------------------------------------

// Koordinatlar sayfanın CSS pikselidir (content.js > clickPoint); tarayıcı yakınlaştırması
// varken de protokol aynı birimi bekler (%150 yakınlaştırmada denendi).
async function moveMouse(replay, { x, y }) {
  await cdp(replay, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
}

// Fare önce elementin üzerine gelir; bu, sayfanın düzenini değiştirebilir (üzerinde durulan menü
// kapanır, alttaki link kayar). Nokta değiştiyse ya da üstü kapandıysa yeniden bulunur, tıklama
// elementin o anki yerine yapılır (Playwright da tıklamadan önce elementin durmasını bekler).
// count: çoklu tıklamada tıklama sayısı. Basıp bırakmalar aynı noktada, arada beklemeden ve
// artan clickCount'la gönderilir: sayfa hızlı art arda tıklamayı (detail 1..N, dblclick) görür.
// Her olay, sayfa bir öncekini işledikten sonra gönderilir (await); sayfa arada tepki verebilir
// (ör. butonu kapatır). BOT (çoklu tıklamada action.bot; panel.js > addBotToggle): bot ya da makro
// beklemez. Olaylar protokole sırayla ama cevapları beklenmeden yazılır, sayfa ilk tıklamaya tepki
// veremeden ötekiler de gelir (çift sipariş gibi hatalar böyle görülür). runner/lib/actions.js >
// botClick aynısını yapar.
async function click(replay, action, step, button = 'left', count = 1) {
  let point = await locate(replay, action, step);
  for (let moves = 0; ; moves++) {
    await moveMouse(replay, point);
    const now = await locate(replay, action, step, false);
    if ((now.x === point.x && now.y === point.y) || moves >= 3) {
      point = now;
      break;
    }
    point = now;
  }
  const at = { x: point.x, y: point.y };
  const buttons = button === 'left' ? 1 : 2;
  await cdp(replay, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
  if (action.bot && action.type === 'multiclick') {
    const sent = [];
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      sent.push(cdp(replay, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button, buttons, clickCount }));
      sent.push(cdp(replay, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button, buttons: 0, clickCount }));
    }
    await Promise.all(sent); // hepsi yola çıktı; şimdi cevaplar beklenir
    return;
  }
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    await cdp(replay, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button, buttons, clickCount });
    await cdp(replay, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button, buttons: 0, clickCount });
  }
}

// SÜRÜKLE-BIRAK (content.js > SÜRÜKLE-BIRAK; runner/lib/actions.js > dragAndDrop): fare tutulan
// elementin ortasında basılır, bırakılacak noktaya DRAG_STEPS adımda (adım arası DRAG_STEP_MS)
// götürülür ve bırakılır. Sıralama kütüphaneleri fareyi izleyerek çalışır: tek sıçrama yetmez.
// Bırakılacak nokta: kayıttaki bırakılan elementin içinde aynı konum (to); element ekranda yoksa ya
// da kayıtta to yoksa (kaydırıcı, aynı listede sıra) tutulan noktadan kayıttaki mesafe (dx, dy).
// HTML5 sürüklemede (native) sahte fare olayları tarayıcının kendi sürükleme döngüsünü başlatamaz:
// tarayıcıya sürüklemeyi bize bırakması söylenir (Input.setInterceptDrags), sürükleme başlayınca
// verisi gelir (Input.dragIntercepted) ve bırakılan yerde dragenter / dragover / drop o veriyle
// gönderilir (Input.dispatchDragEvent). Playwright ve Puppeteer de böyle yapar.
const DRAG_STEPS = 10;
const DRAG_STEP_MS = 20;
const DRAG_START_TIMEOUT_MS = 2000; // HTML5 sürüklemenin başlaması için en fazla

async function drag(replay, action, step) {
  const found = await locate(replay, action, step);
  const from = { x: found.x, y: found.y };
  const to = await dropPoint(replay, action, step, from);
  await moveMouse(replay, from);
  const native = Boolean(action.native);
  const intercepted = native ? dragData(replay) : null;
  try {
    if (native) await cdp(replay, 'Input.setInterceptDrags', { enabled: true });
    await cdp(replay, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= DRAG_STEPS; i++) {
      const at = { x: from.x + ((to.x - from.x) * i) / DRAG_STEPS, y: from.y + ((to.y - from.y) * i) / DRAG_STEPS };
      await cdp(replay, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...at, button: 'left', buttons: 1 });
      await pause(replay, DRAG_STEP_MS);
    }
    if (native) {
      const data = await intercepted.promise;
      if (!data) throw new Error('tarayıcının sürüklemesi başlamadı (element artık sürüklenebilir değil mi?).');
      for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp(replay, 'Input.dispatchDragEvent', { type, ...to, data });
    }
    await cdp(replay, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 });
  } finally {
    intercepted?.cancel();
    if (native) await cdp(replay, 'Input.setInterceptDrags', { enabled: false }).catch(() => { });
  }
}

async function dropPoint(replay, action, step, from) {
  if (action.to) {
    const found = await inPage(replay, { op: 'point', ...ref({ ...action.to, label: `${action.label} (bırakılacak yer)` }), x: action.to.x, y: action.to.y });
    if (!found.missing) {
      if (found.fallback) warnStep(step, found.fallback);
      return { x: found.x, y: found.y };
    }
    warnStep(step, `"${action.label}": bırakılacak yer ekranda bulunamadı; kayıttaki mesafe (${action.dx}, ${action.dy}) kullanıldı.`);
  }
  return { x: from.x + (action.dx ?? 0), y: from.y + (action.dy ?? 0) };
}

// HTML5 sürüklemenin verisi: tarayıcı sürüklemeyi başlatınca (Input.dragIntercepted) gelir; gelmezse null.
function dragData(replay) {
  let listener = null;
  let timer = null;
  const promise = new Promise((resolve) => {
    listener = (source, method, params) => {
      if (source.tabId === replay.tabId && method === 'Input.dragIntercepted') resolve(params.data);
    };
    chrome.debugger.onEvent.addListener(listener);
    timer = setTimeout(() => resolve(null), DRAG_START_TIMEOUT_MS);
  });
  return {
    promise,
    cancel() {
      chrome.debugger.onEvent.removeListener(listener);
      clearTimeout(timer);
    },
  };
}

const KEY_CODES = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, ContextMenu: 93,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i])),
};
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

// "Control+Shift+ArrowDown" -> tuş ve değiştirici bitleri. "Control++": tuşun kendisi "+".
function parseKey(combo) {
  const parts = combo.split('+');
  let key = parts.pop();
  if (key === '') {
    parts.pop();
    key = '+';
  }
  return { key, modifiers: parts.reduce((bits, part) => bits | (MODIFIER_BITS[part] ?? 0), 0) };
}

// Tek karakterli tuş yazı da yazar (Ctrl/Alt/Cmd ile değilse); Enter satır sonu yazar (form gönderir).
// commands: tuşla birlikte tarayıcının düzenleme komutu (ör. ['copy']). Kopyala / kes kısayolunu
// tarayıcı her işletim sisteminde kendisi yorumlamaz (macOS'ta menü yapar); komut verilince sayfa
// her yerde aynı işi yapar (Playwright da böyle).
async function press(replay, combo, commands = []) {
  const { key, modifiers } = parseKey(combo);
  const name = key === 'Space' ? ' ' : key;
  const single = [...name].length === 1;
  const keyCode = KEY_CODES[key] ?? (single ? name.toUpperCase().charCodeAt(0) : 0);
  const code = key === 'Space' ? 'Space' : !single ? key : /[a-z]/i.test(name) ? `Key${name.toUpperCase()}` : /\d/.test(name) ? `Digit${name}` : '';
  const text = key === 'Enter' ? '\r' : single && !(modifiers & (MODIFIER_BITS.Alt | MODIFIER_BITS.Control | MODIFIER_BITS.Meta)) ? name : undefined;
  const base = { key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
  await cdp(replay, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text && { text, unmodifiedText: text }), ...(commands.length && { commands }) });
  await cdp(replay, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}


// -----------------------------------------------------------------------------
// SAYFA VE SEKME
// -----------------------------------------------------------------------------

async function attach(replay, tabId) {
  if (replay.attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (error) {
    throw new Error(`Sekmeye bağlanılamadı: ${error.message}`);
  }
  replay.attached.add(tabId);
}

function cdp(replay, method, params) {
  return chrome.debugger.sendCommand({ tabId: replay.tabId }, method, params);
}

// Aktif sekmenin görünen alanı; node'ların ekran görüntüsüyle aynı biçimde (background.js >
// takeScreenshot). DevTools protokolüyle oynatmanın bağlı olduğu sekmeden alınır
// (captureVisibleTab penceredeki seçili sekmeyi alır: kullanıcı başka sekmeye geçtiyse yanlış
// ekran gelirdi). Taklit edilen boyutun tamamı çizilir. Alınamazsa null.
async function capture(replay) {
  try {
    const { data } = await cdp(replay, 'Page.captureScreenshot', { format: 'jpeg', quality: 40 });
    return `data:image/jpeg;base64,${data}`;
  } catch {
    return null;
  }
}

// Pencere boyutu ayarını kaldırır, sekmelerden ayrılır (çubuk kalkar).
async function release(replay) {
  for (const tabId of replay.emulated) {
    if (replay.attached.has(tabId)) await chrome.debugger.sendCommand({ tabId }, 'Emulation.clearDeviceMetricsOverride').catch(() => { });
  }
  for (const tabId of replay.attached) await chrome.debugger.detach({ tabId }).catch(() => { });
  replay.attached.clear();
}

// content.js'e istek (PANELDE OYNATMA). Sayfa değişirken (aksiyon bir gezinme başlattıysa) istek
// yarıda kalır ya da yeni sayfada content.js henüz yüklenmemiştir: timeout boyunca tekrar denenir.
async function inPage(replay, request) {
  const deadline = Date.now() + REPLAY_TIMEOUT_MS;
  for (;;) {
    checkStopped(replay);
    let response;
    let failure = null;
    try {
      response = await chrome.tabs.sendMessage(replay.tabId, { type: 'REPLAY', ...request }, { frameId: 0 });
    } catch (error) {
      failure = error;
    }
    if (response?.error) throw new Error(response.error);
    if (response) return response;
    if (Date.now() > deadline) {
      throw new Error(`sayfaya ulaşılamadı${failure ? ` (${failure.message})` : ''}. Sayfa eklenti yüklenmeden önce açıldıysa yenileyin.`);
    }
    await pause(replay, 200);
  }
}

// Aksiyondan sonra sayfanın durulması (kayıtta da her aksiyon öncekinin etkisi durulduktan
// sonra yapılmıştı). Yavaş oynatmada ayrıca kısa bir ara.
async function afterAction(replay) {
  await loaded(replay);
  await inPage(replay, { op: 'settled' });
  if (replay.slow) await pause(replay, REPLAY_PAUSE_MS);
}

// Varılan ekran beklenen node mu? Tutmazsa ve fark bir bölgenin içindeyse sorulur (askRegion); monitörler
// (monitor-run.js, verify'ı sarmalar) sorudan sonraki sonuca bakar.
async function verify(replay, node) {
  const result = await verifyScreen(replay, node);
  return result.ok ? result : askRegion(replay, node, result, replay.steps[replay.step]);
}

// Sayfa geç yüklenebilir: eşleşene kadar timeout boyunca.
async function verifyScreen(replay, node) {
  const deadline = Date.now() + REPLAY_TIMEOUT_MS;
  for (;;) {
    const screen = await inPage(replay, { op: 'settled' });
    const result = compareScreen(node, screen, replay.settings, replay.scenario?.graph?.regions);
    if (result.ok || Date.now() > deadline) return result;
    await pause(replay, 500);
  }
}

// Sekme yükleniyorsa bitmesini bekler.
async function loaded(replay) {
  const deadline = Date.now() + REPLAY_TIMEOUT_MS;
  while ((await chrome.tabs.get(replay.tabId)).status === 'loading') {
    if (Date.now() > deadline) throw new Error('sayfa yüklenmesi bitmedi.');
    await pause(replay, 100);
  }
}

async function pause(replay, ms) {
  const end = Date.now() + ms;
  for (let left = ms; left > 0; left = end - Date.now()) {
    checkStopped(replay);
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, left)));
  }
  checkStopped(replay);
}

function checkStopped(replay) {
  if (replay.stopped) throw new Error(replay.stopReason ?? REPLAY_STOPPED);
}
