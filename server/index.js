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

function normalizaServidor(server) {
  if (!Array.isArray(server.membros)) server.membros = [];
  if (!Array.isArray(server.canais)) server.canais = [];
  if (!server.descricao) server.descricao = '';
  if (typeof server.icone !== 'string') server.icone = '';
  if (!server.cargos || typeof server.cargos !== 'object') server.cargos = {};
  for (const uid of server.membros) {
    if (uid === server.dono) server.cargos[uid] = 'dono';
    else if (!['moderador', 'membro'].includes(server.cargos[uid])) server.cargos[uid] = 'membro';
  }
  return server;
}

function cargoDoUsuario(server, userId) {
  normalizaServidor(server);
  if (server.dono === userId) return 'dono';
  return server.cargos[userId] === 'moderador' ? 'moderador' : 'membro';
}

function ehMembro(server, userId) {
  return !!server && Array.isArray(server.membros) && server.membros.includes(userId);
}

function podeCriarCanal(server, userId) {
  return ehMembro(server, userId) && ['dono', 'moderador'].includes(cargoDoUsuario(server, userId));
}

// ---------- comunidade oficial do Orbe ----------
const NOME_SERVIDOR_OFICIAL = 'Orbe • Comunidade Oficial';

function garantirEstruturaServidorOficial(data) {
  data.meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
  data.users = data.users || {};
  data.servers = data.servers || {};
  data.channels = data.channels || {};
  data.messages = data.messages || {};

  const idAnterior = data.meta.servidorOficialId || null;
  let serverId = idAnterior || 'orbe-comunidade-oficial';
  if (data.servers[serverId] && !data.servers[serverId].oficial) {
    serverId = db.id();
  }
  data.meta.servidorOficialId = serverId;

  let server = data.servers[serverId];
  let mudou = idAnterior !== serverId;
  if (!server) {
    server = data.servers[serverId] = {
      id: serverId,
      nome: NOME_SERVIDOR_OFICIAL,
      descricao: 'A comunidade oficial de todos que fazem parte do Orbe.',
      icone: '',
      dono: null,
      convite: null,
      oficial: true,
      canais: [],
      membros: [],
      cargos: {},
    };
    mudou = true;
  }

  if (server.oficial !== true || server.nome !== NOME_SERVIDOR_OFICIAL || server.dono !== null || server.convite !== null) mudou = true;
  server.oficial = true;
  server.nome = NOME_SERVIDOR_OFICIAL;
  server.dono = null;
  server.convite = null;
  normalizaServidor(server);

  const canaisPadrao = [
    ['conversa-geral', 'texto'],
    ['jogos', 'texto'],
    ['criatividade', 'texto'],
    ['sugestoes', 'texto'],
    ['ajuda', 'texto'],
  ];
  if (!server.canais.length) {
    for (const [nome, tipo] of canaisPadrao) {
      const canalId = db.id();
      data.channels[canalId] = { id: canalId, serverId, nome, tipo };
      server.canais.push(canalId);
    }
    mudou = true;
  }

  for (const usuario of Object.values(data.users)) {
    usuario.servidores = Array.isArray(usuario.servidores) ? usuario.servidores : [];
    if (!Array.isArray(usuario.servidoresOcultos)) {
      usuario.servidoresOcultos = [];
      mudou = true;
    }
    if (!server.membros.includes(usuario.id)) {
      server.membros.push(usuario.id);
      mudou = true;
    }
    if (!usuario.servidores.includes(serverId)) {
      usuario.servidores.unshift(serverId);
      mudou = true;
    } else if (usuario.servidores[0] !== serverId) {
      usuario.servidores = [serverId, ...usuario.servidores.filter(id => id !== serverId)];
      mudou = true;
    }
    if (server.cargos[usuario.id] !== 'membro') {
      server.cargos[usuario.id] = 'membro';
      mudou = true;
    }
  }

  return { server, mudou };
}

function adicionarUsuarioAoServidorOficial(data, usuario) {
  const { server } = garantirEstruturaServidorOficial(data);
  usuario.servidores = Array.isArray(usuario.servidores) ? usuario.servidores : [];
  usuario.servidoresOcultos = Array.isArray(usuario.servidoresOcultos) ? usuario.servidoresOcultos : [];
  if (!server.membros.includes(usuario.id)) server.membros.push(usuario.id);
  if (!usuario.servidores.includes(server.id)) usuario.servidores.unshift(server.id);
  else if (usuario.servidores[0] !== server.id) {
    usuario.servidores = [server.id, ...usuario.servidores.filter(id => id !== server.id)];
  }
  server.cargos[usuario.id] = 'membro';
  return server;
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
  for (const server of Object.values(data.servers)) normalizaServidor(server);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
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
    data.users[userId] = { id: userId, nome, senhaHash: hashSenha(senha), criadoEm: Date.now(), servidores: [], servidoresOcultos: [] };
    adicionarUsuarioAoServidorOficial(data, data.users[userId]);
    await db.save();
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
    adicionarUsuarioAoServidorOficial(data, user);
    // Garante que a associação e a migração de contas antigas estejam persistidas.
    await db.save();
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
    const ocultos = new Set(Array.isArray(usuario.servidoresOcultos) ? usuario.servidoresOcultos : []);
    const lista = (usuario.servidores || []).map(sid => data.servers[sid]).filter(server => server && !(server.oficial && ocultos.has(server.id)));
    return enviaJson(res, 200, lista);
  }

  if (url.pathname === '/api/servidores/oficial/estado' && req.method === 'GET') {
    const serverId = data.meta && data.meta.servidorOficialId;
    return enviaJson(res, 200, { oculto: !!(serverId && (usuario.servidoresOcultos || []).includes(serverId)) });
  }

  if (url.pathname === '/api/servidores/oficial/ocultar' && req.method === 'POST') {
    const serverId = data.meta && data.meta.servidorOficialId;
    const server = serverId && data.servers[serverId];
    if (!server || !ehMembro(server, usuario.id)) return enviaJson(res, 404, { erro: 'Comunidade oficial não encontrada.' });
    usuario.servidoresOcultos = Array.isArray(usuario.servidoresOcultos) ? usuario.servidoresOcultos : [];
    if (!usuario.servidoresOcultos.includes(serverId)) usuario.servidoresOcultos.push(serverId);
    await db.save();
    return enviaJson(res, 200, { ok: true, oculto: true });
  }

  if (url.pathname === '/api/servidores/oficial/mostrar' && req.method === 'POST') {
    const serverId = data.meta && data.meta.servidorOficialId;
    const server = serverId && data.servers[serverId];
    if (!server) return enviaJson(res, 404, { erro: 'Comunidade oficial não encontrada.' });
    adicionarUsuarioAoServidorOficial(data, usuario);
    usuario.servidoresOcultos = (usuario.servidoresOcultos || []).filter(id => id !== serverId);
    await db.save();
    return enviaJson(res, 200, { ok: true, oculto: false });
  }

  if (url.pathname === '/api/servidores' && req.method === 'POST') {
    const body = await lerCorpo(req);
    const nome = (body.nome || 'Novo servidor').trim().slice(0, 50);
    const serverId = db.id();
    const convite = crypto.randomBytes(4).toString('hex');
    data.servers[serverId] = { id: serverId, nome, descricao: '', icone: '', dono: usuario.id, convite, canais: [], membros: [usuario.id], cargos: { [usuario.id]: 'dono' } };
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
    normalizaServidor(server);
    if (!server.membros.includes(usuario.id)) server.membros.push(usuario.id);
    server.cargos[usuario.id] = server.dono === usuario.id ? 'dono' : 'membro';
    usuario.servidores = usuario.servidores || [];
    if (!usuario.servidores.includes(server.id)) usuario.servidores.push(server.id);
    db.save();
    return enviaJson(res, 200, server);
  }

  const servidorMatch = url.pathname.match(/^\/api\/servidores\/([^/]+)$/);
  if (servidorMatch && req.method === 'PATCH') {
    const server = data.servers[servidorMatch[1]];
    if (!server) return enviaJson(res, 404, { erro: 'Servidor não encontrado.' });
    if (server.dono !== usuario.id) return enviaJson(res, 403, { erro: 'Somente o dono pode editar o servidor.' });
    const body = await lerCorpo(req);
    if (typeof body.nome === 'string') {
      const nome = body.nome.trim().slice(0, 50);
      if (nome.length < 2) return enviaJson(res, 400, { erro: 'O nome precisa ter ao menos 2 caracteres.' });
      server.nome = nome;
    }
    if (typeof body.descricao === 'string') server.descricao = body.descricao.trim().slice(0, 240);
    if (typeof body.icone === 'string') {
      if (body.icone && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(body.icone) || body.icone.length > 140000)) {
        return enviaJson(res, 400, { erro: 'Ícone inválido ou muito grande.' });
      }
      server.icone = body.icone;
    }
    db.save();
    return enviaJson(res, 200, server);
  }

  const cargoMatch = url.pathname.match(/^\/api\/servidores\/([^/]+)\/membros\/([^/]+)\/cargo$/);
  if (cargoMatch && req.method === 'PATCH') {
    const server = data.servers[cargoMatch[1]];
    const membroId = decodeURIComponent(cargoMatch[2]);
    if (!server) return enviaJson(res, 404, { erro: 'Servidor não encontrado.' });
    if (server.dono !== usuario.id) return enviaJson(res, 403, { erro: 'Somente o dono pode alterar cargos.' });
    if (!ehMembro(server, membroId)) return enviaJson(res, 404, { erro: 'Membro não encontrado.' });
    if (membroId === server.dono) return enviaJson(res, 400, { erro: 'O cargo do dono não pode ser alterado.' });
    const body = await lerCorpo(req);
    if (!['moderador', 'membro'].includes(body.cargo)) return enviaJson(res, 400, { erro: 'Cargo inválido.' });
    server.cargos[membroId] = body.cargo;
    db.save();
    return enviaJson(res, 200, { ok: true, cargo: body.cargo });
  }

  const canaisMatch = url.pathname.match(/^\/api\/servidores\/([^/]+)\/canais$/);
  if (canaisMatch && req.method === 'GET') {
    const server = data.servers[canaisMatch[1]];
    if (!server) return enviaJson(res, 404, { erro: 'Servidor não encontrado.' });
    if (!ehMembro(server, usuario.id)) return enviaJson(res, 403, { erro: 'Você não é membro deste servidor.' });
    const lista = server.canais.map(cid => data.channels[cid]).filter(Boolean);
    return enviaJson(res, 200, lista);
  }
  if (canaisMatch && req.method === 'POST') {
    const server = data.servers[canaisMatch[1]];
    if (!server) return enviaJson(res, 404, { erro: 'Servidor não encontrado.' });
    if (!podeCriarCanal(server, usuario.id)) return enviaJson(res, 403, { erro: 'Somente o dono ou um moderador pode criar canais.' });
    const body = await lerCorpo(req);
    const nome = (body.nome || 'novo-canal').trim().slice(0, 40);
    if (!nome) return enviaJson(res, 400, { erro: 'Informe um nome para o canal.' });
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
    const canal = data.channels[canalId];
    const server = canal && data.servers[canal.serverId];
    if (!canal || !server) return enviaJson(res, 404, { erro: 'Canal não encontrado.' });
    if (!ehMembro(server, usuario.id)) return enviaJson(res, 403, { erro: 'Você não tem acesso a este canal.' });
    const lista = (data.messages[canalId] || []).slice(-200);
    return enviaJson(res, 200, lista);
  }

  const membrosMatch = url.pathname.match(/^\/api\/servidores\/([^/]+)\/membros$/);
  if (membrosMatch && req.method === 'GET') {
    const server = data.servers[membrosMatch[1]];
    if (!server) return enviaJson(res, 404, { erro: 'Servidor não encontrado.' });
    if (!ehMembro(server, usuario.id)) return enviaJson(res, 403, { erro: 'Você não é membro deste servidor.' });
    const onlineIds = new Set(usuariosOnlineNoServidor(server.id));
    const lista = server.membros.map(uid => data.users[uid]).filter(Boolean).map(u => ({ id: u.id, nome: u.nome, cargo: cargoDoUsuario(server, u.id), online: onlineIds.has(u.id) }));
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
// servidorId -> Map(ws -> {userId, nome})
const presencaPorServidor = new Map();

function usuariosOnlineNoServidor(servidorId) {
  const mapa = presencaPorServidor.get(servidorId);
  return mapa ? [...new Set([...mapa.values()].map(v => v.userId))] : [];
}

function broadcastServidor(servidorId, objeto, ignorarWs) {
  const mapa = presencaPorServidor.get(servidorId);
  if (!mapa) return;
  const str = JSON.stringify(objeto);
  for (const ws of mapa.keys()) if (ws !== ignorarWs) ws.send(str);
}

function removeDosServidores(ws) {
  for (const [servidorId, mapa] of presencaPorServidor.entries()) {
    if (!mapa.has(ws)) continue;
    const info = mapa.get(ws); mapa.delete(ws);
    if (![...mapa.values()].some(v => v.userId === info.userId)) {
      broadcastServidor(servidorId, { tipo: 'membro_offline', servidorId, usuarioId: info.userId });
    }
    if (mapa.size === 0) presencaPorServidor.delete(servidorId);
  }
}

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

    if (msg.tipo === 'entrar_servidor') {
      const servidorId = String(msg.servidorId || '');
      const server = data.servers[servidorId];
      if (!server || !ehMembro(server, usuario.id)) return;
      if (!presencaPorServidor.has(servidorId)) presencaPorServidor.set(servidorId, new Map());
      const mapa = presencaPorServidor.get(servidorId);
      const jaOnline = usuariosOnlineNoServidor(servidorId);
      const jaEstavaOnline = jaOnline.includes(usuario.id);
      mapa.set(ws, { userId: usuario.id, nome: usuario.nome });
      ws.send(JSON.stringify({ tipo: 'entrou_servidor', servidorId, membrosOnline: [...new Map([...mapa.values()].map(v => [v.userId, { id: v.userId, nome: v.nome }])).values()] }));
      if (!jaEstavaOnline) broadcastServidor(servidorId, { tipo: 'membro_online', servidorId, usuario: { id: usuario.id, nome: usuario.nome } }, ws);
      return;
    }

    if (msg.tipo === 'entrar_canal') {
      const canalId = msg.canalId;
      const canal = data.channels[canalId];
      const server = canal && data.servers[canal.serverId];
      if (!canal || !server || !ehMembro(server, usuario.id)) return;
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

    if (['mensagem', 'editar_mensagem', 'apagar_mensagem', 'reagir', 'digitando', 'sinal_webrtc'].includes(msg.tipo)) {
      const canal = data.channels[msg.canalId];
      const server = canal && data.servers[canal.serverId];
      if (!canal || !server || !ehMembro(server, usuario.id)) return;
      const mapaPresenca = presencaPorCanal.get(msg.canalId);
      if (!mapaPresenca || !mapaPresenca.has(ws)) return;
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

  ws.on('close', () => { removeDeTodosOsCanais(ws); removeDosServidores(ws); });
});

db.init().then(async () => {
  const data = db.load();
  const oficial = garantirEstruturaServidorOficial(data);
  if (oficial.mudou) await db.save();
  console.log('Comunidade oficial do Orbe pronta.');
  server.listen(PORT, () => {
    console.log(`Servidor rodando na porta ${PORT}`);
  });
}).catch((err) => {
  console.error('Falha ao iniciar o banco de dados:', err);
  process.exit(1);
});
