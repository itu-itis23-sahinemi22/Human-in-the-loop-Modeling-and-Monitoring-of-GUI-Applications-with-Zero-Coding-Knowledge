// =============================================================================
// content.js — SENSÖR
// -----------------------------------------------------------------------------
// Chrome bu dosyayı ziyaret edilen her web sayfasının içine otomatik enjekte eder
// (bkz. manifest.json > content_scripts).
//
// Görevleri:
//   1) Kullanıcının sayfada yaptığı aksiyonları (tıklama, yazma, Enter, tuş, kaydırma)
//      yakalayıp background.js'e göndermek.
//   2) background.js istediğinde sayfanın "parmak izini" (fingerprint) çıkarmak.
//   3) Aksiyondan sonra sayfa durulunca ekranı background.js'e bildirmek; aksiyonun
//      state'i değiştirip değiştirmediği bununla bulunur.
//   4) Panelde oynatmada panelin istediği elementi bulmak, sayfanın durulmasını beklemek
//      (fare ve klavyeyi panel kendisi gönderir; bkz. sidepanel/replay.js).
//
// Parmak izinin (state'in) tanımı fingerprint.js'tedir; runner da aynı dosyayı kullanır.
// Oradaki fonksiyonlar (interactableElements, countElements, targetOf, elementKey...) ve
// INTERACTIVE burada da geçerlidir: aynı sayfadaki content script'ler ortak kapsamda çalışır.
//
// Bu dosya hiçbir şey SAKLAMAZ. Sayfa değiştiğinde script de yok olur; bu yüzden
// her aksiyon yakalandığı anda background'a gönderilir.
// =============================================================================

// true ise şifre alanlarının değeri kayda "******" olarak geçer.
const MASK_PASSWORDS = true;

// true ise her aksiyonda sayfanın state'i ve ekrandaki etkileşimli elementlerin
// locator'ları sayfanın konsoluna (F12 > Console) yazılır. Hata ayıklama içindir.
const LOG_STATE = true;

// Aynı alanın aynı değerini iki kez kaydetmemek için: element -> son kaydedilen değer.
const lastRecordedValue = new WeakMap();

// Kaydırma yönünü bulmak için: kaydırılan kutu -> son kaydedilen konum.
// Sayfanın kendisi `document` ile temsil edilir.
const lastScrollPosition = new WeakMap([[document, { x: Math.round(scrollX), y: Math.round(scrollY) }]]);

// Kaydırma başladığındaki ekran: kaydırılan kutu -> edge set (bkz. onScroll).
const scrollStartScreen = new WeakMap();

// Kayıtta geçerli dinamik alanlar (fingerprint.js > dynamicScopes): aksiyon hedefinin sırası alanların
// dışındaki elementlerle hesaplanır. Background her kayıtta storage'a yazar (background.js > save).
chrome.storage.local.get('recordScopes').then(({ recordScopes }) => { dynamicScopes = recordScopes ?? []; }, () => { });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.recordScopes) dynamicScopes = changes.recordScopes.newValue ?? [];
});


// -----------------------------------------------------------------------------
// 1) AKSİYON KAYDI
// -----------------------------------------------------------------------------

// Üçüncü parametre `true` = "capture phase": olayı sayfanın kendi kodundan ÖNCE
// görürüz. Sayfa olayı durdursa (stopPropagation) bile kaydımız kaçmaz.
// Burada tüm aksiyonlar yakalanır; panelin Ayarlar bölümünde işaretli olmayan tipleri
// background.js > addAction() listeye eklemez.
document.addEventListener('mousedown', onMouseDown, true);
document.addEventListener('mouseup', onMouseUp, true);
document.addEventListener('click', onClick, true);
document.addEventListener('change', onChange, true);
document.addEventListener('copy', onClipboard, true);
document.addEventListener('cut', onClipboard, true);
document.addEventListener('paste', onClipboard, true);
document.addEventListener('contextmenu', onContextMenu, true);
document.addEventListener('focusin', onFocusIn, true);
document.addEventListener('focusout', onFocusOut, true);
document.addEventListener('keydown', onKeyDown, true);
document.addEventListener('scroll', onScroll, true);
document.addEventListener('scrollend', onScrollEnd, true);

// Her aksiyon, yapıldığı andaki ekranın edge set'iyle gönderilir (send'in ikinci parametresi).
// Background bunu yalnızca bir önceki aksiyonun sonrası henüz bildirilmemişse kullanır
// (bkz. background.js > addAction). Tıklama capture phase'de yakalandığı için o anki ekran,
// aksiyonun ÖNCESİDİR.

function onClick(event) {
  // isTrusted=false olan olayları sayfanın kendi kodu üretmiştir (ör. el.click()); kullanıcı değil.
  if (!event.isTrusted) return;
  if (selectionGesture) return void (selectionGesture = false); // seçim hareketinin 'click'i
  if (dragGesture) return void (dragGesture = false); // sürüklemenin 'click'i (bkz. SÜRÜKLE-BIRAK)

  // Kullanıcı bir butonun içindeki <span>'e tıklamış olabilir; asıl butonu bul.
  const el = event.target.closest(INTERACTIVE) || event.target;

  // Bir form alanına ya da düzenlenebilir alana (contenteditable) tıklamak sadece
  // "odaklanmak"tır. Değeri 'change' / 'focusout' olayıyla kaydedilecek.
  if (isFormField(el) || el.isContentEditable) return;

  const visible = interactableElements();
  const click = { type: 'click', target: targetOf(el, visible), selector: cssSelector(el), ...locatorFields(el, visible), label: visibleText(el) || el.tagName.toLowerCase() };
  const screen = countElements(visible);
  const count = event.detail;
  if (count >= 2 && clickGesture?.el === el && clickGesture.time === lastSentTime) {
    send({ ...click, type: 'multiclick', count, label: multiClickLabel(click.label, count) }, screen,
      { replaces: lastSentTime, clickLabel: click.label, gestureScreen: clickGesture.screen });
  } else {
    clickGesture = { el, screen };
    send(click, screen);
  }
  clickGesture.time = lastSentTime;
}

// ÇOKLU TIKLAMA (Ayarlar > Çoklu tıklama; Tıkla'ya bağlı): aynı elemente hızlıca art arda
// tıklamak (çift, üçlü, …) tek harekettir. Tarayıcı hareketin kaçıncı tıklaması olduğunu
// event.detail'de verir (işletim sisteminin çift tıklama süresi içinde: 2, 3, …). İlk tıklama
// 'click' olarak gider; sonrakilerin her biri hareketin önceki aksiyonunun yerine geçen bir
// 'multiclick' gönderir (count = detail; replaces, metin seçmedeki gibi; aksiyonun öncesi
// hareketin ilk tıklamasının öncesidir: gestureScreen). Çoklu tıklama kaydedilmiyorsa
// background bunu sıradan bir tıklama olarak ekler (clickLabel, o anki ekran): hareketin her
// tıklaması ayrı 'click' olur. Arada başka bir aksiyon gittiyse hareket yeniden başlar.
// Metne çift tıklayıp seçmek 'select'tir (onMouseUp), bu tıklamaya hiç gelmez.
let clickGesture = null; // { el, screen: ilk tıklamanın öncesi, time: hareketin son aksiyonu }

function multiClickLabel(label, count) {
  return count === 2 ? `Double click ${label}` : count === 3 ? `Triple click ${label}` : `Click ${label} ×${count}`;
}

// PANELDEN TIKLAMA (Ekrandaki elementler > satıra sağ tık > Tıkla / Çift tıkla / … ; panelin isteğini
// dom-tree.js iletir): kullanıcı elementi panelde seçer, tıklama sayfada yapılır ve kullanıcının kendi
// tıklaması gibi kaydedilir ("Bekleyen aksiyonlar"a düşer, sonrası sayfa durulunca ölçülür).
// Tıklama elementin kendi tıklama dinleyicilerini tetikleyerek yapılır: fare olayları (pointerdown,
// mousedown, mouseup, click; ikinci tıklamada dblclick) sayfanın içinden elemente gönderilir. Sayfanın
// onClick'i (onclick özelliği, addEventListener, React'in dinleyicisi) ve tarayıcının işi (link açmak,
// formu göndermek) çalışır. DevTools protokolü kullanılmaz: sekmede "hata ayıklanıyor" çubuğu çıkmaz,
// sayfanın boyutu değişmez (değişseydi kayda 'resize' düşerdi).
// Bu olaylar sayfanın kendi ürettiği olay sayılır (isTrusted: false): kaydın dinleyicileri onları
// yok sayar, aksiyon burada bir kez gönderilir. isTrusted'a bakan az sayıdaki sayfa bu tıklamayı
// görmezden gelebilir; oynatma ise her zaman gerçek fare olayıyla tıklar (sidepanel/replay.js > click).
// count > 1: çoklu tıklama (detail 1..count). bot değilse tıklamalar arasında sayfaya sıra verilir
// (sayfa bir öncekine tepki verebilir); bot ise hepsi bir anda (bkz. docs/01 > Bot tıklama).
// Gerçek fare gibi: tıklama, satırın elementinin ekrandaki ortasına yapılır ve o noktada EN ÜSTTE
// duran elemente gider (hit test; oynatma da noktaya tıklar). Satır bir sarmalayıcıysa (ör.
// div#shopping_cart_container) içindeki link, saydam bir açılır listenin altındaki yazıysa liste
// tıklanır. Çoklu tıklamada her tıklama noktayı yeniden yoklar: sayfa ilk tıklamada butonu
// yenisiyle değiştirdiyse (React: "Add to cart" → "Remove") sonraki tıklama yenisine gider.
// Açılır liste (select) panelden açılamaz: tarayıcı sayfanın listesini yalnızca gerçek kullanıcı
// hareketiyle açar. Cevap { choose }: panel seçenekleri listeler, seçileni chooseFromPanel seçer.
// Diğer form alanlarında tıklama kaydedilmez (yalnızca odaklanmaktır; değeri 'change' ile gelir).
async function clickFromPanel(el, count = 1, bot = false) {
  const point = panelPoint(el);
  if (!point) return { error: 'Element şu an ekranda değil (sayfa kaydırılmış olabilir). Ağaç yenilenince tekrar seçin.' };
  const { at, hit, target } = point;
  if (target.tagName === 'SELECT') return { choose: selectChoices(target) };
  if (isFormField(target) || target.isContentEditable) {
    return { error: 'Form alanına tıklamak kaydedilmez (yalnızca odaklanır). Alana sayfada yazın ya da işaretleyin.' };
  }
  const visible = interactableElements();
  const screen = countElements(visible);
  const click = { type: 'click', target: targetOf(target, visible), selector: cssSelector(target), ...locatorFields(target, visible), label: visibleText(target) || target.tagName.toLowerCase() };
  const action = count > 1 ? { ...click, type: 'multiclick', count, label: multiClickLabel(click.label, count), ...(bot && { bot: true }) } : click;
  send(action, screen, count > 1 ? { clickLabel: click.label } : {}); // önce aksiyon, sonra sayfanın tepkisi (onClick gibi)
  const mouseAt = { clientX: at.x, clientY: at.y };
  for (let detail = 1; detail <= count; detail++) {
    if (detail > 1 && !bot) await new Promise((resolve) => setTimeout(resolve)); // sayfa bir öncekine tepki versin
    const under = detail === 1 ? hit : document.elementFromPoint(at.x, at.y); // sayfa elementi değiştirmiş olabilir
    if (!under) break; // noktada artık bir şey yok (sayfa gitti)
    firePanelClick(under, mouseAt, detail);
  }
  return { label: action.label };
}

// Satırın elementinin tıklanacak noktası ve o noktada gerçek farenin değeceği element: hit en
// üstteki (en içteki) element, olaylar ona gider; target onun etkileşimli atası, kayda o girer
// (onClick'teki gibi). Element ekranda değilse null.
function panelPoint(el) {
  const at = clickPoint(el);
  const hit = at && document.elementFromPoint(at.x, at.y);
  if (!hit) return null;
  return { at, hit, target: hit.closest(INTERACTIVE) || hit };
}

// Açılır listenin seçenekleri (panelin menüsü için): label alanın adıdır (Select <ad>).
function selectChoices(select) {
  return {
    label: fieldName(select),
    options: [...select.options].map((option, index) => ({
      text: option.text.replace(/\s+/g, ' ').trim() || option.value, disabled: option.disabled, selected: index === select.selectedIndex,
    })),
  };
}

// Panelin menüsünde seçilen seçenek (Ekrandaki elementler > satıra sağ tık > Tıkla > seçenek):
// liste, satırın noktasında yeniden bulunur; seçenek seçilir ve sayfaya kullanıcının seçimindeki
// gibi 'input' ve 'change' gönderilir (oynatmadaki 'choose' gibi; React'in onChange'i de çalışır).
// Kayıt, sayfada seçmekle aynıdır: 'input' aksiyonu (recordValue). Seçenek zaten seçiliyse tarayıcı
// da 'change' göndermez: kaydedilecek bir şey yoktur (unchanged).
function chooseFromPanel(el, index) {
  const select = panelPoint(el)?.target;
  if (select?.tagName !== 'SELECT') return { error: 'Açılır liste artık bu noktada değil. Ağaç yenilenince tekrar seçin.' };
  const option = select.options[index];
  if (!option || option.disabled) return { error: 'Bu seçenek seçilemez.' };
  const label = `Select ${fieldName(select)}: ${option.text.replace(/\s+/g, ' ').trim() || option.value}`;
  if (select.selectedIndex === index) return { label, unchanged: true };
  select.selectedIndex = index;
  select.dispatchEvent(new Event('input', { bubbles: true }));
  select.dispatchEvent(new Event('change', { bubbles: true }));
  recordValue(select);
  return { label };
}

function firePanelClick(el, at, detail) {
  const mouse = (type, buttons) => new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, detail, button: 0, buttons, ...at });
  const pointer = (type, buttons) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons, ...at });
  el.dispatchEvent(pointer('pointerdown', 1));
  // Sayfa engellemediyse odak, gerçek tıklamadaki gibi tıklanan yerin etkileşimli atasına (butonun içindeki yazıya değil)
  if (el.dispatchEvent(mouse('mousedown', 1)) && detail === 1) (el.closest(INTERACTIVE) || el).focus?.({ preventScroll: true });
  el.dispatchEvent(pointer('pointerup', 0));
  el.dispatchEvent(mouse('mouseup', 0));
  el.dispatchEvent(mouse('click', 0));
  if (detail === 2) el.dispatchEvent(mouse('dblclick', 0));
}

function onChange(event) {
  if (!event.isTrusted || !isFormField(event.target)) return;
  recordValue(event.target);
}

// METİN SEÇME: fareyle sürükleyerek ya da çift/üçlü tıklayarak metin seçmek tıklama değildir;
// tarayıcı fare bırakılınca yine 'click' üretir ama tekrar oynatılan tıklama seçimi geri
// getirmez. Fare basıldığı yerden kaydıysa ya da çift/üçlü tıklandıysa ve seçili metin varsa
// 'select' aksiyonu kaydedilir, bu hareketin 'click'i yok sayılır. Çift/üçlü tıklamada
// hareketin önceki tıklaması (ya da kelime seçimi) zaten gönderilmiştir; background onu bu
// seçimle değiştirir (replaces: o aksiyonun zamanı). Shift+tıklama ve klavyeyle (Shift+oklar)
// var olan seçimi genişletmek de son seçimin yerini alır. Buton, link gibi elementlere çift
// tıklamak ya da Shift ile tıklamak seçim sayılmaz.
let pointerDown = null;        // { x, y, el, selected }: farenin basıldığı yer (el, selected: bkz. SÜRÜKLE-BIRAK)
let gestureStart = 0;          // çoklu tıklama hareketinin ilk basışının zamanı
let lastSentTime = 0;          // en son gönderilen aksiyonun zamanı (bkz. send)
let lastSelectTime = -1;       // en son gönderilen seçimin zamanı
let selectionGesture = false;  // bu hareket seçim olarak kaydedildi: ardından gelen 'click'i yok say

function onMouseDown(event) {
  if (!event.isTrusted || event.button !== 0) return;
  pointerDown = { x: event.clientX, y: event.clientY, el: dragSource(event), selected: getSelection().toString() };
  if (event.detail <= 1) gestureStart = Date.now();
  selectionGesture = false;
  dragGesture = false;
  dragStart = null;
}

function onMouseUp(event) {
  if (!event.isTrusted || event.button !== 0 || !pointerDown) return;
  const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > 4;
  const onControl = event.target.closest(INTERACTIVE) && !isFormField(event.target);
  const multiClick = event.detail >= 2 && !onControl;
  const extend = event.shiftKey && !onControl;
  if (!moved && !multiClick && !extend) return; // sıradan tıklama
  const selection = selectionOf(event.target);
  // Fare eşiği aştı ve yeni bir metin seçilmedi: sürükleme (seçim basmadan önce de varsa ve sayfa
  // basışta seçimi kaldırmadıysa aynı kalır; o seçim bu hareketin değildir)
  if (dragStart && (selection?.text ?? '') === pointerDown.selected) return finishPointerDrag(event);
  if (!selection) return;

  selectionGesture = true;
  const replaces = multiClick && lastSentTime >= gestureStart ? lastSentTime
    : extend && lastSentTime === lastSelectTime ? lastSentTime : null;
  sendSelection(selection, countElements(interactableElements()), replaces);
}

function sendSelection({ el, text, start, end }, screen, replaces) {
  send({
    type: 'select', text, selector: cssSelector(el), ...locatorFields(el), label: `Select "${shortText(text)}"`,
    ...(isFormField(el) && { target: targetOf(el) }),
    ...(start !== undefined && { start, end }),
  }, screen, replaces ? { replaces } : {});
  lastSelectTime = lastSentTime;
}

// Seçili metin ve bulunduğu yer. Metin alanında alanın kendisi ve aralık (start, end);
// sayfada seçimi içeren en küçük element. Seçim yoksa null.
function selectionOf(el) {
  if (isTextField(el)) {
    let start = null;
    let end = null;
    try {
      ({ selectionStart: start, selectionEnd: end } = el);
    } catch { /* bazı alan türleri (email, number) seçim aralığı vermez */ }
    if (start !== null && start !== end) return { el, text: maskedText(el, el.value.slice(start, end)), start, end };
    const text = getSelection().toString(); // aralık vermeyen alanlarda Chrome seçili metni yine verir
    return text ? { el, text: maskedText(el, text) } : null;
  }
  const selection = getSelection();
  const text = selection.toString();
  if (selection.isCollapsed || !text.trim()) return null;
  const node = selection.getRangeAt(0).commonAncestorContainer;
  return { el: node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement, text };
}

// SÜRÜKLE-BIRAK: bir elementi fareyle tutup başka bir yere bırakmak ('drag'). Sayfalar bunu iki
// yolla yapar, ikisi de aynı aksiyon olur:
//   - HTML5 sürükleme (draggable="true", dosya listeleri, kanban'ların bir kısmı): tarayıcı
//     'dragstart' ve bırakılan yerde 'drop' üretir; arada fare olayı (mouseup, click) gelmez.
//     native: true ile kaydedilir (oynatma tarayıcının sürükleme olaylarını kullanır).
//   - Fareyle sürükleme (kaydırıcı, harita, çoğu sıralama kütüphanesi): sayfa mousedown /
//     mousemove / mouseup'ı kendisi izler. Fare basılıyken DRAG_MIN_PX'ten fazla kayıp yeni bir
//     metin seçilmeden bırakılırsa sürüklemedir; ardından gelen 'click' yok sayılır.
// Kaydedilen: tutulan element (target, selector: sürükleme BAŞLARKEN, sayfa henüz değişmeden),
// bırakılan yerin elementi ve o elementin içindeki nokta (to: { target?, selector, x, y }), fare
// ne kadar kaydı (dx, dy; CSS piksel). Bırakılan yer tutulan elementin kendisi, içi ya da onu
// içeren bir kutuysa (kaydırıcının izi, aynı listede sıra değiştirmek) to yoktur: oynatma kayıttaki
// mesafeyi (dx, dy) kullanır. Aksiyonun öncesi sürüklemenin başladığı andaki ekrandır.
// Form alanlarında (metin seçmek, textarea'yı büyütmek) ve kaydırma çubuğunda sürükleme yoktur;
// seçili metni sürüklemek de sayılmaz (bırakılan alana yazılan değer 'input' olarak gelir).
const DRAG_MIN_PX = 8;
let dragStart = null;    // fareyle sürükleme başladı: dragStartOf'un döndürdüğü (eşik aşıldığı an)
let nativeDrag = null;   // HTML5 sürükleme sürüyor: dragStartOf'un döndürdüğü
let dragGesture = false; // bu hareket sürükleme olarak kaydedildi: ardından gelen 'click'i yok say

document.addEventListener('mousemove', onDragMove, true);
document.addEventListener('dragstart', onDragStart, true);
document.addEventListener('drop', onDrop, true);
document.addEventListener('dragend', () => { nativeDrag = null; }, true); // bırakılmadan bitti (Esc, boş yer)

// Basılan yerdeki tutulabilecek element; form alanı, kaydırma çubuğu ve sayfanın boş yeri (body) null
function dragSource(event) {
  const el = event.target;
  if (!(el instanceof Element) || el === document.body || el === document.documentElement) return null;
  if (isFormField(el) || el.isContentEditable || onScrollbar(el, event)) return null;
  return el.closest(INTERACTIVE) || el;
}

// Fare kutunun kaydırma çubuğunda mı? (clientWidth / clientHeight çubuğu içermez)
function onScrollbar(el, event) {
  if (el === document.documentElement) return event.clientX >= el.clientWidth || event.clientY >= el.clientHeight;
  const scrollable = el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth;
  return scrollable && (event.offsetX >= el.clientWidth || event.offsetY >= el.clientHeight);
}

// Sürüklemenin başladığı an: tutulan element ve o anki ekran (aksiyonun öncesi)
function dragStartOf(el, { x, y }) {
  const visible = interactableElements();
  return {
    el, x, y, screen: countElements(visible), selector: cssSelector(el), fields: locatorFields(el, visible), name: dragName(el),
    ...(el.matches(INTERACTIVE) && { target: targetOf(el, visible) }),
  };
}

function dragName(el) {
  return shortText(visibleText(el) || el.tagName.toLowerCase());
}

function onDragMove(event) {
  if (!event.isTrusted || !pointerDown?.el || dragStart || nativeDrag || !(event.buttons & 1)) return;
  if (Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) <= DRAG_MIN_PX) return;
  dragStart = dragStartOf(pointerDown.el, pointerDown);
}

function finishPointerDrag(event) {
  const start = dragStart;
  dragStart = null;
  dragGesture = true;
  const under = document.elementsFromPoint(event.clientX, event.clientY).find((el) => el !== start.el && !start.el.contains(el));
  sendDrag(start, under, event.clientX, event.clientY, false);
}

function onDragStart(event) {
  if (!event.isTrusted) return;
  dragStart = null; // tarayıcının sürüklemesi: bu hareket fareyle sürükleme olarak da kaydedilmesin
  const el = event.target instanceof Element ? event.target : null; // seçili metin sürükleniyorsa metin düğümü
  nativeDrag = el && !isFormField(el) ? dragStartOf(el, pointerDown ?? { x: event.clientX, y: event.clientY }) : null;
  if (pointerDown) pointerDown.el = null;
}

function onDrop(event) {
  if (!event.isTrusted || !nativeDrag) return;
  const start = nativeDrag;
  nativeDrag = null;
  sendDrag(start, event.target instanceof Element ? event.target : null, event.clientX, event.clientY, true);
}

// under: bırakılan noktadaki element. Etkileşimli bir elementin içiyse o element bırakılan yerdir.
function sendDrag(start, under, x, y, native) {
  let drop = under?.closest(INTERACTIVE) || under;
  if (!drop || drop === document.body || drop === document.documentElement || drop.contains(start.el) || start.el.contains(drop)) drop = null;
  const dx = Math.round(x - start.x);
  const dy = Math.round(y - start.y);
  let to = null;
  if (drop) {
    const box = drop.getBoundingClientRect();
    to = {
      selector: cssSelector(drop), ...locatorFields(drop), x: Math.round(x - box.left), y: Math.round(y - box.top),
      ...(drop.matches(INTERACTIVE) && { target: targetOf(drop) }),
    };
  }
  const signed = (n) => (n > 0 ? `+${n}` : String(n));
  send({
    type: 'drag', ...(start.target && { target: start.target }), selector: start.selector, ...start.fields, to, dx, dy, ...(native && { native: true }),
    label: `Drag ${start.name} ` + (drop ? `→ ${dragName(drop)}` : `(${signed(dx)}, ${signed(dy)})`),
  }, start.screen);
}

// PANO: kopyala, kes, yapıştır. Klavyeden, sağ tık menüsünden ya da Chrome menüsünden
// yapılsa da aynı olay gelir; bu yüzden Ctrl+C/X/V tuş olarak kaydedilmez (bkz. commandKey).
// Kopyalanan / yapıştırılan metin ve sayfanın işlemi engelleyip engellemediği (blocked)
// kaydedilir: sitenin kopyalama ya da yapıştırma iznini test etmek için. Sayfa olayı bizden
// SONRA işler (capture phase); engelleyip engellemediği olay bitince (setTimeout) okunur.
// Engellemek, preventDefault() demektir: sayfa kopyalamayı tamamen durdurmuş ya da panoya
// kendi içeriğini koymuş olabilir. Yapıştırmada alanın yeni değeri ayrıca 'input' ile gelir.
function onClipboard(event) {
  if (!event.isTrusted) return;
  const operation = event.type; // copy | cut | paste
  const focused = document.activeElement;
  const field = isTextField(focused) || focused?.isContentEditable ? focused : null;
  const selection = selectionOf(field && isTextField(field) ? field : document.body);
  const text = operation === 'paste' ? maskedText(field, event.clipboardData?.getData('text/plain') ?? '') : selection?.text ?? '';
  const el = field ?? selection?.el ?? null;
  const visible = interactableElements();
  const screen = countElements(visible);
  const verb = { copy: 'Copy', cut: 'Cut', paste: 'Paste' }[operation];
  setTimeout(() => send({
    type: 'clipboard', operation, text, blocked: event.defaultPrevented,
    selector: el && el !== document.body ? cssSelector(el) : null,
    ...(el && el !== document.body && locatorFields(el, visible)),
    ...(field && isFormField(field) && { target: targetOf(field, visible) }),
    label: text ? `${verb} "${shortText(text)}"` : `${verb} (boş)`,
  }, screen));
}

// SAĞ TIK MENÜSÜ: farenin sağ tuşu 'click' üretmez; klavyedeki menü tuşu ve Shift+F10 da
// aynı 'contextmenu' olayını tetikler (bu yüzden tuş olarak kaydedilmezler, bkz. commandKey).
// Sayfa olayı engellediyse (blocked) tarayıcının menüsü yerine kendi menüsünü açmıştır;
// engelleyip engellemediği olay bitince okunur (bkz. onClipboard).
function onContextMenu(event) {
  if (!event.isTrusted) return;
  const el = event.target.closest(INTERACTIVE) || event.target;
  const visible = interactableElements();
  const screen = countElements(visible);
  const action = {
    type: 'contextmenu', selector: cssSelector(el), ...locatorFields(el, visible),
    label: 'Right click ' + ((isFormField(el) ? fieldName(el) : visibleText(el)) || el.tagName.toLowerCase()),
    ...(el.matches(INTERACTIVE) && { target: targetOf(el, visible) }),
  };
  setTimeout(() => send({ ...action, blocked: event.defaultPrevented }, screen));
}

function isTextField(el) {
  return el?.tagName === 'TEXTAREA' || (el?.tagName === 'INPUT' && ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(el.type));
}

function maskedText(el, text) {
  return text && el?.type === 'password' && MASK_PASSWORDS ? '******' : text;
}

function shortText(text) {
  const oneLine = String(text).replace(/\s+/g, ' ').trim();
  return oneLine.length > 30 ? oneLine.slice(0, 30) + '…' : oneLine;
}

// ODAK (Tab): Tab tuşu kaydedilmez (tekrar oynatırken sayfadaki sıraya bağlı kalırdı); odağın
// Tab ile gittiği element 'focus' aksiyonu olarak kaydedilir. Odak çoğu zaman ekranı
// değiştirmez (formda alandan alana geçmek); background yalnızca state'i değiştiren odak
// aksiyonlarını tutar (bkz. background.js > observeScreen). Bazı sayfalarda ise odak element
// gösterir: "içeriğe atla" linki, odaklanınca açılan menü. Aksiyon anının ekranı Tab'a
// basıldığı andır: odak taşındıktan sonra ekran zaten değişmiş olabilir.
let tabPress = null; // { time, screen }: Tab'a basıldığı an ve o anki ekran

function onFocusIn(event) {
  if (!event.isTrusted) return;
  const el = event.target;
  // Alana odaklanıldığı andaki değer "son kaydedilen" sayılır: alan değişmeden bir tuşa
  // basılır ya da odak çıkarsa (aşağıda) boş bir "Fill" kaydedilmez.
  if (isFormField(el) || el.isContentEditable) lastRecordedValue.set(el, fieldValue(el));
  if (!tabPress || Date.now() - tabPress.time > 500) return;
  const { screen } = tabPress;
  tabPress = null;
  const visible = interactableElements();
  send({
    type: 'focus', selector: cssSelector(el), ...locatorFields(el, visible),
    label: 'Focus ' + ((isFormField(el) ? fieldName(el) : visibleText(el)) || el.tagName.toLowerCase()),
    ...(el.matches(INTERACTIVE) && { target: targetOf(el, visible) }),
  }, screen);
}

// Düzenlenebilir alanlarda (contenteditable: zengin metin editörleri) 'change' olayı yoktur;
// değer, odak alandan çıkınca değiştiyse kaydedilir. Odak yalnızca alanın kendisine gelir,
// içindeki paragraflara değil; event.target her zaman alanın kendisidir.
function onFocusOut(event) {
  if (event.isTrusted && event.target.isContentEditable) recordValue(event.target);
  typingSince = null; // yazma bitti (değer değişmediyse aksiyon gönderilmemiş olabilir)
}

function onKeyDown(event) {
  if (!event.isTrusted || event.isComposing) return;
  const el = event.target;
  if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
    tabPress = { time: Date.now(), screen: countElements(interactableElements()) };
    return;
  }
  if (event.key === 'Enter' && el.tagName === 'INPUT' && isFormField(el)) return recordEnter(el);

  const key = commandKey(event, el);
  const inField = isFormField(el) || el.isContentEditable;
  const selecting = isSelectionKey(event);
  const scrolling = !inField && isScrollKey(event);
  if (!key && !selecting) return;
  // Alana yazılmış ama 'change'i henüz gelmemiş değer önce kaydedilir. Ör. arama kutusuna
  // yazıp ok tuşuyla öneri seçmek: "Fill Search → Press ArrowDown".
  if (inField) recordValue(el);
  const visible = interactableElements();
  const page = el === document.body || el === document.documentElement; // odakta bir element yok
  const action = key && {
    type: 'key', key, count: 1, label: 'Press ' + key,
    ...(page ? { selector: null } : { target: targetOf(el, visible), selector: cssSelector(el), ...locatorFields(el, visible) }),
  };
  if (selecting || scrolling) return deferKey(event, action, countElements(visible), el);
  send(action, countElements(visible));
}

// TUŞUN ETKİSİNE GÖRE KARAR: bazı tuşların tarayıcıda varsayılan bir işi vardır: Shift+oklar
// ve Ctrl+A metin seçer; Space, PageDown, oklar sayfayı kaydırır. Tuşun ne yaptığı ancak olay
// bittikten sonra bilinir; karar KEY_DECISION_MS sonra verilir:
//   - sayfa olayı engellediyse (preventDefault) tuşu sayfa kullanmıştır -> 'key'
//   - seçili metin değiştiyse -> 'select' (alan dışında Ctrl+A: tüm sayfa metni saklanmasın
//     diye 'key'); art arda genişletilen seçim tek aksiyondur
//   - sayfa kaydıysa -> hiçbiri: kaydırma zaten 'scroll' olarak kaydedilir
//   - hiçbiri olmadıysa -> 'key' (sayfa tuşu engellemeden kullanmış olabilir)
// O arada başka bir aksiyon gönderilirse ya da parmak izi istenirse önce bu tuşun kararı
// verilir ki sıra bozulmasın (bkz. send).
const KEY_DECISION_MS = 100;
const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
let pendingKey = null; // { event, action, screen, el, selection, scrolled, timer }

function deferKey(event, action, screen, el) {
  finishPendingKey();
  pendingKey = { event, action, screen, el, selection: selectionOf(el)?.text ?? '', scrolled: false,
    timer: setTimeout(finishPendingKey, KEY_DECISION_MS) };
}

function finishPendingKey() {
  const pending = pendingKey;
  if (!pending) return;
  pendingKey = null;
  clearTimeout(pending.timer);
  const { event, action, screen, el } = pending;
  if (event.defaultPrevented) return action && send(action, screen);
  const selection = selectionOf(el);
  if (selection && selection.text !== pending.selection) {
    const selectAll = event.key.toLowerCase() === 'a' && !(isFormField(el) || el.isContentEditable);
    if (selectAll) return action && send(action, screen);
    return sendSelection(selection, screen, lastSentTime === lastSelectTime ? lastSentTime : null);
  }
  if (!pending.scrolled && action) send(action, screen);
}

// Shift + yön tuşu (seçimi genişletir) ya da Ctrl/Cmd+A (tümünü seçer).
function isSelectionKey(event) {
  if (event.altKey) return false;
  return (event.shiftKey && NAV_KEYS.has(event.key)) || ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'a');
}

// Sayfayı kaydırabilen tuşlar (Ctrl/Alt/Cmd olmadan).
function isScrollKey(event) {
  if (event.ctrlKey || event.altKey || event.metaKey) return false;
  return event.key === ' ' || (!event.shiftKey && NAV_KEYS.has(event.key));
}

function recordEnter(el) {
  // Enter'a basıldığında tarayıcı önce 'keydown', sonra 'change' üretir.
  // Kayıttaki sıra "önce yaz, sonra Enter" olsun diye değeri burada kaydediyoruz.
  recordValue(el);
  const visible = interactableElements();
  send({ type: 'enter', target: targetOf(el, visible), selector: cssSelector(el), ...locatorFields(el, visible), label: 'Submit ' + fieldName(el) }, countElements(visible));
}

// TUŞ AKSİYONU: metin değil, komut olan tuşlar kaydedilir. Bir alana yazılan metin harf harf
// kaydedilmez; alanın değeri 'input' aksiyonuyla kaydedilir (tekrar oynatırken gerekirse harf
// harf yazılır). Kaydedilenin adı Playwright'ın press() biçimindedir: "Escape", "Control+S".
//   - Form alanı ya da düzenlenebilir alan dışında: her tuş (Escape, oklar, Delete, "/", "c"...).
//     Yalnızca butonda/linkte Enter ve Space hariç: tarayıcı onları 'click' olarak üretir.
//   - Alanın içinde: Escape, tek satırlı metin alanında ArrowUp/ArrowDown (öneri seçmek) ve
//     Ctrl/Alt/Cmd kısayolları (Ctrl+Enter...). İmleç ve düzenleme tuşları (oklar, Home,
//     Backspace, Ctrl+Z...) hariç: alanın değerini değiştirirler, o da 'input' ile kaydedilir.
//   - Hiçbir yerde: Tab (yalnızca odağı taşır), tek başına Ctrl/Shift..., kopyala/kes/yapıştır
//     ve menü tuşu (kendi olayları kaydeder) ve tarayıcının kendi kısayolları (aşağıda).
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'OS', 'Dead', 'Unidentified', 'Process']);
const CARET_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Backspace', 'Delete']);
const FIELD_EDITING = new Set(['ctrl+a', 'ctrl+z', 'ctrl+y', 'ctrl+shift+z']);
// Kendi olayı olan kısayollar: kopyala / kes / yapıştır 'clipboard' (bkz. onClipboard), menü
// tuşu ve Shift+F10 'contextmenu' (bkz. onContextMenu) aksiyonu kaydeder.
const EVENT_SHORTCUTS = new Set(['ctrl+c', 'ctrl+x', 'ctrl+v', 'ctrl+shift+v', 'ctrl+insert', 'shift+insert', 'shift+delete', 'contextmenu', 'shift+f10']);
const ACTIVATABLE = 'button, a[href], summary, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"]';

// Tarayıcının kendi kısayolları: sayfada bir şey yapmazlar ya da etkilerini başka bir aksiyon
// kaydeder (yakınlaştırma -> zoom, yenileme -> reload, geri/ileri -> history). Ctrl ile Cmd
// (Mac) aynı sayılır. Yazım: küçük harf, "ctrl+shift+i" gibi (bkz. commandKey).
const BROWSER_SHORTCUTS = new Set([
  'ctrl++', 'ctrl+=', 'ctrl+-', 'ctrl+0', 'ctrl+shift++', 'ctrl+shift+_',                  // yakınlaştırma
  'f5', 'ctrl+r', 'ctrl+f5', 'shift+f5', 'ctrl+shift+r', 'browserrefresh',                // yenileme
  'alt+arrowleft', 'alt+arrowright', 'ctrl+[', 'ctrl+]', 'browserback', 'browserforward', // geri / ileri
  'ctrl+f', 'ctrl+g', 'ctrl+shift+g', 'f3',                                               // sayfada bul
  'ctrl+l', 'alt+d', 'f6', 'alt+f', 'alt+e', 'alt+home', 'ctrl+t', 'ctrl+n', 'ctrl+w',    // adres çubuğu, menü, sekme
  'ctrl+tab', 'ctrl+shift+tab', 'ctrl+p', 'ctrl+d', 'ctrl+h', 'ctrl+j', 'ctrl+u',
  'f11', 'f12', 'ctrl+shift+i', 'ctrl+shift+j', 'ctrl+shift+c',                           // tam ekran, DevTools
]);

// Kaydedilecek tuşun adı ya da kaydedilmeyecekse null.
function commandKey(event, el) {
  if (MODIFIER_KEYS.has(event.key) || event.key === 'Tab') return null;
  // AltGr (Türkçe klavyede @, €, {) Windows'ta Ctrl+Alt gibi görünür ama yazıdır, kısayol değil.
  const altGraph = event.getModifierState('AltGraph');
  const ctrl = event.ctrlKey && !altGraph;
  const alt = event.altKey && !altGraph;
  const meta = event.metaKey;
  const name = event.key === ' ' ? 'Space' : event.key;
  const shortcut = [(ctrl || meta) && 'ctrl', alt && 'alt', event.shiftKey && 'shift', name.toLowerCase()].filter(Boolean).join('+');
  if (BROWSER_SHORTCUTS.has(shortcut) || EVENT_SHORTCUTS.has(shortcut)) return null;

  const modified = ctrl || alt || meta;
  if (isFormField(el) || el.isContentEditable) {
    const suggestion = (name === 'ArrowUp' || name === 'ArrowDown') && !modified && isSingleLineText(el);
    if (name !== 'Escape' && !suggestion && (!modified || CARET_KEYS.has(name) || FIELD_EDITING.has(shortcut))) return null;
  } else if ((name === 'Enter' || name === 'Space') && !modified && el.matches(ACTIVATABLE)) {
    return null;
  }
  // Shift tek karakterde zaten karakterin içindedir ("?", "A"); diğerlerinde yazılır ("Shift+ArrowDown").
  const shift = event.shiftKey && (modified || name.length > 1);
  return [ctrl && 'Control', meta && 'Meta', alt && 'Alt', shift && 'Shift', name].filter(Boolean).join('+');
}

function isSingleLineText(el) {
  return el.tagName === 'INPUT' && ['text', 'search', 'email', 'url', 'tel'].includes(el.type);
}

// State yalnızca ekranda görünen elementlerden oluştuğu için kaydırma da bir aksiyondur.
// 'scroll' olayı kaydırma boyunca onlarca kez gelir; 'scrollend' ise hareket bitince bir
// kez gelir. Kaydırmanın vardığı konum kaydedilir: tekrar oynatırken scrollTo(x, y).
// Not: Kaydırma olaylarını tarayıcı ürettiği için sayfanın kendi kaydırmaları da (ör. bir
// link sayfayı başa kaydırdığında) isTrusted=true gelir ve kaydedilir. Konum mutlak
// olduğu için bu, tekrar oynatmada zararsızdır.
// Kaydırma hareketinin ilk 'scroll' olayında ekranın edge set'i alınır. İlk olay konum
// değiştikten sonra gelir (tekerlek ve kaydırma çubuğunu tarayıcının compositor'ı sayfadan
// bağımsız kaydırır; 'wheel' olayı bile kaymış sayfada gelir): bu ekran kaydırmanın öncesi
// değildir. Background onu yalnızca açık kalmış önceki aksiyonun sonrası olarak kullanır;
// kaydırmanın öncesi background'da bilinen son ekrandır (bkz. background.js > waitBefore).
function onScroll(event) {
  if (!event.isTrusted) return;
  if (pendingKey) pendingKey.scrolled = true; // tuş sayfayı kaydırdı (bkz. finishPendingKey)
  if (scrollStartScreen.has(event.target)) return;
  scrollStartScreen.set(event.target, countElements(interactableElements()));
}

function onScrollEnd(event) {
  if (!event.isTrusted) return;
  const box = event.target; // sayfanın kendisi kaydırıldıysa document, değilse kaydırılan kutu
  const screenBefore = scrollStartScreen.get(box);
  scrollStartScreen.delete(box);
  const page = box === document;
  const x = Math.round(page ? scrollX : box.scrollLeft);
  const y = Math.round(page ? scrollY : box.scrollTop);

  const previous = lastScrollPosition.get(box) ?? { x: 0, y: 0 };
  if (x === previous.x && y === previous.y) return; // net bir kaydırma yok
  lastScrollPosition.set(box, { x, y });

  const direction = y !== previous.y ? (y > previous.y ? 'down' : 'up') : (x > previous.x ? 'right' : 'left');
  // selector null = sayfanın kendisi kaydırıldı (window.scrollTo); değilse kaydırılan kutu.
  send({ type: 'scroll', selector: page ? null : cssSelector(box), ...(!page && locatorFields(box)), x, y, label: 'Scroll ' + direction }, screenBefore);
}

// PENCERE BOYUTU: state yalnızca ekrana sığan elementlerden oluştuğu için sayfanın görünen
// alanı (viewport, CSS piksel) da state'i değiştirir: pencereyi sürüklemek, yan paneli ya da
// DevTools'u açmak, tam ekrana geçmek. Boyut değişimi 'resize' aksiyonu olarak kaydedilir ve
// varılan viewport saklanır: tekrar oynatırken aynı boyut kurulur. Tarayıcı yakınlaştırması
// da CSS piksel boyutunu değiştirir ve aynı olayı tetikler; onu background 'zoom' olarak
// kaydeder. İkisini devicePixelRatio ayırır: yakınlaştırma onu da değiştirir, pencereyi
// büyütmek değiştirmez.
// Sürükleme boyunca olay her karede gelir. Hareketin ilk olayı hemen gönderilir (aksiyon,
// sonraki aksiyonlardan önce açılsın); sonrakiler birleşir, boyut RESIZE_SEND_MS boyunca
// değişmeyince son boyut gönderilir. Background açık 'resize' aksiyonunu günceller.
const RESIZE_SEND_MS = 200;
let lastViewport = currentViewport(); // en son bildirilen boyut (sayfa yüklenince alınan ya da son 'resize')
let resizeTimer = null;               // null değilse: boyut değişiyor, son boyut henüz gönderilmedi

function onResize() {
  reportScreenWhenSettled(); // boyut değişirken sayfa durulmuş sayılmaz
  const viewport = currentViewport();
  if (viewport.devicePixelRatio !== lastViewport.devicePixelRatio) {
    lastViewport = viewport; // yakınlaştırma (bkz. background.js > onZoom)
    return;
  }
  if (resizeTimer) clearTimeout(resizeTimer);
  else sendResize();
  resizeTimer = setTimeout(finishPendingResize, RESIZE_SEND_MS);
}

// Bitmemiş boyut değişimi önce gitsin (sıra): başka bir aksiyon gönderilirken ya da parmak izi
// istenirken de çağrılır.
function finishPendingResize() {
  if (!resizeTimer) return;
  clearTimeout(resizeTimer);
  resizeTimer = null;
  sendResize();
}

// Ekran null: olay geldiğinde düzen zaten değişmiştir. Aksiyonun öncesi background'daki son
// state'tir; o an açık bir aksiyon varsa ikisinin etkisi ayrılamaz (yakınlaştırmadaki gibi).
function sendResize() {
  const viewport = currentViewport();
  if (viewport.width === lastViewport.width && viewport.height === lastViewport.height) return;
  lastViewport = viewport;
  send({ type: 'resize', selector: null, viewport, label: 'Resize' }, null);
}

function recordValue(el) {
  const realValue = fieldValue(el);
  if (lastRecordedValue.get(el) === realValue) return;
  lastRecordedValue.set(el, realValue);

  const value = el.type === 'password' && MASK_PASSWORDS ? '******' : realValue;
  const verb = el.tagName === 'SELECT' ? 'Select' : el.type === 'checkbox' || el.type === 'radio' ? 'Check' : 'Fill';
  const visible = interactableElements();
  send({ type: 'input', target: targetOf(el, visible), selector: cssSelector(el), ...locatorFields(el, visible), value, label: verb + ' ' + fieldName(el) }, countElements(visible));
}

function fieldValue(el) {
  if (el.type === 'checkbox' || el.type === 'radio') return el.checked;
  return el.isContentEditable ? el.innerText : el.value;
}

// extra: mesaja eklenen, aksiyonda saklanmayan bilgi (ör. select > replaces).
// viewport: gönderildiği andaki sayfa boyutu. Açık bir yakınlaştırma aksiyonu bu mesajla
// kapanırsa background onu varılan boyut olarak saklar.
// typingSince: bu aksiyondan önce yazmaya başlanan an (bkz. onBeforeInput); aksiyondan önceki
// bekleme o anda biter.
function send(action, screen, extra = {}) {
  finishPendingKey(); // kararı bekleyen tuş önce gitsin (sıra)
  finishPendingResize(); // bitmemiş boyut değişimi de
  action.url = location.href;
  action.time = lastSentTime = Date.now();
  if (LOG_STATE) logState(action);
  message({ type: 'ACTION', action, screen, viewport: currentViewport(), ...(typingSince && { typingSince }), ...extra });
  typingSince = null;
  reportScreenWhenSettled();
}

// Background ACTION ve SCREEN'e, bu sekmenin ekranı aksiyonsuz da izleyip izlemeyeceği ve
// fareyle üzerine gelmeyi kaydedip kaydetmeyeceğiyle cevap verir ({ monitor, hover }; bkz. setWatch).
function message(msg) {
  try {
    chrome.runtime.sendMessage(msg).then((response) => {
      if (response && 'monitor' in response) setWatch(response);
    }, () => { });
  } catch {
    // Eklenti yeniden yüklendiyse bu eski script'in bağlantısı kopar. Sayfa yenilenince düzelir.
  }
}


// -----------------------------------------------------------------------------
// 2) PARMAK İZİ (FINGERPRINT)
// -----------------------------------------------------------------------------
// "Bu sayfa daha önce kaydettiğimiz bir state mi?" sorusunu cevaplamak için
// background.js bu bilgiyi ister. Parmak izinin tanımı fingerprint.js'tedir.
// Algoritmanın detayı: docs/03-state-eslestirme.md
// scroll: sayfanın kaydırma konumu. State'e girmez; background ilk node'u (graph'ın
// başlangıcı) kaydırılmış bir sayfada oluşturmadan önce kullanıcıya sormak için kullanır.

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'GET_FINGERPRINT') {
    finishPendingKey(); // kararı bekleyen tuş bu edge'e girsin
    finishPendingResize(); // bitmemiş boyut değişimi de
    sendResponse({ ...fingerprint(), scroll: { x: Math.round(scrollX), y: Math.round(scrollY) } });
  }
  if (message.type === 'MONITOR') setWatch(message);
  if (message.type === 'REPLAY') {
    replayRequest(message).then(sendResponse, (error) => sendResponse({ error: error.message }));
    return true; // cevap asenkron
  }
});



// -----------------------------------------------------------------------------
// 3) AKSİYONUN SONRASI
// -----------------------------------------------------------------------------
// Background her aksiyonu "state'i değiştirdi mi?" diye işaretler: hemen önceki state ile
// aksiyondan sonraki state karşılaştırılır (bkz. background.js > observeScreen). Sonraki
// state'i buradan, sayfa durulunca bildiririz (SCREEN). Durulmak: SETTLE_QUIET_MS boyunca DOM
// değişmemesi ve animasyon bitmemesi; sürekli değişen sayfada en fazla SETTLE_MAX_MS beklenir
// (süreler fingerprint.js'te; runner da aynı süreleri bekler).
// Bildirim her aksiyondan sonra ve aksiyonu background'ın yakaladığı değişikliklerden sonra
// yapılır: sayfa yüklenmesi (adres çubuğu, yenile, link), geri/ileri ve yakınlaştırma
// (sayfanın boyutu değişir). Kayıt sekmesi olmayan sekmelerin bildirimini background yok sayar.
// Bildirim sayfanın boyutunu da taşır: açık bir yakınlaştırma aksiyonu bununla kapanırsa
// background onu varılan boyut olarak saklar.
let settleTimers = null; // { quiet, max }: null değilse sayfanın durulması bekleniyor
const settleObserver = new MutationObserver(restartQuietTimer);
let typingSince = null;  // yazmaya başlanan an; yazma aksiyonu gönderilene kadar (bkz. onBeforeInput)
let watchOnly = false;   // bekleyen bildirim yalnızca izlemeden geldi, aksiyon yok (bkz. onWatchedChange)
let lastReported = null; // en son bildirilen ekran (JSON)
let hoverTrigger = null; // bekleyen bildirimdeki değişimi başlatmış olabilecek, farenin üzerindeki element
let pointer = { x: -1, y: -1, time: 0 }; // farenin son konumu ve hareket ettiği an (bkz. onMouseMove)

addEventListener('popstate', reportScreenWhenSettled);
addEventListener('resize', onResize); // pencere boyutu ya da yakınlaştırma (bkz. onResize)
addEventListener('pageshow', (event) => event.persisted && reportScreenWhenSettled()); // geri/ileri önbellekten dönüş
document.addEventListener('transitionend', restartQuietTimer, true);
document.addEventListener('animationend', restartQuietTimer, true);
document.addEventListener('beforeinput', onBeforeInput, true);
reportScreenWhenSettled(); // sayfa yüklendi

// Yazmaya başlanınca sayfa durulmuş sayılır: yazının etkisi önceki aksiyona (ör. Tab ile odak)
// karışmasın, yazmanın öncesi bu an olsun. Capture phase: sayfa henüz tepki vermemiştir.
// Yazma aksiyonu ise alan değişip odak çıkınca gönderilir (bkz. recordValue). O zamana kadar
// yazmaya başlanan an tutulur: aksiyondan önceki bekleme o anda biter ve yazarken ekranda
// olanlar kendiliğinden değişim sayılmaz (bkz. onWatchedChange).
function onBeforeInput(event) {
  if (!event.isTrusted) return;
  if (settleTimers) reportScreen();
  typingSince ??= Date.now();
}

function reportScreenWhenSettled() {
  watchOnly = false;
  hoverTrigger = null;
  stopSettle();
  settleTimers = { quiet: setTimeout(reportScreen, SETTLE_QUIET_MS), max: setTimeout(reportScreen, SETTLE_MAX_MS) };
  settleObserver.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
}

function restartQuietTimer() {
  if (!settleTimers) return;
  clearTimeout(settleTimers.quiet);
  settleTimers.quiet = setTimeout(reportScreen, SETTLE_QUIET_MS);
}

function stopSettle() {
  if (!settleTimers) return;
  clearTimeout(settleTimers.quiet);
  clearTimeout(settleTimers.max);
  settleTimers = null;
  settleObserver.disconnect();
}

// Yalnızca izlemeden gelen bildirim (watchOnly) ekran değişmediyse gönderilmez. Değiştiyse ve
// fare hâlâ değişimi başlatan elementin üzerindeyse değişim bir 'hover' aksiyonudur.
function reportScreen() {
  stopSettle();
  const screen = countElements(interactableElements());
  const key = JSON.stringify(screen);
  if (watchOnly && key === lastReported) return;
  if (watchOnly && hoverTrigger?.isConnected && hoverTrigger.matches(':hover')) return sendHover(hoverTrigger);
  lastReported = key;
  message({ type: 'SCREEN', screen, viewport: currentViewport() });
}

// EKRANI İZLEMEK (Ayarlar > Beklemeleri kaydet ya da Üzerine gelme): açıkken kayıt sekmesinde
// ekran aksiyonsuz da izlenir. DOM değişince sayfanın durulması beklenir; ekran (edge set)
// değiştiyse bildirilir. Background böylece bir beklemenin ekranı değiştirip değiştirmediğini
// bilir (ör. oturum zaman aşımı; bkz. background.js > BEKLEMELER). Hangi sekmenin kayıt sekmesi
// olduğunu ve ayarı background bildirir: MONITOR mesajı ya da ACTION / SCREEN'in cevabı. Sürekli
// değişen sayfada parmak izi en fazla SETTLE_MAX_MS'de bir alınır.
const watchObserver = new MutationObserver(onWatchedChange);
let monitoring = false;
let hoverRecording = false; // Ayarlar > Üzerine gelme (fare)

function setWatch({ monitor, hover }) {
  hoverRecording = Boolean(hover);
  if (monitor === monitoring) return;
  monitoring = monitor;
  if (monitor) watchObserver.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  else watchObserver.disconnect();
}

// Durulma zaten bekleniyorsa (aksiyondan sonra) ya da kullanıcı yazıyorsa bir şey yapılmaz.
// Fare az önce hareket ettiyse değişimi o başlatmış olabilir (JS ile açılan menü): imlecin
// altındaki element olası tetikleyicidir. Fare kıpırdamazken gelen değişim kendiliğindendir.
function onWatchedChange() {
  if (settleTimers || typingSince !== null) return;
  reportScreenWhenSettled();
  watchOnly = true;
  if (hoverRecording && Date.now() - pointer.time < HOVER_WINDOW_MS) hoverTarget(document.elementFromPoint(pointer.x, pointer.y));
}

// FAREYLE ÜZERİNE GELME (Ayarlar > Üzerine gelme, varsayılan kapalı): bazı menüler ve kartlar
// fare üzerine gelince açılır; tıklama yoktur ama ekrana yeni elementler gelir. İki yol var:
//   - CSS :hover ile açılan menü DOM'u değiştirmez, izleme onu göremez. Fare etkileşimli bir
//     elementin üzerine gelince sayfanın durulması beklenir ve ekrana bakılır (onMouseOver).
//   - JavaScript ile açılan menü DOM'u değiştirir; değişim fare hareketinden en fazla
//     HOVER_WINDOW_MS sonra başladıysa imlecin altındaki element tetikleyicidir (onWatchedChange).
// Ekran değiştiyse ve fare hâlâ o elementin üzerindeyse 'hover' aksiyonu gönderilir (reportScreen).
// Background, Tab odağındaki gibi yalnızca state'i değiştiren üzerine gelmeyi tutar.
const HOVER_WINDOW_MS = 1000;
document.addEventListener('mousemove', notePointer, true);
document.addEventListener('mouseout', notePointer, true);
document.addEventListener('mouseover', onMouseOver, true);

// Farenin konumu. Tarayıcı elementten çıkma / girme olaylarını (mouseout, mouseleave,
// mouseover, mouseenter) mousemove'dan ÖNCE gönderir; sayfanın mouseenter'da açtığı menü
// izlemeye mousemove'dan önce düşer. Bu yüzden konum sınır olaylarında da güncellenir (capture,
// sayfanın kodundan önce). Sayfa düzeni değişince tarayıcı imleç yerinde dururken de fare olayı
// üretir; konum değişmediyse hareket sayılmaz (kendiliğinden değişim fareye mal edilmesin).
function notePointer(event) {
  if (!event.isTrusted || (event.clientX === pointer.x && event.clientY === pointer.y)) return;
  pointer = { x: event.clientX, y: event.clientY, time: Date.now() };
}

function onMouseOver(event) {
  notePointer(event);
  if (!hoverRecording || !event.isTrusted || settleTimers || typingSince !== null) return;
  const el = event.target.closest(INTERACTIVE);
  if (!el) return;
  reportScreenWhenSettled();
  watchOnly = true;
  hoverTarget(el);
}

function hoverTarget(el) {
  hoverTrigger = el && el !== document.body && el !== document.documentElement ? el : null;
}

// Aksiyonun ekranı (öncesi), son bildirilen ekrandır. Ekranın kendisi sonra, sayfa durulunca
// bildirilir; background aksiyonu onunla kapatır.
function sendHover(el) {
  const before = lastReported && JSON.parse(lastReported);
  send({
    type: 'hover', selector: cssSelector(el), ...locatorFields(el),
    label: 'Hover ' + ((isFormField(el) ? fieldName(el) : visibleText(el)) || el.tagName.toLowerCase()),
    ...(el.matches(INTERACTIVE) && { target: targetOf(el) }),
  }, before);
}


// -----------------------------------------------------------------------------
// PANELDE OYNATMA (sidepanel/replay.js)
// -----------------------------------------------------------------------------
// Panel aksiyonları kullanıcının kendi tarayıcısında tekrar oynatırken sayfayla ilgili işleri
// buraya sorar. Fare ve klavye olaylarını panel DevTools protokolüyle (chrome.debugger) kendisi
// gönderir: gerçek kullanıcı olayı gibidir (isTrusted). Element runner'daki kuralla aranır:
// aksiyonun locator'ları öncelik sırasıyla, ilk tekil eşleşen (fingerprint.js > resolveLocators).
// İlk locator tutmayıp başkası bulduysa cevapta fallback (adıma yazılacak uyarı) olur; bulunamazsa
// { missing, tried } (denenenler). Oynatma sürerken bu sayfanın gönderdiği aksiyonları background
// kaydetmez.
//   settled : sayfa durulunca parmak izi
//   locate  : elementin tıklanacak noktası (ekran dışındaysa önce kaydırılır), noktada başka
//             bir katman var mı, türü; vurgu istenirse element o süre boyunca çerçevelenir.
//             hidden: element ekranda yoksa gizli checkbox / radio da kabul edilir (bkz.
//             hiddenToggle); cevap { hidden: true, kind: 'check', checked }, nokta yoktur.
//             Element kullanıcının oynatmada gösterdiği noktayla bulunduysa (point locator'ı) nokta
//             odur, elementin ortası değil; sayfa kaydırılmaz
//   candidates / mark / adopt : element bulunamayınca panelin sorusu (ADAYLAR)
//   pickPoint : kullanıcı sayfada tıklanacak yeri gösterir (NOKTA GÖSTERME); { x, y } | { cancelled }
//   toggle  : gizli checkbox / radio'yu sayfanın içinden tıkla (el.click()); { checked }
//   focus   : elemente odaklan; select ise içeriğini seç (yazılacak metin eskisinin yerine geçer)
//   choose  : açılır listede değeri seç
//   scroll  : sayfayı ya da kutuyu kayıttaki konuma kaydır
//   select  : kayıttaki metin seçimini kur (fingerprint.js > selectRecordedText); { selected }
//   point   : sürüklemenin bırakılacağı nokta: elementin içinde kayıttaki konum (x, y; kutuya
//             sığdırılır). Kaydırılmaz (tutulan element yerinden oynamasın); ekranda değilse missing
//   clipboardWatch / clipboardSeen : kopyala / kes kısayolundan önce izlemeye başla / sonra ne oldu
//             (fingerprint.js > PANO); { operation, blocked } ya da null
//   paste   : odaktaki elemente kayıttaki metinle 'paste' olayı (fingerprint.js > firePaste); { blocked }
async function replayRequest({ op, target, selector, locators, preferred, label, profile, id, highlight, select, value, x, y, text, start, end, hidden, cancel }) {
  if (op === 'settled') {
    await settled();
    return fingerprint();
  }
  if (op === 'clipboardWatch') return { watching: watchClipboard() };
  if (op === 'clipboardSeen') return { seen: clipboardSeen() };
  if (op === 'paste') return firePaste(document.activeElement, text);
  if (op === 'candidates') return { candidates: findCandidates({ target, selector, locators, preferred, label }, profile) };
  if (op === 'mark') return markCandidate(replayCandidates[id] ?? null);
  if (op === 'adopt') {
    const el = replayCandidates[id];
    if (!el?.isConnected) return { missing: true };
    markCandidate(null);
    return locatorFields(el); // fingerprint.js: seçilen elementin bütün locator'ları ve tarifi
  }
  if (op === 'pickPoint') return pickPoint(Boolean(cancel));
  if (op === 'scroll') {
    const box = selector ? document.querySelector(selector) : window;
    if (!box) return { missing: true };
    box.scrollTo({ left: x, top: y, behavior: 'instant' });
    return {};
  }
  if (op === 'toggle') {
    const box = hiddenToggle(target, selector);
    if (!box) return { missing: true };
    box.click(); // sayfanın kendi kodunun yaptığı gibi: 'click', 'input' ve 'change' olayları gider
    return { checked: box.checked };
  }
  const found = resolveLocators({ target, selector, locators, preferred, label }); // fingerprint.js
  if (!found.el) {
    const box = op === 'locate' && hidden ? hiddenToggle(target, selector) : null;
    return box ? { hidden: true, kind: 'check', checked: box.checked } : { missing: true, tried: found.tried };
  }
  const { el } = found;
  const fallback = found.note; // ilk locator tutmadı, başkasıyla bulundu: panel adıma uyarı yazar
  if (op === 'locate') {
    const kind = el.tagName === 'SELECT' ? 'select' : el.type === 'checkbox' || el.type === 'radio' ? 'check' : 'fill';
    // Kullanıcının gösterdiği nokta: tıklama tam oraya (kaydırılmaz, nokta görünen alana göredir)
    if (found.point) return { ...found.point, covered: false, fallback, kind, checked: Boolean(el.checked) };
    if (!clickPoint(el)) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    if (highlight) await flash(el, highlight);
    const point = clickPoint(el);
    if (!point) return { missing: true };
    // Noktada başka bir katman (açılan menü, modal) varsa tıklama elemente ulaşmaz.
    const hit = document.elementFromPoint(point.x, point.y);
    return { ...point, covered: !(hit && el.contains(hit)), fallback, kind, checked: Boolean(el.checked) };
  }
  if (op === 'focus') {
    el.focus();
    if (select && typeof el.select === 'function') el.select();
    else if (select && el.isContentEditable) getSelection().selectAllChildren(el);
    return { fallback };
  }
  if (op === 'choose') {
    el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { fallback };
  }
  if (op === 'select') return { selected: selectRecordedText(el, { text, start, end }), fallback };
  if (op === 'point') {
    const box = el.getBoundingClientRect();
    const within = (at, size) => Math.min(Math.max(at ?? size / 2, 0), Math.max(size - 1, 0));
    const point = { x: box.left + within(x, box.width), y: box.top + within(y, box.height) };
    if (point.x < 0 || point.y < 0 || point.x >= innerWidth || point.y >= innerHeight) return { missing: true };
    return { ...point, fallback };
  }
  return { error: `Bilinmeyen istek: ${op}` };
}

// Element locator'larla bulunur: fingerprint.js > resolveLocators (runner da aynısını kullanır).

// ADAYLAR (hiçbir locator elementi bulamadı, panel kullanıcıya soruyor; plan > C). Adaylar
// fingerprint.js > locatorCandidates'ten gelir; elementleri burada sırayla saklanır: panel bir adayın
// üzerine gelince çerçevelenir ('mark'), seçilince elementin locator'ları yeniden çıkarılır ('adopt').
// Panele giden: [{ id, label, score, reasons }]; id bu listedeki sıra.
let replayCandidates = [];

function findCandidates(ref, profile) {
  const found = locatorCandidates(ref, profile);
  replayCandidates = found.map((c) => c.el);
  return found.map((c, id) => ({ id, label: candidateLabel(c.el), score: c.score, reasons: c.reasons })); // candidateLabel: fingerprint.js
}

// NOKTA GÖSTERME (sorunun "Ekranda göster" seçeneği; önerilmez): sayfanın üstüne saydam bir katman
// konur, kullanıcının tıklaması sayfaya ulaşmaz, yalnızca noktayı verir ({ x, y }, görünen alana göre
// CSS pikseli). Esc ya da panelden vazgeçme (cancel): { cancelled: true }. Aynı anda tek katman olur.
let pointPicker = null; // { layer, resolve }

function pickPoint(cancel) {
  if (pointPicker) finishPick({ cancelled: true });
  if (cancel) return { cancelled: true };
  const layer = document.createElement('div');
  layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(37,99,235,.08);';
  const hint = document.createElement('div');
  hint.textContent = 'Tıklanacak yere tıklayın (Esc: vazgeç)';
  hint.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);padding:6px 12px;border-radius:6px;'
    + 'background:#1e293b;color:#fff;font:13px/1.4 system-ui,sans-serif;pointer-events:none;';
  layer.append(hint);
  // Basma, bırakma ve tıklama sayfaya gitmez (katmanın hedefi katmandır; yukarı da kabarmaz).
  const swallow = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick', 'contextmenu']) layer.addEventListener(type, swallow);
  layer.addEventListener('click', (event) => {
    swallow(event);
    finishPick({ x: event.clientX, y: event.clientY });
  });
  document.documentElement.append(layer);
  return new Promise((resolve) => { pointPicker = { layer, resolve }; });
}

function finishPick(result) {
  const picker = pointPicker;
  pointPicker = null;
  picker?.layer.remove();
  picker?.resolve(result);
}

document.addEventListener('keydown', (event) => {
  if (pointPicker && event.key === 'Escape') finishPick({ cancelled: true });
}, true);

// Adayın sayfada çerçevesi (el null: kaldır). Kaydırılmaz: ekranın dışındaysa çerçeve görünmez.
// Çerçeve tıklamayı almaz; soru cevaplanınca kaldırılır (ekran görüntüsüne girmesin).
let candidateFrame = null;

function markCandidate(el) {
  candidateFrame?.remove();
  candidateFrame = null;
  if (!el?.isConnected) return {};
  const r = el.getBoundingClientRect();
  candidateFrame = document.createElement('div');
  candidateFrame.style.cssText = `position:fixed;left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px;`
    + 'box-sizing:border-box;border:3px solid #2563eb;border-radius:6px;box-shadow:0 0 0 4px rgba(37,99,235,.3);'
    + 'z-index:2147483647;pointer-events:none;';
  document.documentElement.append(candidateFrame);
  return {};
}

// isDrawn (element çizilmiş mi) fingerprint.js > LOCATOR'LAR'dadır.

// GİZLİ CHECKBOX / RADIO: bazı siteler bir menünün ya da arama kutusunun açık / kapalı durumunu
// ekranda hiç görünmeyen (display:none) bir checkbox'ta tutar (ör. Material for MkDocs: #__search,
// #__drawer). Checkbox'ı ya kullanıcının tıkladığı label ya da sitenin kendi kodu (arama kutusu
// odaklanınca el.click()) değiştirir; tarayıcı bu 'change' olayını gerçek sayar, kayıt da
// kaydeder (hedefin index'i null: element o an tıklanabilir değildi). Fare böyle bir elemente
// ulaşamaz. Oynatma onu yalnızca kayıtta da tıklanamayan (index null) ve şu an da çizilmemiş bir
// checkbox / radio ise kabul eder; görünen bir checkbox her zaman fareyle tıklanır.
function hiddenToggle(target, selector) {
  if (target?.index || !selector) return null;
  let el = null;
  try {
    el = document.querySelector(selector);
  } catch {
    return null;
  }
  if (!el || !(el.type === 'checkbox' || el.type === 'radio') || isDrawn(el)) return null;
  return el;
}

// Elementin ekranda kalan ilk parçasının ortası (fingerprint.js > isClickableOnScreen gibi).
function clickPoint(el) {
  for (const rect of el.getClientRects()) {
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, innerWidth);
    const bottom = Math.min(rect.bottom, innerHeight);
    if (left < right && top < bottom) return { x: (left + right) / 2, y: (top + bottom) / 2 };
  }
  return null;
}

// Oynatılacak elementi kısa süre çerçeveler (kullanıcı takip edebilsin). Çerçeve tıklamayı
// almaz (pointer-events: none) ve aksiyondan önce kaldırılır.
function flash(el, ms) {
  const r = el.getBoundingClientRect();
  const box = document.createElement('div');
  box.style.cssText = `position:fixed;left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px;`
    + 'box-sizing:border-box;border:3px solid #f59e0b;border-radius:6px;box-shadow:0 0 0 4px rgba(245,158,11,.3);'
    + 'z-index:2147483647;pointer-events:none;';
  document.documentElement.append(box);
  return new Promise((resolve) => setTimeout(() => { box.remove(); resolve(); }, ms));
}


// -----------------------------------------------------------------------------
// 4) KONSOL LOGU (LOG_STATE)
// -----------------------------------------------------------------------------
// Aksiyonun yapıldığı ANDAKİ sayfa state'ini yazar. Tıklama capture phase'de
// yakalandığı için bu, aksiyonun etkisinden ÖNCEKİ state'tir. Kaydırmada ise
// kaydırma bittikten SONRAKİ state'tir. Ayarlarda kapatılan aksiyon ve türler de
// yazılır; filtreyi background uygular.

function logState(action) {
  const locators = [];
  for (const el of interactableElements()) {
    // Form alanlarında visibleText() alanın değerini (şifre dahil) döndürebilir; fieldName() döndürmez.
    const label = isFormField(el) ? fieldName(el) : visibleText(el);
    const types = INTERACTABLE_TYPES.filter((t) => el.matches(t.selector)).map((t) => t.selector).join(' ');
    locators.push({ key: elementKey(el), types, label, locator: cssSelector(el) });
  }

  console.group(`[Graph Recorder] ${action.type}: ${action.label}`);
  console.log('Aksiyon:', action);
  console.log('State:', fingerprint());
  console.table(locators);
  console.groupEnd();
}


// -----------------------------------------------------------------------------
// YARDIMCILAR
// -----------------------------------------------------------------------------

// cssSelector (elementi tekil bulan CSS selector) fingerprint.js > LOCATOR'LAR'dadır: locator
// listesi de onu kullanır.

// Form alanının insan tarafından okunabilir adı: "Username", "Password"...
function fieldName(el) {
  // Adaylar sırayla denenir, boşluktan ibaret olan atlanır: yalnızca ikon (svg) içeren gizli bir
  // label'ın metni "\n  \n" olabilir; o zaman ad boş kalırdı ("Check ").
  const names = [el.getAttribute('aria-label'), el.labels?.[0]?.innerText, el.placeholder, el.name, el.id, el.type];
  const name = names.map((n) => (n ?? '').replace(/\s+/g, ' ').trim()).find(Boolean) ?? 'field';
  return name.slice(0, 30);
}
