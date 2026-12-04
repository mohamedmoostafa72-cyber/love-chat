const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SECRET || crypto.randomBytes(16).toString('hex');

const DEFAULT_ROOMS = [
  { name: 'الدردشة', icon: '💬', desc: 'كلام عام وتعارف' },
  { name: 'نبض القلوب', icon: '💓', desc: 'كلام حلو وقلوب' },
  { name: 'سهرانين', icon: '🌙', desc: 'لكل اللي سهران' },
  { name: 'فضفضة', icon: '🫶', desc: 'قول اللي مضايقك وإحنا نسمعك' },
];
const COLORS = ['#B4507A', '#7A5AB4', '#3F7FB0', '#2E8A73', '#B07A2E', '#B4504F', '#5A6B8C', '#8C5A7A'];
const REASONS = ['إساءة أو شتيمة', 'تحرش أو كلام غير لائق', 'إزعاج أو سبام', 'عضو باين إنه أقل من 18', 'حاجة تانية'];

const app = express();
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', extensions: ['html'] }));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1.2e6 });

// ===== أدوات =====
const H = s => crypto.createHmac('sha256', SECRET).update(String(s)).digest('hex');
const txt = (s, max) => String(s ?? '').trim().slice(0, max);
const newId = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const now = () => new Date().toISOString();
const ms = t => new Date(t).getTime();
const ipOf = s => String(s.handshake.headers['x-forwarded-for'] || s.handshake.address || '').split(',')[0].trim();
const AUDIO_RE = /^data:audio\/(webm|ogg|mp4|mpeg|aac)[^,]{0,40};base64,[A-Za-z0-9+/=]+$/;
const NICK_RE = /^[\p{L}\p{N}_ ]{2,20}$/u;
const RESERVED = /ادار|إدار|admin|مشرف|moderator|مسابقة/i;
const push = (arr, item, max) => { arr.push(item); if (arr.length > max) arr.shift(); };
const page = (list, before, n = 50) => { const b = before ? ms(before) : Infinity; return list.filter(m => ms(m.time) < b).slice(-n); };

// ===== التخزين (في الذاكرة) =====
const users = new Map(), byToken = new Map(), byNick = new Map();
let rooms = DEFAULT_ROOMS.map(r => ({ id: newId(), ...r, locked: false }));
const roomMsgs = new Map(rooms.map(r => [r.id, []]));
const convs = new Map(), convById = new Map(), pms = new Map();
const ignores = new Map();
let reports = [], bans = [];
const scores = new Map();
const online = new Map();

const audioQueue = [];
function trackAudio(m) {
  if (!m.audio) return;
  audioQueue.push(m);
  while (audioQueue.length > 150) { const old = audioQueue.shift(); old.audio = null; if (!old.text) old.text = '🎙️ رسالة صوتية قديمة'; }
}
const ignSet = id => { if (!ignores.has(id)) ignores.set(id, new Set()); return ignores.get(id); };
const pubUser = u => ({ id: u.id, nickname: u.nickname, color: u.color, bio: u.bio || '', country: u.country || '' });
const onlineList = () => [...online.values()].map(o => ({ ...o.profile, room: o.room }));
const roomList = () => rooms.map(r => ({ id: r.id, name: r.name, icon: r.icon, desc: r.desc || '', locked: !!r.locked }));
const activeBan = test => bans.find(b => !b.lifted && (!b.until || ms(b.until) > Date.now()) && test(b));
const banInfo = b => ({ until: b.until, reason: b.reason || '' });
const convKey = (a, b) => [a, b].sort().join(':');
function content(d) {
  const text = txt(d?.text, 1000);
  const audio = typeof d?.audio === 'string' && d.audio.length < 900000 && AUDIO_RE.test(d.audio) ? d.audio : null;
  return text || audio ? { text, audio } : null;
}
let olTimer = null;
function pushOnline() {
  clearTimeout(olTimer);
  olTimer = setTimeout(() => { const l = onlineList(); io.to('users').emit('online', l); io.to('admins').emit('admin:online', l); }, 400);
}
const regHits = new Map();
function regAllowed(ip) {
  const t = Date.now(), a = (regHits.get(ip) || []).filter(x => t - x < 3600e3);
  if (a.length >= 5) return false;
  a.push(t); regHits.set(ip, a); return true;
}

// ===== لعبة سؤال وجواب =====
const QUESTIONS = [
  { q: 'إيه عاصمة مصر؟', a: ['القاهرة'] },
  { q: 'إيه عاصمة السعودية؟', a: ['الرياض'] },
  { q: 'إيه عاصمة المغرب؟', a: ['الرباط'] },
  { q: 'إيه عاصمة الإمارات؟', a: ['أبوظبي', 'ابو ظبي'] },
  { q: 'إيه عاصمة العراق؟', a: ['بغداد'] },
  { q: 'إيه عاصمة لبنان؟', a: ['بيروت'] },
  { q: 'إيه عاصمة اليابان؟', a: ['طوكيو'] },
  { q: 'إيه عاصمة فرنسا؟', a: ['باريس'] },
  { q: 'إيه أكبر كوكب في المجموعة الشمسية؟', a: ['المشتري'] },
  { q: 'إيه الكوكب اللي بيتسمى الكوكب الأحمر؟', a: ['المريخ'] },
  { q: 'إيه أقرب كوكب للشمس؟', a: ['عطارد'] },
  { q: 'كام يوم في السنة الكبيسة؟', a: ['366'] },
  { q: 'إيه أطول نهر في أفريقيا؟', a: ['النيل'] },
  { q: 'كام عدد قارات العالم؟', a: ['7', 'سبعة', 'سبع'] },
  { q: 'إيه أكبر محيط في العالم؟', a: ['الهادي', 'الهادئ', 'المحيط الهادي', 'المحيط الهادئ'] },
  { q: 'إيه الحيوان اللي بيتسمى سفينة الصحراء؟', a: ['الجمل'] },
  { q: 'إيه أسرع حيوان بري؟', a: ['الفهد'] },
  { q: 'إيه أعلى جبل في العالم؟', a: ['إيفرست', 'افرست', 'everest'] },
  { q: 'كام لون في قوس قزح؟', a: ['7', 'سبعة', 'سبع'] },
  { q: 'إيه الغاز اللي بنتنفسه علشان نعيش؟', a: ['الأكسجين', 'الاكسجين'] },
  { q: 'إيه أكبر دولة عربية في المساحة؟', a: ['الجزائر'] },
  { q: 'الأهرامات الثلاثة في أنهي مدينة؟', a: ['الجيزة'] },
  { q: 'العنكبوت ليه كام رجل؟', a: ['8', 'ثمانية', 'تمانية', 'تمنية'] },
  { q: 'الماية بتغلي عند كام درجة مئوية؟', a: ['100', 'مية', 'مائة', 'ميه'] },
  { q: 'إيه أكبر حيوان في العالم؟', a: ['الحوت الأزرق', 'الحوت'] },
  { q: 'إيه اللغة الرسمية في البرازيل؟', a: ['البرتغالية', 'برتغالي'] },
  { q: 'كام لاعب في فريق كورة القدم جوه الملعب؟', a: ['11', 'أحد عشر', 'احداشر', 'حداشر'] },
  { q: 'كام سنة في القرن؟', a: ['100', 'مية', 'مائة', 'ميه'] },
  { q: 'المثلث ليه كام ضلع؟', a: ['3', 'ثلاثة', 'تلاتة'] },
  { q: 'كام دقيقة في الساعة؟', a: ['60', 'ستين'] },
];
const ASK_EVERY = 4 * 60 * 1000, ANSWER_TIME = 60 * 1000, MIN_PLAYERS = 2, SKIP_ROOMS = /فضفضة/;
const BOT = { id: 'bot', nickname: '🎯 المسابقة', color: '#B07A2E', bio: 'بوت المسابقة، جاوب على أسئلته واجمع نقط 🏆', country: '' };
const norm = s => String(s).toLowerCase()
  .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
  .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
  .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
  .replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim()
  .replace(/^ال/, '').replace(/ ال/g, ' ');
let deck = [];
const quiz = new Map(), lastTop = new Map();
function nextQuestion() {
  if (!deck.length) deck = QUESTIONS.map((_, i) => i).sort(() => Math.random() - 0.5);
  return QUESTIONS[deck.pop()];
}
function botSay(roomId, text) {
  const list = roomMsgs.get(roomId); if (!list) return;
  const m = { id: newId(), roomId, userId: 'bot', nickname: BOT.nickname, color: BOT.color, text, audio: null, time: now() };
  push(list, m, 200);
  io.to('r:' + roomId).emit('msg', m);
}
setInterval(() => {
  const t = Date.now();
  rooms.forEach(r => {
    if (r.locked || SKIP_ROOMS.test(r.name)) return;
    const s = quiz.get(r.id) || { cur: null, nextAt: t + 60000 };
    quiz.set(r.id, s);
    if (s.cur && t - s.cur.at > ANSWER_TIME) {
      botSay(r.id, '⏰ الوقت خلص! الإجابة كانت: ' + s.cur.q.a[0]);
      s.cur = null; s.nextAt = t + ASK_EVERY; return;
    }
    if (!s.cur && t >= s.nextAt) {
      const players = [...online.values()].filter(o => o.room === r.id).length;
      if (players < MIN_PLAYERS) { s.nextAt = t + 60000; return; }
      const q = nextQuestion();
      s.cur = { q, at: t, answers: q.a.map(norm) };
      botSay(r.id, '❓ ' + q.q + '\nأول واحد يكتب الإجابة الصح ياخد نقطة! معاكم دقيقة ⏳');
    }
  });
}, 15000);
function quizOnMessage(roomId, user, text) {
  if (!text) return;
  const t = text.trim();
  if (t === '!نقاطي') return botSay(roomId, '🏅 ' + user.nickname + ' معاه ' + (scores.get(user.id)?.points || 0) + ' نقطة');
  if (t === '!الترتيب') {
    if (Date.now() - (lastTop.get(roomId) || 0) < 30000) return;
    lastTop.set(roomId, Date.now());
    const top = [...scores.values()].sort((a, b) => b.points - a.points).slice(0, 5);
    if (!top.length) return botSay(roomId, 'لسه محدش كسب نقط، جاوبوا على السؤال الجاي 😉');
    const medals = ['🥇', '🥈', '🥉', '4.', '5.'];
    return botSay(roomId, '🏆 الأوائل:\n' + top.map((x, i) => medals[i] + ' ' + x.nickname + ' · ' + x.points + ' نقطة').join('\n'));
  }
  const s = quiz.get(roomId);
  if (!s || !s.cur) return;
  const n = ' ' + norm(t) + ' ';
  if (!s.cur.answers.some(a => a && n.includes(' ' + a + ' '))) return;
  const ans = s.cur.q.a[0];
  s.cur = null; s.nextAt = Date.now() + ASK_EVERY;
  const sc = scores.get(user.id) || { nickname: user.nickname, points: 0 };
  sc.points++; sc.nickname = user.nickname; scores.set(user.id, sc);
  setTimeout(() => botSay(roomId, '🎉 برافو ' + user.nickname + '! الإجابة: ' + ans + ' · رصيدك ' + sc.points + ' نقطة\nاكتب !الترتيب علشان تشوف الأوائل'), 300);
}

// ===== الاتصال =====
io.on('connection', socket => {
  const ip = ipOf(socket), ipHash = H(ip);
  let me = null, lastSend = 0, adminTries = 0;
  socket.emit('count', online.size);

  const on = (ev, fn) => socket.on(ev, (data, cb) => {
    if (typeof cb !== 'function') cb = () => {};
    try { fn(data, cb); } catch (e) { console.error(ev, e); cb({ error: 'حصلت مشكلة، جرّب تاني' }); }
  });
  const authed = fn => (d, cb) => (me ? fn(d, cb) : cb({ error: 'سجّل دخول الأول' }));
  const admin = fn => (d, cb) => (socket.data.admin ? fn(d, cb) : cb({ error: 'مش مسموح' }));

  function attach(u, cb, extra = {}) {
    const ban = activeBan(b => b.userId === u.id || b.tokenHash === u.tokenHash);
    if (ban) return cb({ banned: banInfo(ban) });
    me = u; u.lastSeenAt = now(); u.lastIpHash = ipHash;
    const o = online.get(u.id) || { profile: pubUser(u), sockets: new Set(), room: null };
    o.sockets.add(socket.id); online.set(u.id, o);
    socket.join('users'); socket.join('u:' + u.id);
    cb({ ok: true, ...extra, me: { ...pubUser(u), allowPrivate: u.allowPrivate }, rooms: roomList(), online: onlineList(), ignores: [...ignSet(u.id)], colors: COLORS });
    pushOnline();
  }

  on('auth', (d, cb) => {
    const id = byToken.get(H(txt(d?.token, 100)));
    const u = id && users.get(id);
    if (!u) return cb({ error: 'no' });
    attach(u, cb);
  });

  on('register', (d, cb) => {
    if (me) return cb({ error: 'إنت داخل بالفعل' });
    const nickname = txt(d?.nickname, 20).replace(/\s+/g, ' ');
    if (!NICK_RE.test(nickname)) return cb({ error: 'الاسم لازم يكون من 2 لـ 20 حرف، حروف وأرقام بس' });
    if (RESERVED.test(nickname)) return cb({ error: 'الاسم ده مش مسموح، اختار اسم تاني' });
    if (!d?.adult) return cb({ error: 'لازم تأكد إن سنك 18 سنة أو أكتر' });
    const ipBan = activeBan(b => b.ipHash === ipHash);
    if (ipBan) return cb({ banned: banInfo(ipBan) });
    if (byNick.has(nickname.toLowerCase())) return cb({ error: 'الاسم ده محجوز، اختار اسم تاني' });
    if (!regAllowed(ip)) return cb({ error: 'محاولات كتير، جرّب بعد شوية' });
    const token = crypto.randomBytes(24).toString('hex');
    const u = {
      id: newId(), nickname, tokenHash: H(token), color: COLORS[Math.floor(Math.random() * COLORS.length)],
      bio: '', country: '', allowPrivate: true, createdAt: now(), lastSeenAt: now(), lastIpHash: ipHash,
    };
    users.set(u.id, u); byToken.set(u.tokenHash, u.id); byNick.set(nickname.toLowerCase(), u.id);
    attach(u, cb, { token });
  });

  // ----- الغرف -----
  on('join', authed((d, cb) => {
    const r = rooms.find(x => x.id === d?.roomId);
    if (!r) return cb({ error: 'الغرفة دي مش موجودة' });
    if (socket.data.room) socket.leave('r:' + socket.data.room);
    socket.data.room = r.id; socket.join('r:' + r.id);
    const o = online.get(me.id); if (o) o.room = r.id;
    cb({ ok: true, messages: page(roomMsgs.get(r.id), null) });
    pushOnline();
  }));

  on('more', authed((d, cb) => cb({ messages: page(roomMsgs.get(d?.roomId) || [], d?.before) })));

  on('msg', authed((d, cb) => {
    const room = socket.data.room;
    if (!room) return cb({ error: 'ادخل غرفة الأول' });
    if (Date.now() - lastSend < 800) return cb({ error: 'بالراحة شوية 🙂' });
    const c = content(d);
    if (!c) return cb({ error: 'الرسالة فاضية' });
    const r = rooms.find(x => x.id === room);
    if (!r) return cb({ error: 'الغرفة دي اتقفلت' });
    if (r.locked) return cb({ error: 'الغرفة مقفولة مؤقتًا من الإدارة' });
    lastSend = Date.now();
    const m = { id: newId(), roomId: room, userId: me.id, nickname: me.nickname, color: me.color, ...c, time: now() };
    push(roomMsgs.get(room), m, 200); trackAudio(m);
    io.to('r:' + room).emit('msg', m);
    cb({ ok: true });
    quizOnMessage(room, me, c.text);
  }));

  // ----- الخاص -----
  function convDto(c, myId) {
    const otherId = c.members.find(x => x !== myId);
    const o = online.get(otherId), u = users.get(otherId);
    const other = o ? o.profile : u ? pubUser(u) : { id: otherId, nickname: 'عضو', color: '#888', bio: '', country: '' };
    return { id: c.id, other, last: c.last, unread: c.unread[myId] || 0, updatedAt: c.updatedAt };
  }
  function markRead(c) {
    c.unread[me.id] = 0;
    let changed = false;
    (pms.get(c.id) || []).forEach(m => { if (m.to === me.id && !m.read) { m.read = true; changed = true; } });
    if (changed) io.to('u:' + c.members.find(x => x !== me.id)).emit('pm:seen', { convId: c.id });
  }
  const blocked = (a, b) => ignSet(a).has(b) || ignSet(b).has(a);

  on('pm:list', authed((d, cb) => {
    const list = [...convs.values()].filter(c => c.members.includes(me.id)).sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt)).slice(0, 50);
    cb({ convs: list.map(c => convDto(c, me.id)) });
  }));

  on('pm:open', authed((d, cb) => {
    const other = users.get(d?.with);
    if (!other || other.id === me.id) return cb({ error: 'العضو ده مش موجود' });
    const c = convs.get(convKey(me.id, other.id));
    if (c) markRead(c);
    cb({ ok: true, other: pubUser(other), convId: c ? c.id : null, messages: c ? page(pms.get(c.id), null) : [], canSend: other.allowPrivate });
  }));

  on('pm:read', authed((d, cb) => {
    const c = convById.get(d?.convId);
    if (c && c.members.includes(me.id)) markRead(c);
    cb({ ok: true });
  }));

  on('pm:more', authed((d, cb) => {
    const c = convById.get(d?.convId);
    if (!c || !c.members.includes(me.id)) return cb({ messages: [] });
    cb({ messages: page(pms.get(c.id), d?.before) });
  }));

  on('pm:send', authed((d, cb) => {
    if (Date.now() - lastSend < 800) return cb({ error: 'بالراحة شوية 🙂' });
    const c0 = content(d);
    if (!c0) return cb({ error: 'الرسالة فاضية' });
    const other = users.get(d?.to);
    if (!other || other.id === me.id) return cb({ error: 'العضو ده مش موجود' });
    if (!other.allowPrivate || blocked(me.id, other.id)) return cb({ error: 'مش هتقدر تبعت رسايل خاصة للعضو ده' });
    lastSend = Date.now();
    const key = convKey(me.id, other.id);
    let c = convs.get(key);
    if (!c) {
      c = { id: newId(), key, members: [me.id, other.id].sort(), last: null, unread: {}, updatedAt: now() };
      convs.set(key, c); convById.set(c.id, c); pms.set(c.id, []);
    }
    const m = { id: newId(), convId: c.id, from: me.id, to: other.id, ...c0, time: now(), read: false };
    push(pms.get(c.id), m, 300); trackAudio(m);
    c.last = { text: c0.text ? c0.text.slice(0, 80) : '🎙️ رسالة صوتية', from: me.id, at: m.time };
    c.updatedAt = m.time;
    c.unread[other.id] = (c.unread[other.id] || 0) + 1;
    io.to('u:' + me.id).emit('pm', { msg: m, conv: convDto(c, me.id) });
    io.to('u:' + other.id).emit('pm', { msg: m, conv: convDto(c, other.id) });
    cb({ ok: true, convId: c.id });
  }));

  // ----- التجاهل والملف -----
  on('ignore', authed((d, cb) => {
    const target = String(d?.id || '');
    if (!users.has(target) || target === me.id) return cb({ error: 'مش ممكن' });
    if (d?.on) ignSet(me.id).add(target); else ignSet(me.id).delete(target);
    cb({ ok: true, ignores: [...ignSet(me.id)] });
  }));

  on('ignores:list', authed((d, cb) => cb({ users: [...ignSet(me.id)].map(id => users.get(id)).filter(Boolean).map(pubUser) })));

  on('user:get', authed((d, cb) => {
    if (d?.id === 'bot') return cb({ user: BOT, online: true });
    const u = users.get(d?.id);
    if (!u) return cb({ error: 'العضو ده مش موجود' });
    cb({ user: pubUser(u), online: online.has(u.id) });
  }));

  on('profile', authed((d, cb) => {
    if (COLORS.includes(d?.color)) me.color = d.color;
    me.bio = txt(d?.bio, 150); me.country = txt(d?.country, 30); me.allowPrivate = d?.allowPrivate !== false;
    const o = online.get(me.id); if (o) o.profile = pubUser(me);
    pushOnline();
    cb({ ok: true, me: { ...pubUser(me), allowPrivate: me.allowPrivate } });
  }));

  // ----- البلاغات -----
  on('report', authed((d, cb) => {
    const reason = REASONS.includes(d?.reason) ? d.reason : 'حاجة تانية';
    let rep = null;
    if (d?.type === 'private') {
      for (const c of convs.values()) {
        if (!c.members.includes(me.id)) continue;
        const list = pms.get(c.id), i = list.findIndex(x => x.id === d?.messageId);
        if (i < 0) continue;
        const m = list[i];
        if (m.to !== me.id) return cb({ error: 'مش هتقدر تبلّغ عن الرسالة دي' });
        rep = {
          source: 'private', messageId: m.id, targetUserId: m.from, text: m.text || '🎙️ رسالة صوتية', audio: m.audio,
          context: list.slice(Math.max(0, i - 4), i + 1).map(x => ({ from: x.from === m.from ? 'المُبلَّغ عنه' : 'المُبلِّغ', text: x.text || '🎙️ صوت', at: x.time })),
        };
        break;
      }
    } else {
      for (const [roomId, list] of roomMsgs) {
        const m = list.find(x => x.id === d?.messageId);
        if (!m) continue;
        if (m.userId === 'bot') return cb({ error: 'ده بوت المسابقة 🙂' });
        if (m.userId === me.id) return cb({ error: 'دي رسالتك 🙂' });
        rep = { source: 'public', messageId: m.id, targetUserId: m.userId, roomId, text: m.text || '🎙️ رسالة صوتية', audio: m.audio };
        break;
      }
    }
    if (!rep) return cb({ error: 'الرسالة دي مش موجودة' });
    if (reports.some(r => r.messageId === rep.messageId && r.reporterId === me.id)) return cb({ error: 'إنت بلّغت عن الرسالة دي قبل كده' });
    const target = users.get(rep.targetUserId);
    Object.assign(rep, { id: newId(), reporterId: me.id, reporterName: me.nickname, targetName: target ? target.nickname : '؟', reason, status: 'open', createdAt: now() });
    reports.unshift(rep); if (reports.length > 300) reports.pop();
    io.to('admins').emit('admin:report', rep);
    cb({ ok: true });
  }));

  // ----- الإدارة -----
  on('admin:login', (d, cb) => {
    if (!ADMIN_PASSWORD) return cb({ error: 'لازم تضيف ADMIN_PASSWORD في Environment على Render' });
    if (adminTries >= 5) return cb({ error: 'محاولات كتير، اقفل الصفحة وجرّب بعدين' });
    const a = Buffer.from(String(d?.password || '')), b = Buffer.from(ADMIN_PASSWORD);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { adminTries++; return cb({ error: 'الباسورد غلط' }); }
    socket.data.admin = true; socket.join('admins');
    cb({ ok: true, rooms: roomList(), online: onlineList() });
  });

  on('admin:reports', admin((d, cb) => cb({ reports: reports.filter(r => r.status === 'open').slice(0, 100) })));

  on('admin:report:close', admin((d, cb) => {
    const r = reports.find(x => x.id === d?.id); if (r) r.status = 'dismissed';
    cb({ ok: true });
  }));

  on('admin:delete', admin((d, cb) => {
    const id = d?.messageId;
    if (d?.source === 'private') {
      for (const list of pms.values()) {
        const i = list.findIndex(x => x.id === id);
        if (i >= 0) { const [m] = list.splice(i, 1); io.to('u:' + m.from).to('u:' + m.to).emit('pm:del', { id }); break; }
      }
    } else {
      for (const [roomId, list] of roomMsgs) {
        const i = list.findIndex(x => x.id === id);
        if (i >= 0) { list.splice(i, 1); io.to('r:' + roomId).emit('msg:del', id); break; }
      }
    }
    reports.forEach(r => { if (r.messageId === id) r.status = 'done'; });
    cb({ ok: true });
  }));

  on('admin:ban', admin(async (d, cb) => {
    const u = users.get(d?.userId);
    if (!u) return cb({ error: 'العضو مش موجود' });
    const hours = Number(d?.hours) || 0;
    const ban = {
      id: newId(), userId: u.id, nickname: u.nickname, tokenHash: u.tokenHash, ipHash: u.lastIpHash || null,
      reason: txt(d?.reason, 200), until: hours > 0 ? new Date(Date.now() + hours * 3600e3).toISOString() : null, createdAt: now(),
    };
    bans.unshift(ban);
    reports.forEach(r => { if (r.targetUserId === u.id && r.status === 'open') r.status = 'done'; });
    (await io.in('u:' + u.id).fetchSockets()).forEach(s => { s.emit('banned', banInfo(ban)); s.disconnect(true); });
    cb({ ok: true });
  }));

  on('admin:unban', admin((d, cb) => {
    const b = bans.find(x => x.id === d?.id); if (b) b.lifted = true;
    cb({ ok: true });
  }));

  on('admin:bans', admin((d, cb) => cb({ bans: bans.filter(b => !b.lifted && (!b.until || ms(b.until) > Date.now())).slice(0, 100) })));

  on('admin:users', admin((d, cb) => {
    const q = txt(d?.q, 20).toLowerCase();
    const list = [...users.values()].filter(u => !q || u.nickname.toLowerCase().startsWith(q))
      .sort((a, b) => ms(b.lastSeenAt) - ms(a.lastSeenAt)).slice(0, 50);
    cb({ users: list.map(u => ({ ...pubUser(u), online: online.has(u.id), createdAt: u.createdAt, lastSeenAt: u.lastSeenAt })) });
  }));

  on('admin:messages', admin((d, cb) => cb({ messages: (roomMsgs.get(d?.roomId) || []).slice(-100).reverse() })));

  on('admin:room:save', admin((d, cb) => {
    const name = txt(d?.name, 30);
    if (name.length < 2) return cb({ error: 'اكتب اسم للغرفة' });
    const set = { name, icon: txt(d?.icon, 4) || '💬', desc: txt(d?.desc, 60), locked: !!d?.locked };
    const r = rooms.find(x => x.id === d?.id);
    if (r) Object.assign(r, set);
    else { const nr = { id: newId(), ...set }; rooms.push(nr); roomMsgs.set(nr.id, []); }
    io.emit('rooms', roomList());
    cb({ ok: true, rooms: roomList() });
  }));

  on('admin:room:delete', admin((d, cb) => {
    if (rooms.length <= 1) return cb({ error: 'لازم يفضل غرفة واحدة على الأقل' });
    rooms = rooms.filter(r => r.id !== d?.id); roomMsgs.delete(d?.id); quiz.delete(d?.id);
    io.emit('rooms', roomList());
    cb({ ok: true, rooms: roomList() });
  }));

  on('admin:room:clear', admin((d, cb) => {
    if (roomMsgs.has(d?.id)) { roomMsgs.set(d.id, []); io.to('r:' + d.id).emit('room:cleared'); }
    cb({ ok: true });
  }));

  socket.on('disconnect', () => {
    if (!me) return;
    const o = online.get(me.id);
    if (!o) return;
    o.sockets.delete(socket.id);
    if (!o.sockets.size) online.delete(me.id);
    pushOnline();
  });
});

server.listen(PORT, () => console.log('نبض قلوبنا شغال على ' + PORT)); 
