# AGENTS.md — WhoKiller (yapay zekâ ajanları için proje rehberi)

Bu dosya, bu depoda çalışan kodlama ajanları (Claude Code, Codex vb.) içindir: projenin ne olduğu, nasıl
çalıştırılıp test edildiği, oyun kurallarının nerede ve nasıl uygulandığı, değişiklik yaparken uyulacak
kurallar. İnsanlar için ayrıntılı anlatım `README.md`'de. Kural sayıları `src/config.js`'te tutulur; bu
dosyadaki sayılar oradaki varsayılanlardır — değiştirirsen ikisini birlikte güncelle.

## 1. Proje özeti

WhoKiller, tarayıcıda oynanan 3B bir göz kırpma ("wink murder") oyunudur: **Katil · Polis · Vatandaş**.
Herkes yuvarlak bir masada oturur, fareyle / dokunmatikle etrafına bakar. Katil vatandaşlara göz kırparak
onları öldürür, polis katili işaret yaparken yakalamaya çalışır. Çok oyunculu (oda kodu / açık oda listesi),
eksik oyuncular bot olur. Arayüz Türkçe ve İngilizce.

- Sunucu: Node.js ≥ 18, bağımlılıksız HTTP + kendi yazdığımız WebSocket sunucusu (`src/ws.js`). Derleme adımı yok.
- İstemci: düz ES modülleri (`public/`), 3B için yalnızca `three` (npm bağımlılığı, sunucudan `/vendor/three/` ile servis edilir; yoksa CDN).
- Tek bağımlılık `three`. Yeni bağımlılık eklemeden önce gerçekten gerekli mi düşün.
- Dil: kod tanımlayıcıları İngilizce (`killer`, `police`, `citizen`), **yorumlar ve README Türkçe**. Bu düzeni koru.

## 2. Komutlar

```bash
npm install            # ya da npm ci (Render'da build komutu: npm ci)
npm start              # node server.js — PORT ortam değişkeni (varsayılan 3000), 0.0.0.0'da dinler
npm test               # node --test: birim (test/game.test.js) + uçtan uca (test/e2e.test.js) — hepsi geçmeli
npm run sim            # bot-bot denge simülasyonu (node test/simulate.js [oyunSayısı] [zorluk])
```

Dağıtım: Render Web Service, Build `npm ci`, Start `npm start`, Health check `/healthz`, branch `main`.
Ücretsiz planda uygulama uyuyabilir; odalar bellekte tutulur (yeniden başlayınca kaybolur).

## 3. Dosya yapısı

```
server.js            başlatıcı (PORT, LAN adreslerini yazar)
src/app.js           HTTP statik dosya + /healthz + WebSocket; MIME listesi burada
src/ws.js            bağımlılıksız WebSocket (RFC 6455, yalnızca metin)
src/rooms.js         odalar/lobi: açık-özel oda, liste yayını, oda ömrü, kurucu, hazır sistemi, çıkarma, mesaj yönlendirme
src/game.js          SAF oyun mantığı (ağ/zamanlayıcı yok; update(dt) ile ilerler, emit(msg, to) ile bildirir)
src/bots.js          bot beyni (yalnızca bakış üzerinden oynar; rolleri bilmez, tahmin eder)
src/config.js        tüm kural sayıları (DEFAULTS), zorluklar (DIFFICULTY), oda ayarları (ROOMS)
src/util.js          açı matematiği, tohumlu rastgelelik, bot isimleri/cinsiyetleri, isim temizleme
public/index.html    arayüz iskeleti (ana ekran: sekmeler quick/create/join, lobi, HUD, rol kartı, menü, oyun sonu, nasıl oynanır)
public/main.js       istemci: ağ, arayüz, girdi (fare/dokunmatik/joystick/klavye), oyun döngüsü
public/scene.js      Three.js sahnesi, karakterler (cinsiyete göre saç/makyaj), işaret animasyonları, efektler
public/layout.js     ekrandaki yuvarlak masa düzeni + sunucu düzeniyle bakış eşlemesi (GazeMap)
public/i18n.js       arayüz metinleri (tr, en) — iki dil AYNI anahtarlara sahip olmalı (test denetler)
public/style.css     stiller (renk değişkenleri :root'ta)
public/howto/        "Nasıl oynanır" görselleri: <adım>-<dil>.webp (oyundan ekran görüntüleri)
public/llms.txt      yapay zekâ araçları için oyun özeti (/llms.txt; kural sayıları config ile uyumlu olmalı, test denetler)
test/                game.test.js (kurallar), e2e.test.js (gerçek sunucu + WebSocket), simulate.js (denge)
```

## 4. Oyun kuralları (sunucu yetkilidir: `src/game.js`)

İstemci hiçbir kuralı kendi başına uygulamaz; yalnızca gösterir. Sunucu her oyuncuya yalnızca görmesi
gerekeni gönderir (rol, işaret, savunmasızlık gizli bilgilerdir).

**Roller ve sayılar**
- Her 4 oyuncuya en fazla 1 katil ve 1 polis (`maxRoleCount`), kalanı vatandaş; 4–10 oyuncu, eksikler bot.
- Katiller birbirini, polisler birbirini bilir; vatandaş kimseyi bilmez. Takım arkadaşına işaret/suçlama yapılamaz.
- Oyun başında herkes rolünü `revealSeconds` (5 sn) görür; bu sürede eylem yok.

**Bakış**
- Her oyuncunun bakışı `[yaw, pitch]`; insanlar `gaze` mesajıyla gönderir, sunucu 0,1 sn'de bir herkese yayınlar (`g`).
- "Birinin yüzüne bakmak": bakış o kişiye `focusDeg` (13°) içinde (yakındakilerde kafa boyu kadar geniş).
- "Katile bakıyor" (tanık): bakış katile `witnessAngleDeg` (28°) içinde.

**Katilin işareti (`wink`)**
- Katil hedefe nişan almış olmalı (`aimToleranceDeg` 22°), iki işaret arası `winkCooldown` (6 sn).
- İşareti GÖRENLER (signal mesajı alanlar): o anda katile bakanlardan **yalnızca hedef ve polisler**, artı
  ölü seyirciler. Katile bakan diğer vatandaşlar ve diğer katiller görmez.
- Hedef vatandaş katile bakıyorsa "fark etti" sayılır (`noticed`): insan `noticeSeconds` (10 sn) içinde
  "Ben öldüm" demezse yine elenir; bot birkaç sn sonra ölür. Fark etmeyen ölmez. Polis işaretten ölmez.
- **Savunmasız hedef**: göz teması gerekmez, işaret anında öldürür (`died` reason `ambush`).

**Bakma kuralı / savunmasızlık (yalnızca vatandaşlar)**
- Vatandaş son `lookWindowSec` (10 sn) içinde toplam en az `lookNeedSec` (2 sn) birinin yüzüne bakmadıysa
  **savunmasız** olur; yeniden yeterince bakınca kurtulur. Oyunun ilk 10 sn'sinde kimse savunmasız olmaz.
- Bilgi yalnızca o vatandaşa ve canlı katillere gider (`vuln` {id, on}). Polis ve diğer vatandaşlar bilmez.
- İstemci: savunmasız oyuncunun ekranı kırmızı-mor yanıp söner ve ara ara titrer (`body.vuln`); katilin
  ekranında savunmasız vatandaşın başında kırmızı nişan (`Avatar.vulnMark`), odak etiketi "savunmasız".
- Rol devriyle katil olan vatandaşın savunmasızlığı kalkar; yeni katil o anki savunmasızları öğrenir.

**Polis**
- Hedefe bakıp suçlar (`accuse`); iki suçlama arası `accuseCooldown` (2 sn). Her polisin `policeLives`
  (varsayılan 2, lobide 1–3) yanlış suçlama hakkı. Yanlış suçlama hak götürür ve polisi herkese ifşa eder.
- Doğru suçlanan katil oyundan çıkar.

**Bitiş**
- Tüm katiller yakalandı → polis (ve vatandaşlar) kazanır (`caught`).
- Katilin süresi `killerTimeLimit` (300 sn, rol kartından sonra) doldu → polis kazanır (`timeUp`).
  Son `countdownSeconds` (60 sn) herkese geri sayım (`countdown` bir kez gönderilir, istemci sayar).
- Tüm vatandaşlar öldü (`allDead`) ya da hakkı olan polis kalmadı (`policeOut`) → katil kazanır.
- Oyundan çıkan (menü, bağlantı kopması, kurucu çıkarması) duyurulur; son katil / hakkı olan son polis ise
  rolü işaret almamış rastgele bir vatandaşa geçer (`transferRole`). Devralacak yoksa oyun biter.
- Ölenler seyirci olur ve herkesin rolünü görür (`spectatorsSeeRoles`).

## 5. Odalar (`src/rooms.js`)

- Hızlı oyun: tek kişilik, botlara karşı, listelenmez, kodla katılınamaz, Esc ile gerçekten duraklar.
- Oda kur: herkese açık (ana ekranda listelenir) ya da özel (yalnızca kod / davet linki). Kurucu lobide değiştirebilir.
- Hazır sistemi: kurucu dışındaki herkes "Hazırım" demeden başlatılamaz; oyun ayarı değişince hazırlar sıfırlanır
  (görünürlük değişikliği sıfırlamaz).
- Kurucu oyuncu çıkarabilir (`kick`): lobide ve oyunda. Kurucu çıkarsa kuruculuk sıradakine geçer.
- Oda ömrü `ROOMS.lifetimeMin` (60 dk), `warnMin` (5 dk) kala uyarı; oyun sürüyorsa oyun bitip
  `overGraceSec` sonra kapanır. Sunucuda en fazla `maxRooms` (50) oda. Boş oda hemen silinir.
- **Yeniden bağlanma**: `welcome` bir oturum anahtarı (`token`) verir; istemci onu `sessionStorage`'da tutar ve
  her bağlantıda `resume` gönderir. Odadaki oyuncunun bağlantısı koparsa (`goOffline`) koltuğu
  `reconnectGraceSec` (45 sn) tutulur (`client.offline`, bağlantı yerine `OFFLINE` taklidi), süre dolunca
  odadan çıkar. Geri dönen aynı `client` nesnesine bağlanır (`bind`); eski bağlantı hâlâ açıksa kapatılır ve
  kapanışı yok sayılır. Lobideyse lobi, oyundaysa `Game.resumePayload` (start + `resume` durumu) gönderilir.
  Kopan oyuncu "Hazırım" beklemesini bloke etmez; tek kişilik oyun kopunca duraklar.
- Kopma tespiti: `pingSec` (10 sn) ping, `deadAfterSec` (25 sn) sessizlik. IP başına `maxConnPerIp` (4)
  bağlantı, `maxRoomsPerIp` (1) oda; IP, `TRUST_PROXY`/`RENDER` varken X-Forwarded-For'dan (src/app.js).
- **Aynı ağ (IP)**: `maxConnPerIp` (12) bağlantı, `maxRoomsPerIp` (1) oda, `maxSoloPerIp` (2) hızlı oyun (ayrı sayılır).
  `rooms` mesajındaki `network`: istemcinin IP'sinden kurulmuş odalar (`networkList`; özelse `code` YOK, yalnızca
  `ref` = `room.netRef`). `joinReq` {ref}: aynı IP'den, herkese açıksa doğrudan girer, özelse `room.requests`'e
  eklenir (lobi mesajında `requests`), kurucu `joinReply` {id, ok} ile cevaplar; istek sahibine `joinPending` /
  `joinDenied`. Oyun başlayınca / oda kapanınca istekler reddedilir; isteyen ayrılırsa düşer.
- Açık oda listesi değişince `listThrottleMs` gecikmeyle odada olmayan herkese yayınlanır.

## 6. Ağ protokolü (JSON, WebSocket `/ws`)

İstemci → sunucu: `resume` {token}, `joinReq` {ref, name, gender}, `joinReply` {id, ok}, `join` {name, gender, create|quick|room, public}, `list`, `leave`, `settings`, `start`,
`ready` {on}, `again`, `pause` {on}, `kick` {id}, `gaze` {y, p}, `wink` {target}, `accuse` {target}, `die`.

Sunucu → istemci: `welcome`, `rooms`, `lobby`, `err` {msg, code}, `start` (yalnızca kendi rolü + koltuklar),
`phase`, `countdown`, `g` (bakışlar), `signal` (yalnızca görenlere), `ack`, `noticed`, `died` {reason},
`roles`, `accused`, `over`, `quit` {reason: left|kicked}, `role` (rol devri), `mate`, `host`, `paused`,
`left`, `kicked`, `closed`, `roomWarn`, `roomExpiring`, `vuln` {id, on}, `resumed` {ok, id}, `presence` {id, online}, `joinPending`, `joinDenied`.
`welcome` {id, token}; lobi oyuncularında `offline`; geri dönen için `start.resume` (bkz. `resumePayload`).

Gizlilik kuralları: `start.seats` rol/bot bilgisi içermez; `signal` ve `vuln` yalnızca hak edenlere gider.
Yeni bir mesajı herkese yayınlamadan önce hile/sızıntı açısından düşün.

## 7. İstemcideki masa ve bakış eşlemesi

- Sunucu oyunu düzgün bir yuvarlak masada (kanonik düzen) hesaplar. Her istemci ekranda kendi masasını
  `public/layout.js` → `tableLayout` ile kurar: herkes çemberde, gövdeler ortaya dönük; izleyicinin yan
  komşuları uzakta (`RING.nearMin` 2,8 m, ±46–52°).
- Bakışlar iki düzen arasında koltuk koltuk eşlenir (`GazeMap.toView` / `toCanon`): sunucuya kanonik açı gider.
  Bu eşlemeyi bozacak bir düzen değişikliğinde `test/game.test.js` içindeki masa testi yakalar.
- En geniş görüş ekrana en fazla 2 kişi sığacak kadardır (`maxViewFov`; testle korunur). Yakınlaştırma sınırları
  `view.min` / `view.max` (`setZoom` kullan). Katil / polis eylemi Boşluk, düğme ve sol tık (kilitsiz fareyle de).
- Göz kırpma her izleyicinin ekranında ona yakın gözle oynatılır (profilden de görünsün; `Avatar.update`).

## 8. Değişiklik yaparken kurallar

1. **Testler yeşil kalmalı**: `npm test`. Kural değiştirirsen `test/game.test.js`'e, protokol/oda değiştirirsen
   `test/e2e.test.js`'e test ekle. Denge etkisini `npm run sim` ile ölç.
2. **i18n**: her yeni metni `public/i18n.js`'te hem `tr` hem `en`'e ekle (anahtarlar birebir aynı olmalı;
   test denetler). Yeni sunucu hata kodu (`code: '...'`) → `err.<kod>` çevirisi zorunlu. HTML'de
   `data-i18n`, `data-i18n-ph`, `data-i18n-aria`.
3. **Sunucu yetkili**: kuralı istemciye koyma; istemci yalnızca gösterir. `game.js` saf kalsın (ağ/zaman yok).
4. **Sayılar `src/config.js`'te**: sabit sayı gömme; yeni kural ayarını `DEFAULTS`/`ROOMS`'a ekle, yorumla.
5. **Performans**: karakter parçaları tek geometride birleştirilir (`mergeParts`); her karede DOM'a yalnızca
   değer değişince yaz (`setText`, `setClass`, `setTransform`). Gölge haritası her kare çizilmez.
6. **Satır sonları**: `core.autocrlf=true` (Windows). Dosyaları düzenlerken mevcut satır sonunu koru.
7. **"Nasıl oynanır" görselleri** (`public/howto/*.webp`): arayüz ya da kural görsel olarak değişirse
   güncelliğini yitirebilir; metinler `ht.*` anahtarlarında. Adım listesi `public/main.js` → `HOWTO`.
   Kural, oda ya da kontrol değişikliklerini `public/llms.txt`'e de yansıt.
8. **README** insanlar içindir: davranış değişikliklerini orada da güncelle (Türkçe).
9. **Git**: commit/push yalnızca istendiğinde. Ana dal `main`; Render `main`'den yayınlar.
