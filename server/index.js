'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { upgrade } = require('./ws');
const db = require('./db');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// ---------- utilidades ----------
function hashSenha(senha, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(senha, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verificaSenha(senha, armazenado) {
  const [salt, hash] = armazenado.split(':');
  const check = crypto.scryptSync(senha, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(check));
}

const tokens = new Map(); // token -> userId

function gerarToken(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  tokens.set(token, userId);
  return token;
}

function pegaUsuarioPorToken(req) {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;
  const userId = tokens.get(token);
  if (!userId) return null;
  const data = db.load();
  return data.users[userId] || null;
}

function enviaJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function lerCorpo(req, limiteBytes) {
  limiteBytes = limiteBytes || 1e6;
  return new Promise((resolve, reject) => {
    let data = '';
    let estourou = false;
    req.on('data', (c) => {
      data += c;
      if (data.length > limiteBytes) { estourou = true; req.destroy(); }
    });
    req.on('end', () => {
      if (estourou) return resolve({ __estourou: true });
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); }
    });
    req.on('error', reject);
  });
}

// ---------- uploads (imagens coladas/enviadas no chat) ----------
const UPLOADS_DIR = path.join(__dirname, '..', 'data', 'uploads');
try { fs.mkdirSync(UPLOADS_DIR, { recursive: true }); } catch (e) { /* já existe */ }

const EXTENSAO_POR_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const LIMITE_UPLOAD_BYTES = 6 * 1024 * 1024; // ~6MB decodificado

// ---------- arquivos estáticos ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, urlPath) {
  let filePath = path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // SPA fallback
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, data2) => {
        if (err2) { res.writeHead(404); return res.end('Não encontrado'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(data2);
      });
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------- rotas da API ----------
async function apiRouter(req, res, url) {
  const data = db.load();
  // Blindagem: se o arquivo de dados em disco estiver com algum campo
  // faltando (por qualquer motivo — versão antiga, edição manual, etc.),
  // evita que o servidor quebre com "Cannot convert undefined to object".
  if (!data.users) data.users = {};
  if (!data.servers) data.servers = {};
  if (!data.channels) data.channels = {};
  if (!data.messages) data.messages = {};

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    });
    return res.end();
  }

  if (url.pathname === '/api/registrar' && req.method === 'POST') {
    const body = await lerCorpo(req);
    const nome = (body.nome || '').trim();
    const senha = body.senha || '';
    if (!nome || nome.length < 2) return enviaJson(res, 400, { erro: 'Nome muito curto.' });
    if (!senha || senha.length < 4) return enviaJson(res, 400, { erro: 'Senha deve ter ao menos 4 caracteres.' });
    const jaExiste = Object.values(data.users).some(u => u.nome.toLowerCase() === nome.toLowerCase());
    if (jaExiste) return enviaJson(res, 409, { erro: 'Esse nome de usuário já existe.' });
    const userId = db.id();
    data.users[userId] = { id: userId, nome, senhaHash: hashSenha(senha), criadoEm: Date.now(), servidores: [] };
    db.save();
    const token = gerarToken(userId);
    return enviaJson(res, 200, { token, usuario: { id: userId, nome } });
  }

  if (url.pathname === '/api/entrar' && req.method === 'POST') {
    const body = await lerCorpo(req);
    const nome = (body.nome || '').trim();
    const senha = body.senha || '';
    const user = Object.values(data.users).find(u => u.nome.toLowerCase() === nome.toLowerCase());
    if (!user || !verificaSenha(senha, user.senhaHash)) {
      return enviaJson(res, 401, { erro: 'Usuário ou senha inválidos.' });
    }
    const token = gerarToken(user.id);
    return enviaJson(res, 200, { token, usuario: { id: user.id, nome: user.nome } });
  }

  // a partir daqui exige autenticação
  const usuario = pegaUsuarioPorToken(req);
  if (!usuario) return enviaJson(res, 401, { erro: 'Não autenticado.' });

  if (url.pathname === '/api/eu' && req.method === 'GET') {
    return enviaJson(res, 200, { id: usuario.id, nome: usuario.nome });
  }

  if (url.pathname === '/api/servidores' && req.method === 'GET') {
    const lista = (usuario.servidores || []).map(sid => data.servers[sid]).filter(Boolean);
    return enviaJson(res, 200, lista);
  }

  if (url.pathname === '/api/servidores' && req.method === 'POST') {
    const body = await lerCorpo(req);
    const nome = (body.nome || 'Novo servidor').trim().slice(0, 50);
    const serverId = db.id();
    const convite = crypto.randomBytes(4).toString('hex');
    data.servers[serverId] = { id: serverId, nome, dono: usuario.id, convite, canais: [], membros: [usuario.id] };
    // canal padrão
    const canalId = db.id();
    data.channels[canalId] = { id: canalId, serverId, nome: 'geral', tipo: 'texto' };
    data.servers[serverId].canais.push(canalId);
    const canalVozId = db.id();
    data.channels[canalVozId] = { id: canalVozId, serverId, nome: 'Geral (voz)', tipo: 'voz' };
    data.servers[serverId].canais.push(canalVozId);

    usuario.servidores = usuario.servidores || [];
    usuario.servidores.push(serverId);
    db.save();
    return enviaJson(res, 200, data.servers[serverId]);
  }

  if (url.pathname === '/api/servidores/entrar' && req.method === 'POST') {
    const body = await lerCorpo(req);
    const convite = (body.convite || '').trim();
    const server = Object.values(data.servers).find(s => s.convite === convite);
    if (!server) return enviaJson(res, 404, { erro: 'Convite inválido.' });
    if (!server.membros.includes(usuario.id)) server.membros.push(usuario.id);
    usuario.servidores = usuario.servidores || [];
    if (!usuario.servidores.includes(server.id)) usuario.servidores.push(server.id);
    db.save();
    return enviaJson(res, 200, server);
  }

  const canaisMatch = url.pathname.match(/^\/api\/servidores\/([^/]+)\/canais$/);
  if (canaisMatch && req.method === 'GET') {
    const server = data.servers[canaisMatch[1]];
    if (!server) return enviaJson(res, 404, { erro: 'Servidor não encontrado.' });
    const lista = server.canais.map(cid => data.channels[cid]).filter(Boolean);
    return enviaJson(res, 200, lista);
  }
  if (canaisMatch && req.method === 'POST') {
    const server = data.servers[canaisMatch[1]];
    if (!server) return enviaJson(res, 404, { erro: 'Servidor não encontrado.' });
    const body = await lerCorpo(req);
    const nome = (body.nome || 'novo-canal').trim().slice(0, 40);
    const tipo = body.tipo === 'voz' ? 'voz' : 'texto';
    const canalId = db.id();
    data.channels[canalId] = { id: canalId, serverId: server.id, nome, tipo };
    server.canais.push(canalId);
    db.save();
    return enviaJson(res, 200, data.channels[canalId]);
  }

  const msgsMatch = url.pathname.match(/^\/api\/canais\/([^/]+)\/mensagens$/);
  if (msgsMatch && req.method === 'GET') {
    const canalId = msgsMatch[1];
    const lista = (data.messages[canalId] || []).slice(-200);
    return enviaJson(res, 200, lista);
  }

  const membrosMatch = url.pathname.match(/^\/api\/servidores\/([^/]+)\/membros$/);
  if (membrosMatch && req.method === 'GET') {
    const server = data.servers[membrosMatch[1]];
    if (!server) return enviaJson(res, 404, { erro: 'Servidor não encontrado.' });
    const lista = server.membros.map(uid => data.users[uid]).filter(Boolean).map(u => ({ id: u.id, nome: u.nome }));
    return enviaJson(res, 200, lista);
  }

  if (url.pathname === '/api/upload' && req.method === 'POST') {
    const body = await lerCorpo(req, LIMITE_UPLOAD_BYTES * 1.4); // base64 infla ~33%
    if (body.__estourou) return enviaJson(res, 413, { erro: 'Arquivo muito grande (máx. 6MB).' });
    const tipo = String(body.tipo || '');
    const ext = EXTENSAO_POR_MIME[tipo];
    if (!ext) return enviaJson(res, 400, { erro: 'Tipo de imagem não suportado.' });
    let buffer;
    try { buffer = Buffer.from(String(body.dataBase64 || ''), 'base64'); } catch (e) {
      return enviaJson(res, 400, { erro: 'Dados de imagem inválidos.' });
    }
    if (!buffer.length || buffer.length > LIMITE_UPLOAD_BYTES) {
      return enviaJson(res, 413, { erro: 'Arquivo muito grande (máx. 6MB).' });
    }
    const nomeArquivo = db.id() + ext;
    fs.writeFileSync(path.join(UPLOADS_DIR, nomeArquivo), buffer);
    return enviaJson(res, 200, { url: '/uploads/' + nomeArquivo, nome: String(body.nomeOriginal || 'imagem').slice(0, 80), tipo });
  }

  return enviaJson(res, 404, { erro: 'Rota não encontrada.' });
}

// ---------- servidor HTTP ----------
const MIME_UPLOAD = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

function serveUpload(req, res, urlPath) {
  const nomeArquivo = path.basename(urlPath); // evita ../ saindo da pasta
  const filePath = path.join(UPLOADS_DIR, nomeArquivo);
  if (!filePath.startsWith(UPLOADS_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Não encontrado'); }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_UPLOAD[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=31536000' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith('/api/')) {
    apiRouter(req, res, url).catch((e) => {
      console.error(e);
      enviaJson(res, 500, { erro: 'Erro interno.' });
    });
    return;
  }
  if (url.pathname.startsWith('/uploads/')) {
    return serveUpload(req, res, url.pathname.slice('/uploads/'.length));
  }
  serveStatic(req, res, url.pathname);
});

// ---------- WebSocket: chat em tempo real + sinalização WebRTC ----------
// canalId -> Map(ws -> {userId, nome})
const presencaPorCanal = new Map();

function membrosDoCanal(canalId) {
  const mapa = presencaPorCanal.get(canalId);
  if (!mapa) return [];
  return [...mapa.values()].map(v => ({ id: v.userId, nome: v.nome }));
}

function broadcast(canalId, objeto, ignorarWs) {
  const mapa = presencaPorCanal.get(canalId);
  if (!mapa) return;
  const str = JSON.stringify(objeto);
  for (const ws of mapa.keys()) {
    if (ws === ignorarWs) continue;
    ws.send(str);
  }
}

function removeDeTodosOsCanais(ws) {
  for (const [canalId, mapa] of presencaPorCanal.entries()) {
    if (mapa.has(ws)) {
      const info = mapa.get(ws);
      mapa.delete(ws);
      broadcast(canalId, { tipo: 'presenca_saiu', canalId, usuarioId: info.userId });
      if (mapa.size === 0) presencaPorCanal.delete(canalId);
    }
  }
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  const token = url.searchParams.get('token');
  const userId = tokens.get(token);
  if (!userId) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
  const data = db.load();
  const usuario = data.users[userId];
  if (!usuario) { socket.destroy(); return; }

  const ws = upgrade(req, socket, head);
  if (!ws) { socket.destroy(); return; }

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    const data = db.load();

    if (msg.tipo === 'entrar_canal') {
      const canalId = msg.canalId;
      if (!presencaPorCanal.has(canalId)) presencaPorCanal.set(canalId, new Map());
      const mapa = presencaPorCanal.get(canalId);
      const jaEstava = membrosDoCanal(canalId);
      mapa.set(ws, { userId: usuario.id, nome: usuario.nome });
      ws.send(JSON.stringify({ tipo: 'entrou_canal', canalId, membros: jaEstava }));
      broadcast(canalId, { tipo: 'presenca_entrou', canalId, usuario: { id: usuario.id, nome: usuario.nome } }, ws);
      return;
    }

    if (msg.tipo === 'sair_canal') {
      const mapa = presencaPorCanal.get(msg.canalId);
      if (mapa && mapa.has(ws)) {
        mapa.delete(ws);
        broadcast(msg.canalId, { tipo: 'presenca_saiu', canalId: msg.canalId, usuarioId: usuario.id });
      }
      return;
    }

    if (msg.tipo === 'mensagem') {
      const canalId = msg.canalId;
      const texto = String(msg.texto || '').slice(0, 2000);
      const anexo = msg.anexo && typeof msg.anexo.url === 'string'
        ? { url: msg.anexo.url, nome: String(msg.anexo.nome || 'imagem').slice(0, 80), tipo: String(msg.anexo.tipo || '') }
        : null;
      if (!texto.trim() && !anexo) return; // precisa ter texto OU anexo
      if (!data.messages[canalId]) data.messages[canalId] = [];

      let respostaPreview = null;
      if (msg.respostaPara) {
        const original = data.messages[canalId].find(m => m.id === msg.respostaPara);
        if (original) {
          respostaPreview = {
            id: original.id,
            nome: original.nome,
            texto: original.apagada ? '(mensagem apagada)' : (original.texto || '(imagem)').slice(0, 120),
          };
        }
      }

      const item = {
        id: db.id(), userId: usuario.id, nome: usuario.nome, texto, criadoEm: Date.now(),
        editadoEm: null, apagada: false, respostaPara: respostaPreview, anexo, reacoes: {},
      };
      data.messages[canalId].push(item);
      if (data.messages[canalId].length > 500) data.messages[canalId].shift();
      db.save();
      broadcast(canalId, { tipo: 'mensagem', canalId, mensagem: item });
      return;
    }

    if (msg.tipo === 'editar_mensagem') {
      const lista = data.messages[msg.canalId];
      const item = lista && lista.find(m => m.id === msg.mensagemId);
      if (!item || item.userId !== usuario.id || item.apagada) return;
      const texto = String(msg.texto || '').slice(0, 2000);
      if (!texto.trim()) return;
      item.texto = texto;
      item.editadoEm = Date.now();
      db.save();
      broadcast(msg.canalId, { tipo: 'mensagem_editada', canalId: msg.canalId, mensagemId: item.id, texto: item.texto, editadoEm: item.editadoEm });
      return;
    }

    if (msg.tipo === 'apagar_mensagem') {
      const lista = data.messages[msg.canalId];
      const item = lista && lista.find(m => m.id === msg.mensagemId);
      if (!item || item.userId !== usuario.id || item.apagada) return;
      item.apagada = true;
      item.texto = '';
      item.anexo = null;
      db.save();
      broadcast(msg.canalId, { tipo: 'mensagem_apagada', canalId: msg.canalId, mensagemId: item.id });
      return;
    }

    if (msg.tipo === 'reagir') {
      const lista = data.messages[msg.canalId];
      const item = lista && lista.find(m => m.id === msg.mensagemId);
      const emoji = String(msg.emoji || '').slice(0, 8);
      if (!item || !emoji || item.apagada) return;
      if (!item.reacoes[emoji]) item.reacoes[emoji] = [];
      const posicao = item.reacoes[emoji].indexOf(usuario.id);
      if (posicao === -1) item.reacoes[emoji].push(usuario.id);
      else item.reacoes[emoji].splice(posicao, 1);
      if (item.reacoes[emoji].length === 0) delete item.reacoes[emoji];
      db.save();
      broadcast(msg.canalId, { tipo: 'mensagem_reagida', canalId: msg.canalId, mensagemId: item.id, reacoes: item.reacoes });
      return;
    }

    if (msg.tipo === 'digitando') {
      broadcast(msg.canalId, { tipo: 'usuario_digitando', canalId: msg.canalId, usuarioId: usuario.id, nome: usuario.nome }, ws);
      return;
    }

    // sinalização WebRTC: repassa só para o destinatário dentro do mesmo canal
    if (msg.tipo === 'sinal_webrtc') {
      const mapa = presencaPorCanal.get(msg.canalId);
      if (!mapa) return;
      for (const [destWs, info] of mapa.entries()) {
        if (info.userId === msg.destino) {
          destWs.send(JSON.stringify({
            tipo: 'sinal_webrtc',
            canalId: msg.canalId,
            origem: usuario.id,
            payload: msg.payload,
          }));
        }
      }
      return;
    }
  });

  ws.on('close', () => removeDeTodosOsCanais(ws));
});

db.init().then(() => {
  server.listen(PORT, () => {
    console.log(`Servidor rodando na porta ${PORT}`);
  });
}).catch((err) => {
  console.error('Falha ao iniciar o banco de dados:', err);
  process.exit(1);
});
