# Uçtan uca testler

Eklenti gerçek bir Chromium'a yüklenir, yerel test sayfalarında kayıt yapılır, panel ve background mesajlarla sürülür; gerekirse dışa aktarılan model runner'da oynatılır. Her test kendi sayfalarını kendi sunucusunda açar (yalnızca `saucedemo-return` gerçek siteye gider).

## Kurulum

Ayrı bir kurulum yoktur: testler Playwright'ı ve Chromium'u runner'ın kurulu paketinden alır ([runner/README.md](../runner/README.md)).

```
cd runner
npm install
npx playwright install chromium
```

## Çalıştırma

```
node tests/e2e/run-all.js              # hepsi (yaklaşık 10 dakika)
node tests/e2e/run-all.js --offline    # internet isteyenler hariç
node tests/e2e/run-all.js graphs scenarios
node tests/e2e/graphs.test.js --headed # tek test, pencere görünür
```

Her test kontrollerini `PASS` / `FAIL` satırlarıyla yazar, sorun varsa çıkış kodu 0 değildir; çıkış kodu 3 "atlandı" demektir (ör. planlayıcı kurulu değil). `run-all.js` her testin çıktısını `tests/out/<ad>.log`'a, testlerin ürettiği dosyaları (dışa aktarılan model, senaryo, rapor) `tests/out/<ad>/`'ye yazar; bu klasör repoya girmez.

## Testler

| Test | Ne dener |
|---|---|
| `viewport` | Node'da görünen alan, pencere boyutu (`resize`) ve yakınlaştırma aksiyonları, dışa aktarımda görünen alan |
| `wait` | Beklemeleri kaydetme: Ayarlar, aksiyonlar arası bekleme, alt sınır, ekranı değiştiren bekleme (oturum zaman aşımı), runner'da oynatma |
| `hover` | Fareyle üzerine gelme: varsayılan kapalı, CSS ve JS menüleri, runner'da oynatma |
| `multiclick` | Çoklu tıklama: Ayarlar (varsayılan açık, Tıkla'ya bağlı kutu), çift / üçlü / beşli tıklamanın tek aksiyon olması, metne çift tıklamanın yine metin seçimi olması, ayar kapalıyken ayrı tıklamalar, Bot kutusu (bekleyende ve edge'de, geri al, GraphWalker JSON'unda `bot`), panelde ve runner'da oynatma (`dblclick` ve tıklama sayacı; beşli tıklama bot ile) |
| `select-replay` | Metin seçme ve pano: sayfadaki metne çift tıklayarak ve alanda Shift+okla seçimin kaydı, Ctrl+C / Ctrl+V (`clipboard`: kopyala, yapıştır, sayfanın engellediği yapıştırma); panelde ve runner'da seçimin geri kurulması, kopyalama, yapıştırılan metnin alana yazılması, engellenen yapıştırmanın yine engellenmesi (sayfa her birinde buton gösterir), uyarı çıkmaması |
| `generated-ids` | Üretilmiş id'ler (GitHub gibi): her açılışta yeniden üretilen React `useId` (`_r_…_`, `_R_…_`) ve UUID'li id'lerin parmak izine, aksiyon hedefine ve selector'a girmemesi (`button:Hesap`, `a`); sayfa yeni id'lerle açılınca panelde ve runner'da başlangıç ekranının uyması ve hedefin bulunması |
| `hidden-check` | Gizli checkbox (Material for MkDocs gibi): arama kutusu odaklanınca sitenin kodunun işaretlediği ve label'ın işaretlediği görünmeyen checkbox'ların `input` olarak kaydı (`index` `null`, ikonlu gizli label'a rağmen ad boş değil: `Check __search`), panelde ve runner'da oynatma: kayıttaki durumda değilse sayfanın içinden tıklanması ve uyarı, kayıttaki durumdaysa (site kapattı, label işaretledi) işlem ve uyarı olmaması |
| `drag` | Sürükle-bırak: HTML5 sürükleme (draggable kart → kutu, `native`), fareyle sürükleme (kaydırıcı: bırakılan yer yok, mesafe; etiket → çöp kutusu: bırakılan element), sürüklemenin `click`'inin kaydedilmemesi, etiketler, panelde ve runner'da oynatma (sayfa doğru bırakılınca buton gösterir) |
| `tabs` | Yeni sekmede ve başka sitede devam: sekme sorusu, sekme aksiyonları, runner'da çok sekme |
| `compare` | "Aynı node mu?" kartındaki görsel karşılaştırma |
| `zoom-replay` | Yakınlaştırma ve pencere boyutunun runner'da aynı ekranı kurması |
| `scenario-run` | Elle senaryo, indirme / yükleme, runner'da çoklu koşu, JSON / HTML / JUnit raporları, bozuk modelde atlanan adımlar |
| `replay` | Panelde oynatma: şifre, başlangıç uyarısı, geçen ve kalan koşu, durdurma (`--zoom=1.5` ile yakınlaştırmada) |
| `replay-start` | Senaryonun başlangıç node'u, runner'ın reddi, oynatmanın görünen alanı kayıttakine getirmesi (`--small-screen` ile pencere büyüyemezken) |
| `scenario-replay` | Senaryonun kendi graph'ından oynatma: ana graph değişince kopyanın oynatılması, oynatma kartında fark ve "Ana graph'tan yenile", `startReplay`'e verilen senaryo bilgisi |
| `site-data` | Oynatmadan önce temizlik ([docs/08](../docs/08-site-verileri.md)): penceredeki siteler ve veri türleri, varsayılan seçimsiz, site kutusu (hepsi / yarım), Vazgeç'in kaydetmemesi, temizlemeden oynatınca başlangıcın tutmaması, kısmi temizlikte kalan verinin başlangıcı bozması, "localStorage ve sessionStorage"ın ikisini birden silmesi, tam temizlikte oynatmanın geçmesi, seçimin senaryoda saklanması, seçilmeyen sitenin verisine dokunulmaması |
| `filter` | Aksiyon filtresi: bekleyen ve edge listelerinde türleri gizleme, korunan sıra numaraları, ayrı filtreler, otomatik beklemenin ayrı türü, hatırlama |
| `buffer` | Bekleyen aksiyonları silme: uyarı, bayat liste, karar beklerken kilit, runner ve panelde oynatma |
| `dom-tree` | Ekrandaki elementler kartı ([docs/01](../docs/01-mimari.md#ekrandaki-elementler-dom-ağacı)): yalnızca ekranda görünenler (gizli, 1 px, taşma dışı, ekran dışı atılır), sarmalayıcıların katlanması, satırın üzerine gelince sayfada çerçeve (sayfanın DOM izleyicisine görünmeden), kayda dokunmama, node oluşturulurken çerçevenin kalkması, aksiyondan ve kaydırmadan sonra yenilenme, kapatılan dalın kapalı kalması, okunamayan sayfa; satıra sağ tık menüsünden tıklama, çift tıklama ve bot ile çoklu tıklamanın sayfada yapılıp kaydedilmesi, kayıt başka sekmedeyken menünün kapalı olması; tıklamanın gerçek fare gibi noktadaki en üstteki elemente gitmesi (sarmalayıcı satırda içindeki link, çift tıklamada ilk tıklamayla yenilenen butona ikinci tıklama, bot'ta ikisi de ilkine), saydam açılır listenin altındaki yazıda seçeneklerin menüde gösterilmesi, seçimin sayfada yapılıp `input` olarak kaydedilmesi |
| `scrolled-start` | Kaydırılmış başlangıç: sayfa en üstte değilken ilk node'un oluşmaması, panelin uyarısı (konum, elle kaydırma, hata), Vazgeç ve "Yine de oluştur", sonraki node'ların kaydırılmış sayfada sorusuz oluşması, en üstteki sayfada uyarı çıkmaması |
| `shortcuts` | "Node oluştur" kısayolu: Chrome'un Alt+N'i ataması, butonun ipucu, kısayolun node oluşturması, başka pencerenin kısayolunun yok sayılması, buton kilitliyken nedeninin söylenmesi (gerçek tuş basışı denenmez; panelin dinleyicisi çağrılır) |
| `return-to-start` | "Başlangıç node'una dön": adres, boyutu oynatmanın kurması, gezinmenin kayda girmesi, yönlendirme, okunamayan sayfa |
| `saucedemo-return` | Gerçek saucedemo'da istemci tarafı yönlendirmenin söylenmesi (internet ister) |
| `graphs` | Birden fazla graph: otomatik ad, geçiş onayı, sekme sorusu, yeniden adlandırma, yedek ve yükleme, silme, eski kaydın taşınması |
| `planner` | GraphWalker ile üretim (kurulu sürümle, Java ya da Rust): tüm edge'ler (çıkmaz node'da birden fazla koşu), tüm node'lar, bir node'a ulaş, aynı tohum aynı koşular, runner'da oynatma. Planlayıcı kurulu olmalı (`runner\install-planner.cmd`); değilse atlanır |
| `planner-cli` | Komut satırı planlayıcısı (`runner/plan.js`) bulunan her GraphWalker sürümüyle (Java: kurulumun jar'ı ya da `GRAPHWALKER_JAR`; Rust: `GRAPHWALKER_BIN` ya da kurulumun `graphwalker.exe`'si): tüm edge'ler, aynı tohum aynı koşular, tüm node'lar, bir node'a ulaş, senaryoda sürüm, tohum 0'ın reddi. Hiçbiri yoksa atlanır |
| `planner-unit` | Planlayıcının birim testi (tarayıcısız, GraphWalker çalıştırmadan): Java / Rust komutu, `--version` ve çıkmaz node çıktılarının okunması, tohum, ayarın seçimi, runner'ın Rust yolunu (`currentElementId`) okuması |
| `scenario-graphs` | Senaryo graph'ları: kopya ana graph'ın tamamı, "Yeni senaryo"nun kendi sekmesini açması ve koşunun orada kurulması, sekmeler ve listeyle eşlik, salt okunur detay, "Ana graph'ta göster", "Kullanan senaryolar" (koşuların kullandığı kısım), senaryo görünümünde kayıt ve sonradan kaydedilenlerin notu, değişiklik uyarısı ve yenileme |
| `scenarios` | Senaryo listesi: önce "Yeni senaryo", kendiliğinden kayıt, seçim ve hatırlama, yürünemeyen senaryo, silme, yedekte senaryolar |
| `monitors` | Monitör menüsü ([docs/07](../docs/07-monitorler.md)): tür kartları, node / edge / tüm model monitörü, graph'ta sağ tık menüsü, form yardımcıları, graph'ta hale, GraphWalker JSON'una yazılma ve runner'ın okuması, graph başına saklama, yedekle geri yükleme, sahipsizlik, senaryo görünümü, kalıcılık |
| `monitor-run` | Monitörlerin kontrolü ([docs/07](../docs/07-monitorler.md#oynatmada-kontrol)): kuralları bozan sayfalarda panelde oynatma, ışık listesi (yeşil / kırmızı, adım izi, ekran görüntüsü), aksiyon tabanlı Input Validation, edge'in aksiyonuna bağlı monitörler, bozulma anındaki görüntülü uyarılar, "Bu ekranda şimdi kontrol et" |
| `monitor-unit` | Monitör yardımcılarının birim testi (tarayıcısız): parametre doğrulama, ağır desen uyarısı, otomatik ad ve özet cümlesi, aksiyon eşleştirme (bekleme: aynı aksiyon edge'de iki kez olunca da kaymaz), storage verisinin normalize edilmesi, görüntü eşleme (`findImage`), hata yeri (kutunun görüntüdeki yeri, görüntünün gösterdiği alan), ekrana bakmayan monitörlerin kararı (yakalanan hatanın okunması, yok sayma deseni, aksiyon sürelerinin toplanması, süre kararı, uyarının yerine yazılan aksiyon) |
| `monitor-locate` | Hata yeri ([docs/07](../docs/07-monitorler.md#hata-yeri-bozulan-elementin-işaretlenmesi)): monitör bozulunca bozulan elementin bulunması (her türde; değer sızmaz, taşmanın ve görünen alanın dışı, bölünmüş metin, harf katlama), uyarıda saklanması ve ekran görüntüsünde işaretlenmesi. Kutunun doğruluğu görüntüden sınanır (kutunun içi elementin rengi): oynatmada, kaydırılmış sayfada, %150 ve dokunmatik yakınlaştırmada, görüntü ölçülen alandan kısa gelince. Küçük resimler, pencere (yan panel genişliğinde de), element listesi, eski uyarılar. Canlı sayfada işaret: oynatmada bozulan elementlerin sayfada kırmızı çerçeveyle (monitörün adı) gösterilmesi, görüntü monitörünün işaretlenmemesi, taşma dışındakinin atlanması, kaydırınca elementi izlemesi; çerçevenin uyarı görüntülerine girmemesi |
| `monitor-js-timeout` | Ekrana bakmayan monitörler ([docs/07](../docs/07-monitorler.md#ekrana-bakmayan-monitörler-javascript-error-ve-action-timeout)): JavaScript Error (tıklamada ve yazarken atılan hata, yakalanmayan Promise reddi, son aksiyondan sonra gelen hata; oynatmadan önceki, eklentinin kendi dünyasındaki ve desene uyan hata sayılmaz) ve Action Timeout (takılan aksiyon, yeşil sonuçta en uzun aksiyon ve toplam; yavaş oynatmada vurgu ve aralar sayılmaz; yarıda kalan adım ve varılamayan ekran). Uyarıda aksiyonun elementi (tıklanan düğme, adı değişse de; kutunun doğruluğu görüntüden) ve uyarının yeri (bozulma otomatik beklemede fark edilse de ilgili aksiyon), form metinleri ve doğrulama, "şimdi kontrol et"in bu monitörleri atlaması |
| `monitor-wait` | Bekleme aksiyonuna bağlı monitörler ve "olmamalı" kuralı ([docs/07](../docs/07-monitorler.md#bekleme-aksiyonuna-monitör)): "Bekleyiniz" mesajı çıkan sayfada ekranı değiştiren bekleme, bekleme bitince metin / görüntü yok (ya da var) kontrolü, hızlı ve yavaş sayfa, bekleme süresi değişince bağ |
| `monitor-expect` | Expected Text ve Expected Image monitörleri ([docs/07](../docs/07-monitorler.md#monitör-türleri)): node'a bağlı metin ve görüntü beklentileri, formdan PNG yükleme ve "Ekrandan seç" ile fareyle kesme, "Bu ekranda şimdi kontrol et", oynatmada yeşil / kırmızı ve uyarı görüntüsü, 2× parçanın ölçekle bulunması, dışa aktarımda görüntü |
| `monitor-scenario` | Senaryoya özel monitörler ([docs/07](../docs/07-monitorler.md#senaryoya-özel-monitörler)): aynı edge'den geçen iki senaryo, genel kurallar (salt okunur, `Genel` etiketli) ve senaryonun kendi monitörleri, formda senaryo adı ve kopyadan node listesi, sağ tık ve detay alt bölümü, oynatmada `Genel` / `Senaryo` satırları ve uyarı, "şimdi kontrol et", "Senaryo indir" dosyasında yuvalar ve "Yükle…" ile monitörlerin yeni senaryoya gelmesi, yedekle geri yükleme, senaryo / graph silinince temizlik |

## Yeni test

`tests/e2e/<ad>.test.js` olarak ekleyin; `run-all.js` kendiliğinden bulur. Ortak ortam `env.js`'tedir (`REPO`, `EXT`, `CHROME`, `outDir(ad)`, `skipCleanup(panel)`). Panelde oynatan test "Koşuyu oynat"tan sonra açılan temizlik penceresini `skipCleanup(panel)` ile geçer (**Temizlemeden oynat**). Mevcut testlerdeki desen: yerel `http` sunucusu, `chromium.launchPersistentContext` ile eklentiyi yükleme, panel sayfasını sekmede açıp `chrome.runtime.sendMessage` ile background'a mesaj gönderme, storage'dan state okuma (`graph:<aktif id>`).
