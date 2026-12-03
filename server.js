const express = require('express');
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json());
app.use(express.static('public'));

const ROOMS = ['الغرفة العامة', 'شات مصر', 'شات السعودية', 'شات الخليج'];
const KEEP_DAYS = 7;
const DATA_FILE = 'data.json';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

let data = { messages: [], reports: [] };
try { data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch {}
let dirty = false;
const save = () => { dirty = true; };
setInterval(() => {
  if (!dirty) return;
  dirty = false;
  fs.writeFile(DATA_FILE, JSON.stringify(data), () => {});
}, 5000);

function cleanup() {
  const limit = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  data.messages = data.messages.filter(m => m.time > limit);
  data.reports = data.reports.filter(r => r.time > limit);
  save();
}
cleanup();
setInterval(cleanup, 60 * 60 * 1000);

const newId = () => crypto.randomUUID();
const users = new Map();
const roomUsers = room => [...users.values()].filter(u => u.room === room).map(u => u.name);
const history = room => data.messages.filter(m => m.room === room).slice(-50);

io.on('connection', (socket) => {
  let lastMsg = 0;
  socket.emit('rooms', ROOMS);

  socket.on('join', ({ name, room, agree }, cb) => {
    if (typeof cb !== 'function') return;
    if (!agree) return cb({ error: 'لازم توافق على الشروط وسياسة الخصوصية' });
    name = String(name || '').trim().slice(0, 20);
    if (name.length < 2) return cb({ error: 'الاسم لازم يكون حرفين على الأقل' });
    if ([...users.values()].some(u => u.name === name))
      return cb({ error: 'الاسم ده مستخدم، اختار اسم تاني' });
    if (!ROOMS.includes(room)) room = ROOMS[0];
    users.set(socket.id, { name, room });
    socket.join(room);
    cb({ ok: true, name, room });
    socket.emit('history', history(room));
    io.to(room).emit('system', name + ' دخل الغرفة');
    io.to(room).emit('users', roomUsers(room));
  });
  
  socket.on('switchRoom', (room) => {
    const u = users.get(socket.id);
    if (!u || !ROOMS.includes(room) || u.room === room) return;
    const old = u.room;
    u.room = room;
    socket.leave(old);
    io.to(old).emit('system', u.name + ' خرج من الغرفة');
    io.to(old).emit('users', roomUsers(old));
    socket.join(room);
    socket.emit('switched', { room, history: history(room) });
    io.to(room).emit('system', u.name + ' دخل الغرفة');
    io.to(room).emit('users', roomUsers(room));
  });

  socket.on('message', (text) => {
    const u = users.get(socket.id);
    if (!u) return;
    text = String(text || '').trim().slice(0, 500);
    if (!text) return;
    const now = Date.now();
    if (now - lastMsg < 700) return;
    lastMsg = now;
    const m = { id: newId(), room: u.room, name: u.name, text, time: now };
    data.messages.push(m);
    save();
    io.to(u.room).emit('message', m);
  });

  socket.on('report', (msgId, cb) => {
    const done = typeof cb === 'function' ? cb : () => {};
    const u = users.get(socket.id);
    if (!u) return;
    const m = data.messages.find(x => x.id === msgId);
    if (!m) return done({ error: 'الرسالة دي مش موجودة' });
    if (data.reports.some(r => r.msgId === msgId && r.reporter === u.name)) return done({ ok: true });
    const roomMsgs = data.messages.filter(x => x.room === m.room);
    const i = roomMsgs.indexOf(m);
    const context = roomMsgs.slice(Math.max(0, i - 5), i);
    data.reports.push({ id: newId(), msgId, reporter: u.name, time: Date.now(), message: m, context });
    save();
    done({ ok: true });
  });

  socket.on('disconnect', () => {
    const u = users.get(socket.id);
    if (!u) return;
    users.delete(socket.id);
    io.to(u.room).emit('system', u.name + ' خرج');
    io.to(u.room).emit('users', roomUsers(u.room));
  });
});

function admin(req, res, next) {
  if (!ADMIN_PASSWORD || req.get('x-admin-pass') !== ADMIN_PASSWORD)
    return res.status(401).json({ error: 'كلمة السر غلط' });
  next();
}

app.get('/api/rooms', (req, res) => res.json(ROOMS));
app.get('/api/reports', admin, (req, res) => res.json(data.reports.slice().reverse()));

app.post('/api/reports/:id/dismiss', admin, (req, res) => {
  data.reports = data.reports.filter(r => r.id !== req.params.id);
  save();
  res.json({ ok: true });
});

app.post('/api/messages/:id/delete', admin, (req, res) => {
  const m = data.messages.find(x => x.id === req.params.id);
  data.messages = data.messages.filter(x => x.id !== req.params.id);
  data.reports = data.reports.filter(r => r.msgId !== req.params.id);
  save();
  if (m) io.to(m.room).emit('deleted', m.id);
  res.json({ ok: true });
});

app.post('/api/kick', admin, (req, res) => {
  const name = String(req.body.name || '');
  for (const [id, u] of users) {
    if (u.name !== name) continue;
    const s = io.sockets.sockets.get(id);
    if (s) { s.emit('kicked'); s.disconnect(true); }
  }
  res.json({ ok: true });
});

app.post('/api/rooms/clear', admin, (req, res) => {
  const room = String(req.body.room || '');
  data.messages = data.messages.filter(m => m.room !== room);
  data.reports = data.reports.filter(r => r.message.room !== room);
  save();
  io.to(room).emit('cleared');
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('chat running on port ' + PORT));
