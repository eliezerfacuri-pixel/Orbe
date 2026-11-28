// Persistência simples em arquivo JSON (sem dependências externas).
'use strict';
const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, '..', 'data', 'db.json');

function emptyDb() {
  return {
    users: {},        // id -> { id, nome, senhaHash, criadoEm }
    servers: {},       // id -> { id, nome, dono, convite, canais: [id,...] }
    channels: {},       // id -> { id, serverId, nome, tipo: 'texto'|'voz' }
    messages: {},       // channelId -> [ {id, userId, nome, texto, criadoEm} ]
  };
}

let cache = null;

function load() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    cache = JSON.parse(raw);
  } catch (e) {
    cache = emptyDb();
    save();
  }
  return cache;
}

let saveTimer = null;
function save() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFileSync(DB_PATH, JSON.stringify(cache, null, 2));
  }, 50);
}

function id() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

module.exports = { load, save, id };
