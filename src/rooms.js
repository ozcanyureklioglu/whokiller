// Oda/lobi yönetimi: istemci mesajlarını oyuna çevirir, oyunu zamanlayıcıyla ilerletir.
// Odalar herkese açık (ana ekranda listelenir) ya da özel (yalnızca kodla) olur; her odanın bir ömrü vardır.
import { Game } from './game.js';
import { DEFAULTS, SIGNALS, DIFFICULTY, ROOMS, maxRoleCount } from './config.js';
import crypto from 'node:crypto';
import { BOTS, cleanName, cleanGender, clamp, shuffle } from './util.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Bağlantısı kopmuş oyuncunun yerine geçen sahte bağlantı: gönderilenler yok sayılır. */
const OFFLINE = { send() {}, close() {}, ping() {}, lastSeen: Infinity };

/** Sunucuyu ayakta tutmayan zamanlayıcı (testler ve kapanış beklemesin). */
function later(ms, fn) {
  const t = setTimeout(fn, Math.max(0, ms));
  t.unref?.();
  return t;
}

class Room {
  /**
   * solo: "Hızlı oyun" odası — tek kişi + botlar; kodla katılınamaz, listelenmez, oyun duraklatılabilir.
   * isPublic: herkese açık oda — ana ekrandaki listede görünür. Özel oda yalnızca kodla / davet linkiyle.
   */
  constructor(mgr, code, { solo = false, isPublic = false } = {}) {
    this.mgr = mgr;
    this.code = code;
    this.solo = solo;
    this.isPublic = !solo && isPublic;
    this.paused = false;
    this.members = new Map(); // id -> client
    this.hostId = null;
    this.ready = new Set(); // "Hazırım" diyen insanlar (kurucu hazır sayılmaz; başlatan odur, botlar hiç sayılmaz)
    this.settings = {
      total: DEFAULTS.defaultTotal,
      signal: DEFAULTS.signal,
      difficulty: DEFAULTS.difficulty,
      policeLives: DEFAULTS.policeLives,
      killers: DEFAULTS.killers,
      police: DEFAULTS.police,
    };
    this.game = null;
    this.timer = null;
    this.last = 0;

    // Oda ömrü: süre dolunca kapanır (oyun sürüyorsa oyun bitip sonuç ekranı görüldükten sonra).
    const life = mgr.cfg.lifetimeMin * 60000;
    this.createdAt = Date.now();
    this.expiresAt = this.createdAt + life;
    this.expired = false;
    this.destroyed = false;
    this.closeTimer = null;
    // Aynı ağdan (kurucunun IP'si) katılma istekleri: kurucu onaylarsa girer. netRef: istek için odanın
    // gizli kimliği (özel odanın kodu ağdakilere gösterilmez).
    this.creatorIp = null;
    this.netRef = crypto.randomUUID().slice(0, 12);
    this.requests = new Map(); // client.id -> client
    this.lifeTimers = [
      later(life - mgr.cfg.warnMin * 60000, () => this.warn()),
      later(life, () => this.expire()),
    ];
  }

  /** Oyun başlarsa kaç kişi olacak: seçilen toplam, ama odadaki insan sayısından az olamaz. */
  playerCount() {
    return clamp(Math.max(this.settings.total, this.members.size), DEFAULTS.minPlayers, DEFAULTS.maxPlayers);
  }

  /** Katil/polis sayısını oyuncu sayısının izin verdiği aralığa çeker. */
  clampRoles() {
    const max = maxRoleCount(this.playerCount());
    this.settings.killers = clamp(this.settings.killers, 1, max);
    this.settings.police = clamp(this.settings.police, 1, max);
    return max;
  }

  /** Odanın kapanmasına kalan süre (sn, yukarı yuvarlanır: süre dolmadan 0 görünmez). */
  expiresIn() {
    return Math.max(0, Math.ceil((this.expiresAt - Date.now()) / 1000));
  }

  emit(msg, to) {
    const data = JSON.stringify(msg);
    if (!to) {
      for (const c of this.members.values()) c.conn.send(data);
    } else {
      for (const id of to) this.members.get(id)?.conn.send(data);
    }
  }

  lobbyMsg() {
    const maxRoles = this.clampRoles(); // oyuncu çıkınca sayı sınırın üstünde kalmasın
    const cfg = { ...DEFAULTS, ...this.mgr.overrides };
    return {
      t: 'lobby',
      code: this.code,
      solo: this.solo,
      public: this.isPublic,
      expiresIn: this.expiresIn(),
      hostId: this.hostId,
      requests: [...this.requests.values()].map((c) => ({ id: c.id, name: c.name })), // kurucu onaylar
      players: [...this.members.values()].map((c) => ({
        id: c.id, name: c.name, gender: c.gender, ready: this.ready.has(c.id), offline: !!c.offline,
      })),
      settings: {
        ...this.settings, min: DEFAULTS.minPlayers, max: DEFAULTS.maxPlayers, maxRoles,
        // Bilgi amaçlı (lobide gösterilir): katilin süresi ve geri sayımın başladığı son saniyeler
        timeLimit: cfg.killerTimeLimit, countdown: cfg.countdownSeconds,
      },
    };
  }

  /** Ana ekrandaki açık odalar listesindeki satırı. */
  listEntry() {
    return {
      code: this.code,
      host: this.members.get(this.hostId)?.name ?? '?',
      players: this.members.size,
      max: DEFAULTS.maxPlayers,
      status: this.game ? 'game' : 'lobby',
      expiresIn: this.expiresIn(),
    };
  }

  broadcastLobby() {
    this.emit(this.lobbyMsg(), null);
  }

  add(client) {
    // Aynı isim varsa sonuna numara ekle.
    const taken = new Set([...this.members.values()].map((c) => c.name));
    let name = client.name;
    for (let i = 2; taken.has(name); i++) name = `${client.name.slice(0, 11)} ${i}`;
    client.name = name;
    client.pendingRoom?.dropRequest(client);
    this.members.set(client.id, client);
    client.room = this;
    if (!this.hostId) this.hostId = client.id;
    if (!this.game) this.broadcastLobby();
    else client.conn.send(JSON.stringify(this.lobbyMsg()));
    this.mgr.listChanged();
  }

  /** Odadan çıkarır. reason: 'left' (kendisi çıktı / bağlantısı koptu) ya da 'kicked' (kurucu çıkardı). */
  remove(client, reason = 'left') {
    if (!this.members.delete(client.id)) return;
    client.room = null;
    this.mgr.forget(client); // kopmuşsa artık geri dönemez
    this.ready.delete(client.id);
    this.setPaused(false);
    // Oyun sırasında çıkan: herkese duyurulur, gerekirse rolü başkasına geçer (bkz. Game.leave).
    if (this.game) this.game.leave(client.id, reason);
    if (this.members.size === 0) return this.destroy();
    if (this.hostId === client.id) {
      this.hostId = this.members.keys().next().value;
      if (this.game) this.emit({ t: 'host', id: this.hostId }, null); // oyun sonu ekranındaki "Lobiye dön" yeni kurucuda
    }
    if (!this.game) this.broadcastLobby();
    this.mgr.listChanged();
  }

  /**
   * Kurucu bir oyuncuyu odadan çıkarır (AFK kalan, ya da yeniden girip eski girişi odada kalan kişiler için).
   * Lobide de oyun sırasında da olur; oyunda çıkarılan kişinin rolü gerekirse başkasına geçer.
   */
  kick(client, targetId) {
    if (client.id !== this.hostId || this.solo) return;
    const target = this.members.get(String(targetId));
    if (!target || target === client) return;
    target.conn.send(JSON.stringify({ t: 'kicked' }));
    this.remove(target, 'kicked');
    this.mgr.sendList(target); // ana ekrana döner: açık odaları görsün
  }

  /** Oyuncunun bağlantısı koptu: koltuğu bir süre tutulur (bkz. Rooms.goOffline). */
  onOffline(client) {
    if (this.game && this.game.phase !== 'over') {
      if (this.solo) this.setPaused(true); // tek kişilik oyun beklesin
      this.emit({ t: 'presence', id: client.id, online: false }, null);
    } else {
      this.broadcastLobby();
    }
  }

  /** Kopan oyuncu geri bağlandı: kaldığı yerden (lobi ya da oyunun o anki durumu) devam eder. */
  onResume(client) {
    const send = (m) => client.conn.send(JSON.stringify(m));
    send(this.lobbyMsg());
    if (!this.game) return this.broadcastLobby();
    const p = this.game.byId.get(client.id);
    if (p && !p.left) send(this.game.resumePayload(p));
    if (this.game.overMsg) send(this.game.overMsg);
    if (this.solo) this.setPaused(false);
    this.emit({ t: 'presence', id: client.id, online: true }, null);
  }

  /**
   * Duraklatma (Esc menüsü): yalnızca odada tek insan varsa oyun gerçekten durur (botlar dahil her şey).
   * Çok oyunculu oyunda menü açılır ama oyun diğerleri için akmaya devam eder.
   */
  pause(client, on) {
    const ok = !!on && !!this.game && this.game.phase !== 'over' && this.members.size === 1;
    this.setPaused(ok);
    client.conn.send(JSON.stringify({ t: 'paused', on: this.paused }));
  }

  /** Kurucunun başlatabilmesi için diğer tüm insanlar hazır mı? (Tek kişilik odada her zaman evet.) */
  allReady() {
    for (const [id, c] of this.members) if (id !== this.hostId && !c.offline && !this.ready.has(id)) return false;
    return true;
  }

  /** Lobide "Hazırım" / "geri al". Kurucu hazır olmaz, o başlatır. */
  setReady(client, on) {
    if (this.game || client.id === this.hostId) return;
    if (on) this.ready.add(client.id); else this.ready.delete(client.id);
    this.broadcastLobby();
  }

  setPaused(on) {
    if (this.paused === on) return;
    this.paused = on;
    this.last = Date.now(); // duraklamada geçen süre oyuna yansımasın
  }

  // ---------- Oda ömrü ----------
  warn() {
    if (this.destroyed || this.expired) return;
    this.emit({ t: 'roomWarn', left: this.expiresIn() }, null);
  }

  expire() {
    if (this.destroyed) return;
    this.expired = true;
    this.mgr.listChanged(); // listeden düşer, yeni katılım olmaz
    if (!this.game) return this.close('expired');
    this.emit({ t: 'roomExpiring' }, null); // "bu oyun bitince oda kapanacak"
    if (this.game.phase === 'over') this.scheduleClose();
  }

  /** Süresi dolan odada oyun bitti: sonuç ekranı görülsün, sonra kapat. */
  scheduleClose() {
    if (!this.closeTimer) this.closeTimer = later(this.mgr.cfg.overGraceSec * 1000, () => this.close('expired'));
  }

  /** Odayı kapatır: herkes ana ekrana döner (bağlantıları açık kalır). */
  close(reason) {
    if (this.destroyed) return;
    const members = [...this.members.values()];
    this.members.clear();
    const data = JSON.stringify({ t: 'closed', reason });
    for (const c of members) {
      c.room = null;
      c.conn.send(data);
    }
    this.destroy();
    for (const c of members) this.mgr.sendList(c);
  }

  // ---------- Aynı ağdan katılma isteği ----------
  /** Ağdaki birinin katılma isteği: herkese açık odaya doğrudan girer, özel odada kurucunun onayını bekler. */
  requestJoin(client) {
    if (this.game) return this.mgr.err(client, 'Bu odada oyun devam ediyor.', 'inProgress');
    if (this.members.size >= DEFAULTS.maxPlayers) return this.mgr.err(client, 'Oda dolu.', 'full');
    if (this.isPublic) return this.add(client);
    if (client.pendingRoom && client.pendingRoom !== this) client.pendingRoom.dropRequest(client);
    this.requests.set(client.id, client);
    client.pendingRoom = this;
    client.conn.send(JSON.stringify({ t: 'joinPending', ref: this.netRef }));
    this.broadcastLobby();
  }

  /** Kurucunun cevabı: kabul edilen odaya girer (yer varsa), reddedilene haber verilir. */
  answerJoin(host, id, ok) {
    if (host.id !== this.hostId) return;
    const c = this.requests.get(String(id));
    if (!c) return;
    this.requests.delete(c.id);
    c.pendingRoom = null;
    const can = ok && !c.room && !this.game && this.members.size < DEFAULTS.maxPlayers && this.mgr.clients.has(c);
    if (can) this.add(c);
    else {
      c.conn.send(JSON.stringify({ t: 'joinDenied' }));
      this.broadcastLobby();
    }
  }

  /** İstek düşer (isteyen ayrıldı / başka odaya girdi). */
  dropRequest(client) {
    if (!this.requests.delete(client.id)) return;
    client.pendingRoom = null;
    if (!this.game && !this.destroyed) this.broadcastLobby();
  }

  /** Bekleyen tüm istekler reddedilir (oyun başladı / oda kapandı). */
  denyAll() {
    for (const c of this.requests.values()) {
      c.pendingRoom = null;
      c.conn.send(JSON.stringify({ t: 'joinDenied' }));
    }
    this.requests.clear();
  }

  destroy() {
    this.denyAll();
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.lifeTimers) clearTimeout(t);
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.game = null;
    this.mgr.rooms.delete(this.code);
    this.mgr.listChanged();
  }

  updateSettings(client, m) {
    if (client.id !== this.hostId || this.game) return;
    // Görünürlük (herkese açık / özel) bir oyun ayarı değil: değişince "Hazırım"lar sıfırlanmaz.
    if (m.public !== undefined && !this.solo && this.isPublic !== !!m.public) {
      this.isPublic = !!m.public;
      this.mgr.listChanged();
    }
    const s = this.settings;
    const before = JSON.stringify(s);
    if (m.total !== undefined) {
      s.total = clamp(Math.round(Number(m.total) || s.total), DEFAULTS.minPlayers, DEFAULTS.maxPlayers);
    }
    if (m.signal in SIGNALS) s.signal = m.signal;
    if (m.difficulty in DIFFICULTY) s.difficulty = m.difficulty;
    if (m.policeLives !== undefined) s.policeLives = clamp(Math.round(Number(m.policeLives) || 2), 1, 3);
    if (m.killers !== undefined) s.killers = Math.round(Number(m.killers) || 1);
    if (m.police !== undefined) s.police = Math.round(Number(m.police) || 1);
    this.clampRoles();
    // Ayar değiştiyse herkes yeni ayarları görüp yeniden "Hazırım" desin.
    if (JSON.stringify(s) !== before) this.ready.clear();
    this.broadcastLobby();
  }

  startGame(client) {
    if (client.id !== this.hostId) return this.mgr.err(client, 'Oyunu yalnızca oda kurucusu başlatabilir.', 'hostOnly');
    if (this.game) return;
    if (!this.allReady()) return this.mgr.err(client, 'Herkes hazır değil.', 'notReady');
    this.denyAll(); // oyun başladı: bekleyen istekler düşer
    this.ready.clear(); // oyun bitip lobiye dönülünce herkes yeniden hazır olur
    const humans = [...this.members.values()];
    const total = this.playerCount();
    this.clampRoles();
    const used = new Set(humans.map((h) => h.name));
    const bots = shuffle(BOTS, this.mgr.rng).filter((b) => !used.has(b.name));
    const slots = humans.map((h) => ({ id: h.id, name: h.name, gender: h.gender, bot: false }));
    for (let i = 0; slots.length < total; i++) {
      const b = bots[i] ?? { name: `Bot ${i + 1}`, gender: i % 2 ? 'f' : 'm' };
      slots.push({ id: `b${i + 1}`, name: b.name, gender: b.gender, bot: true });
    }
    this.game = new Game({
      slots,
      settings: {
        signal: this.settings.signal,
        difficulty: this.settings.difficulty,
        policeLives: this.settings.policeLives,
        killers: this.settings.killers,
        police: this.settings.police,
        ...this.mgr.overrides,
      },
      rng: this.mgr.rng,
      emit: (msg, to) => this.emit(msg, to),
    });
    this.game.start();
    this.paused = false;
    this.last = Date.now();
    this.timer = setInterval(() => this.tick(), this.mgr.tickMs);
    this.mgr.listChanged(); // listede "oyunda" görünsün
  }

  tick() {
    if (!this.game) return;
    const now = Date.now();
    if (this.paused) { this.last = now; return; }
    const dt = Math.min(0.25, (now - this.last) / 1000);
    this.last = now;
    this.game.update(dt);
    if (this.game.phase === 'over' && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      if (this.expired) this.scheduleClose();
    }
  }

  backToLobby(client) {
    if (client.id !== this.hostId || !this.game || this.game.phase !== 'over') return;
    if (this.expired) return this.close('expired');
    this.game = null;
    this.broadcastLobby();
    this.mgr.listChanged();
  }
}

export class Rooms {
  /** roomCfg: oda ömrü / sınır ayarlarını değiştirir (bkz. config.js ROOMS; testlerde kısa süreler için). */
  constructor({ rng = Math.random, tickMs = 100, overrides = {}, roomCfg = {} } = {}) {
    this.rooms = new Map();
    this.clients = new Set();
    this.nextId = 1;
    this.rng = rng;
    this.tickMs = tickMs;
    this.overrides = overrides;
    this.cfg = { ...ROOMS, ...roomCfg };
    this.listTimer = null;
    this.closed = false;
    this.sessions = new Map(); // oturum anahtarı -> client (yeniden bağlanınca aynı oyuncuya dönülür)
    this.hb = setInterval(() => this.heartbeat(), this.cfg.pingSec * 1000);
    this.hb.unref();
  }

  close() {
    this.closed = true;
    clearInterval(this.hb);
    if (this.listTimer) clearTimeout(this.listTimer);
    for (const room of [...this.rooms.values()]) room.destroy();
    for (const c of this.sessions.values()) if (c.graceTimer) clearTimeout(c.graceTimer);
    for (const c of this.clients) c.conn.close(1001);
  }

  /** Hata: msg Türkçe metin (geriye dönük), code istemcinin kendi dilinde göstermesi için. */
  err(client, msg, code) {
    client.conn.send(JSON.stringify({ t: 'err', msg, code }));
  }

  newCode() {
    for (;;) {
      let c = '';
      for (let i = 0; i < 5; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
      if (!this.rooms.has(c)) return c;
    }
  }

  // ---------- Açık odalar listesi (ana ekran) ----------
  publicList() {
    return [...this.rooms.values()]
      .filter((r) => r.isPublic && !r.expired)
      .sort((a, b) => Number(!!a.game) - Number(!!b.game) || b.createdAt - a.createdAt) // lobidekiler önce, yeniler üstte
      .slice(0, this.cfg.listMax)
      .map((r) => r.listEntry());
  }

  /**
   * İstemcinin ağındaki (aynı IP'den kurulmuş) odalar: herkese açıksa kodla, özelse yalnızca istek kimliğiyle.
   * Böylece aynı evdekiler oda sınırına takılınca var olan odayı görüp katılabilir / istek gönderebilir.
   */
  networkList(client) {
    if (!client.ip || client.ip === '?') return [];
    return [...this.rooms.values()]
      .filter((r) => !r.solo && !r.expired && r.creatorIp === client.ip && !r.members.has(client.id))
      .map((r) => {
        const { code, ...e } = r.listEntry();
        return { ...e, ref: r.netRef, private: !r.isPublic, ...(r.isPublic ? { code } : {}) };
      });
  }

  /** Aynı ağdan katılma isteği (ref: odanın ağ kimliği). */
  joinRequest(client, m) {
    if (client.room) return;
    const room = [...this.rooms.values()].find((r) => r.netRef === m.ref);
    if (!room || room.solo || room.expired || room.creatorIp !== client.ip) {
      return this.err(client, 'Oda bulunamadı.', 'noRoom');
    }
    client.name = cleanName(m.name);
    client.gender = cleanGender(m.gender);
    room.requestJoin(client);
  }

  sendList(client) {
    client.conn.send(JSON.stringify({ t: 'rooms', rooms: this.publicList(), network: this.networkList(client) }));
  }

  /** Liste değişti: kısa bir gecikmeyle (art arda değişiklikler birleşir) odada olmayan herkese gönder. */
  listChanged() {
    if (this.listTimer || this.closed) return;
    this.listTimer = later(this.cfg.listThrottleMs, () => {
      this.listTimer = null;
      const rooms = this.publicList();
      for (const c of this.clients) {
        if (!c.room) c.conn.send(JSON.stringify({ t: 'rooms', rooms, network: this.networkList(c) }));
      }
    });
  }

  handleConnection(conn, ip = '?') {
    // Aynı IP'den çok fazla bağlantı: reddet (aynı evden oynayanlar için sınır cömert)
    let fromIp = 0;
    for (const c of this.clients) if (c.ip === ip) fromIp++;
    if (fromIp >= this.cfg.maxConnPerIp) {
      conn.send(JSON.stringify({ t: 'err', msg: 'Bu adresten çok fazla bağlantı var.', code: 'tooManyConn' }));
      return conn.close(1008);
    }
    const client = {
      id: `p${this.nextId++}`, conn, ip, name: 'Oyuncu', gender: 'm', room: null, sec: 0, count: 0,
      token: crypto.randomUUID(), offline: false, graceTimer: null,
    };
    this.sessions.set(client.token, client);
    this.bind(client, conn);
    conn.send(JSON.stringify({ t: 'welcome', id: client.id, token: client.token }));
    this.sendList(client);
  }

  /** Bağlantıyı oyuncuya bağlar. Oyuncu başka bir bağlantıya geçtiyse eski bağlantının kapanması yok sayılır. */
  bind(client, conn) {
    client.conn = conn;
    this.clients.add(client);
    conn.onmessage = (txt) => this.onMessage(client, txt);
    conn.onclose = () => {
      if (client.conn !== conn) return;
      this.clients.delete(client);
      client.pendingRoom?.dropRequest(client);
      if (client.room) this.goOffline(client);
      else this.forget(client);
    };
  }

  /** Odadaki oyuncunun bağlantısı koptu: koltuğu reconnectGraceSec boyunca tutulur, sonra odadan çıkar. */
  goOffline(client) {
    client.offline = true;
    client.conn = OFFLINE;
    client.room.onOffline(client);
    client.graceTimer = later(this.cfg.reconnectGraceSec * 1000, () => {
      client.graceTimer = null;
      if (client.offline) client.room?.remove(client);
      this.forget(client);
    });
  }

  /** Oturumu kapatır (geri dönülemez). Bağlı oyuncunun oturumu sürer; yalnızca kopmuş olanınki silinir. */
  forget(client) {
    if (client.graceTimer) { clearTimeout(client.graceTimer); client.graceTimer = null; }
    if (client.offline || !this.clients.has(client)) this.sessions.delete(client.token);
  }

  /**
   * Yeniden bağlanma: yeni bağlantı, eski oturum anahtarıyla oyuncuya geri döner (aynı kimlik, koltuk, rol).
   * Eski bağlantı henüz kopmuş sayılmamışsa (ağ değişti, sunucu fark etmedi) yeni bağlantı onun yerini alır.
   */
  resume(fresh, token) {
    const old = typeof token === 'string' ? this.sessions.get(token) : null;
    if (!old || old === fresh || !old.room) {
      return fresh.conn.send(JSON.stringify({ t: 'resumed', ok: false }));
    }
    // Geçici bağlantının oturumunu bırak, bağlantıyı eski oyuncuya aktar
    this.sessions.delete(fresh.token);
    this.clients.delete(fresh);
    const prev = old.conn;
    if (old.graceTimer) { clearTimeout(old.graceTimer); old.graceTimer = null; }
    old.offline = false;
    old.ip = fresh.ip;
    this.bind(old, fresh.conn);
    if (prev !== OFFLINE) prev.close(1000); // eski bağlantı (artık yok sayılır)
    old.conn.send(JSON.stringify({ t: 'resumed', ok: true, id: old.id }));
    old.room.onResume(old);
  }

  heartbeat() {
    const now = Date.now();
    for (const c of [...this.clients]) {
      if (now - c.conn.lastSeen > this.cfg.deadAfterSec * 1000) c.conn.close(1001);
      else c.conn.ping();
    }
  }

  onMessage(client, txt) {
    const sec = Math.floor(Date.now() / 1000);
    if (client.sec !== sec) { client.sec = sec; client.count = 0; }
    if (++client.count > 80) return; // aşırı mesaj gönderen istemciyi yok say
    let m;
    try { m = JSON.parse(txt); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const room = client.room;

    switch (m.t) {
      case 'join': return this.join(client, m);
      case 'resume': return client.room ? undefined : this.resume(client, m.token);
      case 'list': return client.room ? undefined : this.sendList(client);
      case 'leave': {
        room?.remove(client);
        client.conn.send(JSON.stringify({ t: 'left' }));
        this.sendList(client);
        return;
      }
      case 'settings': return room?.updateSettings(client, m);
      case 'start': return room?.startGame(client);
      case 'again': return room?.backToLobby(client);
      case 'pause': return room?.pause(client, m.on);
      case 'ready': return room?.setReady(client, !!m.on);
      case 'kick': return room?.kick(client, m.id);
      case 'joinReq': return this.joinRequest(client, m);
      case 'joinReply': return room?.answerJoin(client, m.id, !!m.ok);
      case 'gaze': return room?.game?.setGaze(client.id, Number(m.y), Number(m.p));
      case 'wink':
      case 'accuse':
      case 'die': {
        const g = room?.game;
        if (!g) return;
        const r = m.t === 'wink' ? g.wink(client.id, m.target)
          : m.t === 'accuse' ? g.accuse(client.id, m.target)
          : g.die(client.id);
        if (r?.error) this.err(client, r.error, r.code);
        return;
      }
      default:
    }
  }

  join(client, m) {
    if (client.room) return;
    client.name = cleanName(m.name);
    client.gender = cleanGender(m.gender); // isim ekranında seçilir; karakterin görünüşünü belirler
    let room;
    if (m.create || m.quick) {
      // Aynı ağdan (IP) sınır: odalar ve hızlı oyunlar ayrı sayılır (biri hızlı oynarken diğeri oda kurabilsin)
      const solo = !!m.quick;
      let mine = 0;
      for (const r of this.rooms.values()) if (r.creatorIp === client.ip && r.solo === solo) mine++;
      if (solo && mine >= this.cfg.maxSoloPerIp) {
        return this.err(client, 'Ağından aynı anda çok fazla hızlı oyun var.', 'tooManySolo');
      }
      if (!solo && mine >= this.cfg.maxRoomsPerIp) {
        this.sendList(client); // ağındaki odayı görsün: katılsın ya da istek göndersin
        return this.err(client, 'Ağında zaten açık bir oda var.', 'tooManyRooms');
      }
      if (this.rooms.size >= this.cfg.maxRooms) {
        return this.err(client, 'Sunucuda şu an çok fazla oda var. Biraz sonra dene.', 'serverFull');
      }
      // Hızlı oyun da önce ayar ekranına (lobiye) gelir; botlara karşı tek kişilik, kodu paylaşılmayan oda.
      room = new Room(this, this.newCode(), { solo: !!m.quick, isPublic: !!m.public });
      room.creatorIp = client.ip;
      this.rooms.set(room.code, room);
    } else {
      room = this.rooms.get(String(m.room || '').toUpperCase().trim());
      if (!room || room.solo || room.expired) return this.err(client, 'Oda bulunamadı.', 'noRoom');
    }
    if (room.game) return this.err(client, 'Bu odada oyun devam ediyor.', 'inProgress');
    if (room.members.size >= DEFAULTS.maxPlayers) return this.err(client, 'Oda dolu.', 'full');
    room.add(client);
  }
}
