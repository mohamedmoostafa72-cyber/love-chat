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

// ===== الإعدادات =====
const ROOMS = ['الغرفة العامة', 'شات مصر', 'شات السعودية', 'شات الخليج'];
const KEEP_DAYS = 7;
const DATA_FILE = 'data.json';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

// ===== الحفظ =====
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

// ===== الشات =====
io.on('connection', (socket) => {
  let lastMsg = 0;
  socket.emit('rooms', ROOMS);

  socket.on('join', ({ name, room, agree }, cb) => {
    if (typeof cb !== 'function') return;
    if (!agree) return cb({ error: 'لازم توافق على الشروط وسياسة الخصوصية' });
    name = String(name || '').trim().slice(0, 20);
    if (name.length
