'use strict';

/* =========================================================
   Estado global
   ========================================================= */
const estado = {
  token: localStorage.getItem('orbe_token') || null,
  usuario: JSON.parse(localStorage.getItem('orbe_usuario') || 'null'),
  servidores: [],
  servidorOficialOculto: false,
  servidorAtual: null,
  canalAtual: null, // {id, nome, tipo, serverId}
  ws: null,
  peers: new Map(), // userId -> { pc, stream, videoEl }
  localStream: null,
  micLigado: true,
  camLigado: false,
  gravadorLocal: null,
  gravadorChamada: null,
  chunksGravacao: [],
  canaisInscritos: new Set(), // canais de texto já "assinados" via WS, pra receber notificação
  membrosServidorAtual: [], // [{id, nome, cargo, online}]
  servidoresInscritos: new Set(),
  membrosOnlineServidor: new Map(),
  respondendoA: null, // {id, nome, texto} da mensagem que está sendo respondida
  editandoId: null, // id da mensagem em edição (input reaproveitado)
  anexoPendente: null, // {dataBase64, tipo, nomeOriginal, urlPreview} antes de enviar
  digitando: new Map(), // userId -> { nome, timer } de quem está digitando no canal aberto
  ultimoEnvioDigitando: 0,
};

/* =========================================================
   Utilidades
   ========================================================= */
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('mostrar');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('mostrar'), 2800);
}

async function api(path, opts = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  if (estado.token) headers['Authorization'] = 'Bearer ' + estado.token;
  const res = await fetch('/api' + path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.erro || 'Erro na requisição.');
  return data;
}

function mostrarTela(id) {
  document.querySelectorAll('.tela').forEach(t => t.classList.remove('ativa'));
  document.getElementById(id).classList.add('ativa');
}

function mostrarView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('ativa'));
  document.getElementById('view-' + id).classList.add('ativa');
}

/* =========================================================
   Autenticação
   ========================================================= */
document.querySelectorAll('.auth-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.auth-tab').forEach(b => b.classList.remove('ativa'));
    btn.classList.add('ativa');
    const alvo = btn.dataset.tab;
    document.getElementById('form-entrar').classList.toggle('oculto', alvo !== 'entrar');
    document.getElementById('form-registrar').classList.toggle('oculto', alvo !== 'registrar');
  });
});

document.getElementById('form-entrar').addEventListener('submit', async (e) => {
  e.preventDefault();
  const erroEl = document.getElementById('entrar-erro');
  erroEl.textContent = '';
  try {
    const nome = document.getElementById('entrar-nome').value;
    const senha = document.getElementById('entrar-senha').value;
    const data = await api('/entrar', { method: 'POST', body: { nome, senha } });
    aoAutenticar(data);
  } catch (err) {
    erroEl.textContent = err.message;
  }
});

document.getElementById('form-registrar').addEventListener('submit', async (e) => {
  e.preventDefault();
  const erroEl = document.getElementById('registrar-erro');
  erroEl.textContent = '';
  try {
    const nome = document.getElementById('registrar-nome').value;
    const senha = document.getElementById('registrar-senha').value;
    const data = await api('/registrar', { method: 'POST', body: { nome, senha } });
    aoAutenticar(data);
  } catch (err) {
    erroEl.textContent = err.message;
  }
});

function aoAutenticar(data) {
  estado.token = data.token;
  estado.usuario = data.usuario;
  localStorage.setItem('orbe_token', data.token);
  localStorage.setItem('orbe_usuario', JSON.stringify(data.usuario));
  iniciarApp();
}

document.getElementById('btn-sair-conta').addEventListener('click', () => {
  localStorage.removeItem('orbe_token');
  localStorage.removeItem('orbe_usuario');
  estado.token = null;
  estado.usuario = null;
  if (estado.ws) estado.ws.close();
  mostrarTela('tela-auth');
});

/* =========================================================
   Navegação (botões voltar)
   ========================================================= */
document.querySelectorAll('.btn-voltar').forEach(btn => {
  btn.addEventListener('click', () => {
    const alvo = btn.dataset.voltar;
    if (alvo === 'servidores') mostrarView('servidores');
    if (alvo === 'canais') {
      sairDoCanalAtual();
      mostrarView('canais');
    }
  });
});

/* =========================================================
   Servidores
   ========================================================= */
async function iniciarApp() {
  mostrarTela('tela-app');
  mostrarView('servidores');
  await carregarServidores();
  pedirPermissaoNotificacao();
  inscreverEmTodosOsCanaisDeTexto().catch(() => {});
}

function notificarMensagem(mensagem) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const corpo = mensagem.texto || (mensagem.anexo ? '📷 Enviou uma imagem' : '');
  const titulo = mensagemMeMenciona(mensagem.texto) ? `${mensagem.nome} mencionou você` : mensagem.nome;
  try {
    const n = new Notification(titulo, { body: corpo, tag: 'orbe-' + mensagem.id });
    n.onclick = () => { window.focus(); n.close(); };
  } catch (e) { /* alguns navegadores podem recusar silenciosamente */ }
}

// Se a aba estava em segundo plano e o usuário volta, o chat aberto pode estar
// desatualizado (mensagens chegaram mas não foram desenhadas). Recarrega.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && estado.canalAtual && estado.canalAtual.tipo === 'texto') {
    api(`/canais/${estado.canalAtual.id}/mensagens`).then(historico => {
      document.getElementById('lista-mensagens').innerHTML = '';
      for (const m of historico) adicionarMensagemNaTela(m);
    }).catch(() => {});
  }
});

function pedirPermissaoNotificacao() {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}

// Entra (via WS) em todos os canais de TEXTO de todos os servidores do usuário,
// só pra poder RECEBER as mensagens e notificar — sem isso o servidor nunca
// manda mensagens de um canal que você não está "olhando" no momento.
async function inscreverEmTodosOsCanaisDeTexto() {
  const ws = await garantirWs();
  for (const server of estado.servidores) {
    if (!estado.servidoresInscritos.has(server.id)) {
      estado.servidoresInscritos.add(server.id);
      ws.send(JSON.stringify({ tipo: 'entrar_servidor', servidorId: server.id }));
    }
    const canais = await api(`/servidores/${server.id}/canais`);
    for (const canal of canais) {
      if (canal.tipo === 'texto' && !estado.canaisInscritos.has(canal.id)) {
        estado.canaisInscritos.add(canal.id);
        ws.send(JSON.stringify({ tipo: 'entrar_canal', canalId: canal.id }));
      }
    }
  }
}

async function carregarServidores() {
  try {
    const [servidores, estadoOficial] = await Promise.all([
      api('/servidores'),
      api('/servidores/oficial/estado'),
    ]);
    estado.servidores = servidores;
    estado.servidorOficialOculto = !!estadoOficial.oculto;
    renderizarServidores();
  } catch (err) {
    toast(err.message);
  }
}

async function ocultarServidorOficial() {
  try {
    await api('/servidores/oficial/ocultar', { method: 'POST' });
    estado.servidorOficialOculto = true;
    const atual = estado.servidorAtual;
    if (atual && atual.oficial) {
      estado.servidorAtual = null;
      mostrarView('servidores');
    }
    estado.servidores = estado.servidores.filter(server => !server.oficial);
    renderizarServidores();
    toast('Comunidade oficial ocultada. Você continua sendo membro.');
  } catch (err) { toast(err.message); }
}

async function mostrarServidorOficial() {
  try {
    await api('/servidores/oficial/mostrar', { method: 'POST' });
    estado.servidorOficialOculto = false;
    await carregarServidores();
    inscreverEmTodosOsCanaisDeTexto().catch(() => {});
    toast('Comunidade oficial restaurada na sua lista.');
  } catch (err) { toast(err.message); }
}

function iniciais(nome) {
  return nome.trim().slice(0, 2).toUpperCase();
}

// Gera uma cor estável a partir do nome (mesmo nome = sempre a mesma cor),
// pra avatares e tiles de vídeo terem identidade visual sem precisar de foto.
function corPorNome(nome) {
  let hash = 0;
  for (let i = 0; i < nome.length; i++) hash = (hash * 31 + nome.charCodeAt(i)) >>> 0;
  const h1 = hash % 360;
  const h2 = (h1 + 55) % 360;
  return `linear-gradient(135deg, hsl(${h1} 80% 62%), hsl(${h2} 80% 55%))`;
}

function renderizarServidores() {
  const ul = document.getElementById('lista-servidores');
  ul.innerHTML = '';
  document.getElementById('btn-mostrar-oficial').hidden = !estado.servidorOficialOculto;
  if (estado.servidores.length === 0) {
    ul.innerHTML = `
      <div class="estado-vazio">
        <div class="icone-vazio">🪐</div>
        <p>Você ainda não está em nenhum servidor visível.<br>Crie um ou entre com um código de convite.</p>
      </div>`;
    return;
  }
  estado.servidores.forEach((s, i) => {
    const li = document.createElement('li');
    li.className = 'item-servidor';
    li.style.animationDelay = (i * 0.05) + 's';
    const qtdMembros = (s.membros || []).length;
    const icone = typeof s.icone === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(s.icone)
      ? `<img src="${s.icone}" alt="">` : iniciais(s.nome);
    li.innerHTML = `
      <div class="servidor-icone" style="background:${s.icone ? 'var(--bg-elevado)' : corPorNome(s.nome)}">${icone}</div>
      <div class="servidor-info"><strong>${escapeHtml(s.nome)}</strong><span>${s.oficial ? 'Comunidade oficial do Orbe · ' : ''}${qtdMembros} ${qtdMembros === 1 ? 'membro' : 'membros'}${s.oficial ? '' : ' · convite ' + escapeHtml(s.convite || '')}</span></div>
      ${s.oficial ? '<button type="button" class="btn-ocultar-servidor" title="Ocultar comunidade oficial">Ocultar</button>' : ''}
      <span class="servidor-seta">›</span>
    `;
    li.addEventListener('click', () => abrirServidor(s));
    const btnOcultar = li.querySelector('.btn-ocultar-servidor');
    if (btnOcultar) btnOcultar.addEventListener('click', (event) => {
      event.stopPropagation();
      ocultarServidorOficial();
    });
    ul.appendChild(li);
  });
}

function escapeHtml(str) {
  const d = document.createElement('div');
  d.textContent = str;
  return d.innerHTML;
}

document.getElementById('btn-criar-servidor').addEventListener('click', async () => {
  const nome = prompt('Nome do novo servidor:');
  if (!nome) return;
  try {
    const server = await api('/servidores', { method: 'POST', body: { nome } });
    estado.servidores.push(server);
    renderizarServidores();
    inscreverEmTodosOsCanaisDeTexto().catch(() => {});
    toast('Servidor criado!');
  } catch (err) { toast(err.message); }
});

document.getElementById('btn-entrar-servidor').addEventListener('click', async () => {
  const convite = prompt('Código de convite:');
  if (!convite) return;
  try {
    const server = await api('/servidores/entrar', { method: 'POST', body: { convite } });
    if (!estado.servidores.find(s => s.id === server.id)) estado.servidores.push(server);
    renderizarServidores();
    inscreverEmTodosOsCanaisDeTexto().catch(() => {});
    toast('Você entrou em ' + server.nome);
  } catch (err) { toast(err.message); }
});

document.getElementById('btn-mostrar-oficial').addEventListener('click', mostrarServidorOficial);

/* =========================================================
   Canais
   ========================================================= */
async function abrirServidor(server) {
  estado.servidorAtual = server;
  document.getElementById('nome-servidor-atual').textContent = server.nome;
  document.getElementById('btn-convite').hidden = !!server.oficial;
  document.getElementById('painel-servidor').hidden = true;
  document.getElementById('btn-info-servidor').setAttribute('aria-expanded', 'false');
  mostrarView('canais');
  try {
    const [canais, membros] = await Promise.all([
      api(`/servidores/${server.id}/canais`),
      api(`/servidores/${server.id}/membros`)
    ]);
    renderizarCanais(canais);
    estado.membrosServidorAtual = membros;
    estado.membrosOnlineServidor.set(server.id, membros.filter(m => m.online));
    renderizarPainelServidor();
  } catch (err) { toast(err.message); }
}

function renderizarPainelServidor() {
  const server = estado.servidorAtual;
  if (!server) return;
  const membros = estado.membrosServidorAtual || [];
  const onlineIds = new Set((estado.membrosOnlineServidor.get(server.id) || []).map(m => m.id));
  document.getElementById('painel-servidor-nome').textContent = server.nome;
  document.getElementById('painel-servidor-descricao').textContent = server.descricao || 'Este servidor ainda não tem descrição.';
  const meuMembro = membros.find(m => m.id === estado.usuario.id);
  document.getElementById('painel-servidor-cargo').textContent = meuMembro ? `Seu cargo: ${rotuloCargo(meuMembro.cargo)}` : '';
  document.getElementById('btn-editar-servidor').hidden = server.dono !== estado.usuario.id;
  const podeCriarCanais = meuMembro && ['dono', 'moderador'].includes(meuMembro.cargo);
  document.getElementById('btn-criar-canal-texto').hidden = !podeCriarCanais;
  document.getElementById('btn-criar-canal-voz').hidden = !podeCriarCanais;
  const avatar = document.getElementById('painel-servidor-icone');
  avatar.innerHTML = '';
  if (server.icone && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(server.icone)) {
    const img = document.createElement('img'); img.src = server.icone; img.alt = 'Ícone do servidor'; avatar.appendChild(img);
  } else { avatar.textContent = iniciais(server.nome); avatar.style.background = corPorNome(server.nome); }
  const online = membros.filter(m => onlineIds.has(m.id));
  const offline = membros.filter(m => !onlineIds.has(m.id));
  document.getElementById('contador-membros-online').textContent = `${online.length} online · ${membros.length} membros`;
  const ul = document.getElementById('lista-membros-servidor');
  ul.innerHTML = '';
  for (const membro of [...online, ...offline]) {
    const li = document.createElement('li'); li.className = 'membro-servidor';
    const cargo = membro.cargo || (membro.id === server.dono ? 'dono' : 'membro');
    const podeEditarCargo = server.dono === estado.usuario.id && membro.id !== server.dono;
    li.innerHTML = `<span class="status-presenca ${onlineIds.has(membro.id) ? 'online' : ''}"></span><span class="membro-nome">${escapeHtml(membro.nome)}</span><span class="badge-cargo ${cargo}">${rotuloCargo(cargo)}</span>${podeEditarCargo ? `<select class="seletor-cargo" data-membro-id="${escapeHtml(membro.id)}" aria-label="Cargo de ${escapeHtml(membro.nome)}"><option value="membro" ${cargo === 'membro' ? 'selected' : ''}>Membro</option><option value="moderador" ${cargo === 'moderador' ? 'selected' : ''}>Moderador</option></select>` : ''}`;
    ul.appendChild(li);
  }
  ul.querySelectorAll('.seletor-cargo').forEach(select => select.addEventListener('change', async () => {
    try {
      await api(`/servidores/${server.id}/membros/${encodeURIComponent(select.dataset.membroId)}/cargo`, { method: 'PATCH', body: { cargo: select.value } });
      const atualizado = await api(`/servidores/${server.id}/membros`);
      estado.membrosServidorAtual = atualizado; renderizarPainelServidor(); toast('Cargo atualizado.');
    } catch (err) { toast(err.message); abrirServidor(server); }
  }));
}

function rotuloCargo(cargo) {
  return cargo === 'dono' ? 'Dono' : cargo === 'moderador' ? 'Moderador' : 'Membro';
}

async function salvarEdicaoServidor(dados) {
  const server = estado.servidorAtual;
  const atualizado = await api(`/servidores/${server.id}`, { method: 'PATCH', body: dados });
  Object.assign(server, atualizado);
  const pos = estado.servidores.findIndex(s => s.id === server.id);
  if (pos >= 0) estado.servidores[pos] = server;
  document.getElementById('nome-servidor-atual').textContent = server.nome;
  renderizarServidores(); renderizarPainelServidor();
}

 document.getElementById('btn-info-servidor').addEventListener('click', () => {
  const painel = document.getElementById('painel-servidor');
  painel.hidden = !painel.hidden;
  document.getElementById('btn-info-servidor').setAttribute('aria-expanded', String(!painel.hidden));
});

document.getElementById('btn-editar-servidor').addEventListener('click', async () => {
  if (!estado.servidorAtual || estado.servidorAtual.dono !== estado.usuario.id) return toast('Somente o dono pode editar o servidor.');
  const nome = prompt('Nome do servidor:', estado.servidorAtual.nome);
  if (nome === null) return;
  const descricao = prompt('Descrição do servidor (até 240 caracteres):', estado.servidorAtual.descricao || '');
  if (descricao === null) return;
  try { await salvarEdicaoServidor({ nome, descricao }); toast('Informações atualizadas.'); }
  catch (err) { toast(err.message); }
});

document.getElementById('painel-servidor-icone').addEventListener('click', () => {
  if (!estado.servidorAtual || estado.servidorAtual.dono !== estado.usuario.id) return toast('Somente o dono pode trocar o ícone.');
  document.getElementById('input-icone-servidor').click();
});

document.getElementById('input-icone-servidor').addEventListener('change', async (ev) => {
  const file = ev.target.files && ev.target.files[0]; ev.target.value = '';
  if (!file) return;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return toast('Escolha uma imagem PNG, JPG ou WebP.');
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(file);
    });
    const img = await new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = reject; image.src = dataUrl; });
    const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 256;
    const ctx = canvas.getContext('2d');
    const scale = Math.min(256 / img.width, 256 / img.height);
    const w = img.width * scale, h = img.height * scale;
    ctx.clearRect(0, 0, 256, 256); ctx.drawImage(img, (256-w)/2, (256-h)/2, w, h);
    const reduzida = canvas.toDataURL('image/webp', 0.78);
    if (reduzida.length > 135000) return toast('A imagem ficou grande demais. Tente outra imagem mais simples.');
    await salvarEdicaoServidor({ icone: reduzida }); toast('Ícone do servidor atualizado.');
  } catch (err) { toast('Não foi possível processar essa imagem.'); }
});

function renderizarCanais(canais) {
  const texto = canais.filter(c => c.tipo === 'texto');
  const voz = canais.filter(c => c.tipo === 'voz');
  const ulTexto = document.getElementById('lista-canais-texto');
  const ulVoz = document.getElementById('lista-canais-voz');
  ulTexto.innerHTML = '';
  ulVoz.innerHTML = '';
  for (const c of texto) {
    const li = document.createElement('li');
    li.className = 'item-canal';
    li.innerHTML = `<span class="marca">#</span> ${escapeHtml(c.nome)}`;
    li.addEventListener('click', () => abrirCanalTexto(c));
    ulTexto.appendChild(li);
  }
  for (const c of voz) {
    const li = document.createElement('li');
    li.className = 'item-canal';
    li.innerHTML = `<span class="marca">🔊</span> ${escapeHtml(c.nome)}`;
    li.addEventListener('click', () => abrirCanalVoz(c));
    ulVoz.appendChild(li);
  }
}

document.getElementById('btn-criar-canal-texto').addEventListener('click', () => criarCanal('texto'));
document.getElementById('btn-criar-canal-voz').addEventListener('click', () => criarCanal('voz'));

async function criarCanal(tipo) {
  const nome = prompt(`Nome do canal de ${tipo}:`);
  if (!nome || !estado.servidorAtual) return;
  try {
    await api(`/servidores/${estado.servidorAtual.id}/canais`, { method: 'POST', body: { nome, tipo } });
    const canais = await api(`/servidores/${estado.servidorAtual.id}/canais`);
    renderizarCanais(canais);
    inscreverEmTodosOsCanaisDeTexto().catch(() => {});
  } catch (err) { toast(err.message); }
}

document.getElementById('btn-convite').addEventListener('click', () => {
  if (!estado.servidorAtual) return;
  const convite = estado.servidorAtual.convite;
  if (navigator.clipboard) navigator.clipboard.writeText(convite).catch(() => {});
  toast('Código de convite: ' + convite + ' (copiado)');
});

/* =========================================================
   WebSocket
   ========================================================= */
let wsConexaoPendente = null;

function garantirWs() {
  if (estado.ws && estado.ws.readyState === WebSocket.OPEN) {
    return Promise.resolve(estado.ws);
  }

  if (estado.ws && estado.ws.readyState === WebSocket.CONNECTING && wsConexaoPendente) {
    return wsConexaoPendente;
  }

  const protocolo = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${protocolo}://${location.host}/ws?token=${encodeURIComponent(estado.token)}`);
  estado.ws = ws;

  let conexao;
  conexao = new Promise((resolve, reject) => {
    let finalizada = false;

    function limparPendente() {
      if (wsConexaoPendente === conexao) wsConexaoPendente = null;
    }

    ws.addEventListener('open', () => {
      if (finalizada) return;
      finalizada = true;
      limparPendente();
      resolve(ws);
    });

    ws.addEventListener('message', (ev) => {
      try {
        tratarMensagemWs(JSON.parse(ev.data));
      } catch (erro) {
        console.error('Erro ao processar mensagem WebSocket:', erro);
      }
    });

    ws.addEventListener('close', () => {
      if (estado.ws === ws) estado.ws = null;
      estado.servidoresInscritos.clear();
      estado.canaisInscritos.clear();

      if (!finalizada) {
        finalizada = true;
        limparPendente();
        reject(new Error('Conexão WebSocket encerrada antes de abrir.'));
      }
    });

    ws.addEventListener('error', () => {
      if (finalizada) return;
      finalizada = true;
      if (estado.ws === ws) estado.ws = null;
      limparPendente();
      reject(new Error('Não foi possível conectar ao servidor.'));
      try { ws.close(); } catch (_) {}
    });
  });

  wsConexaoPendente = conexao;
  return conexao;
}

function tratarMensagemWs(msg) {
  if (msg.tipo === 'entrou_servidor' && msg.servidorId) {
    estado.membrosOnlineServidor.set(msg.servidorId, msg.membrosOnline || []);
    if (estado.servidorAtual && estado.servidorAtual.id === msg.servidorId) renderizarPainelServidor();
  }
  if (msg.tipo === 'membro_online' && msg.servidorId) {
    const lista = estado.membrosOnlineServidor.get(msg.servidorId) || [];
    if (!lista.some(m => m.id === msg.usuario.id)) lista.push(msg.usuario);
    estado.membrosOnlineServidor.set(msg.servidorId, lista);
    if (estado.servidorAtual && estado.servidorAtual.id === msg.servidorId) renderizarPainelServidor();
  }
  if (msg.tipo === 'membro_offline' && msg.servidorId) {
    const lista = (estado.membrosOnlineServidor.get(msg.servidorId) || []).filter(m => m.id !== msg.usuarioId);
    estado.membrosOnlineServidor.set(msg.servidorId, lista);
    if (estado.servidorAtual && estado.servidorAtual.id === msg.servidorId) renderizarPainelServidor();
  }
  if (msg.tipo === 'mensagem') {
    const vendoEsseCanal = estado.canalAtual && msg.canalId === estado.canalAtual.id && !document.hidden;
    if (vendoEsseCanal) {
      adicionarMensagemNaTela(msg.mensagem);
    } else if (msg.mensagem.userId !== estado.usuario.id) {
      notificarMensagem(msg.mensagem);
    }
  }
  if (msg.tipo === 'entrou_canal' && estado.canalAtual && msg.canalId === estado.canalAtual.id && estado.canalAtual.tipo === 'voz') {
    // eu entrei numa chamada: para cada membro já presente, EU inicio a conexão WebRTC
    for (const membro of msg.membros) {
      mostrarTilePendente(membro.id, membro.nome);
      criarPeer(membro.id, membro.nome, true);
    }
  }
  if (msg.tipo === 'presenca_entrou' && estado.canalAtual && msg.canalId === estado.canalAtual.id && estado.canalAtual.tipo === 'voz') {
    // alguém novo entrou: quem inicia a conexão é SEMPRE quem acabou de entrar
    // (ver bloco 'entrou_canal' acima). Eu só espero a oferta chegar por 'sinal_webrtc'.
    // Mostro uma tile vazia já com o nome, pra dar feedback visual de que a pessoa está aqui.
    mostrarTilePendente(msg.usuario.id, msg.usuario.nome);
  }
  if (msg.tipo === 'presenca_saiu') {
    removerPeer(msg.usuarioId);
  }
  if (msg.tipo === 'sinal_webrtc') {
    receberSinal(msg.origem, msg.payload);
  }

  if (msg.tipo === 'mensagem_editada') {
    atualizarMensagemNaTela(msg.mensagemId, (li) => {
      const balao = li.querySelector('.msg-balao');
      if (!balao) return;
      const img = balao.querySelector('.msg-imagem');
      balao.innerHTML = (img ? img.outerHTML : '')
        + (msg.texto ? `<div>${destacarMencoes(escapeHtml(msg.texto))}</div>` : '')
        + '<span class="msg-editado-marca">(editada)</span>';
    });
  }
  if (msg.tipo === 'mensagem_apagada') {
    atualizarMensagemNaTela(msg.mensagemId, (li) => {
      const citacao = li.querySelector('.msg-citacao');
      if (citacao) citacao.remove();
      const balaoAntigo = li.querySelector('.msg-balao');
      if (balaoAntigo) balaoAntigo.outerHTML = '<div class="msg-balao msg-apagada">Mensagem apagada</div>';
      const reacoesWrap = li.querySelector('.msg-reacoes-wrap');
      if (reacoesWrap) reacoesWrap.innerHTML = '';
      const acoes = li.querySelector('.msg-acoes');
      if (acoes) acoes.remove();
    });
  }
  if (msg.tipo === 'mensagem_reagida') {
    atualizarMensagemNaTela(msg.mensagemId, (li) => {
      const wrap = li.querySelector('.msg-reacoes-wrap');
      if (wrap) wrap.innerHTML = renderizarReacoes(msg.mensagemId, msg.reacoes);
    });
  }
  if (msg.tipo === 'usuario_digitando' && estado.canalAtual && msg.canalId === estado.canalAtual.id) {
    registrarDigitando(msg.usuarioId, msg.nome);
  }
}

/* =========================================================
   Chat de texto
   ========================================================= */
async function abrirCanalTexto(canal) {
  sairDoCanalAtual();
  estado.canalAtual = Object.assign({ serverId: estado.servidorAtual.id }, canal);
  document.getElementById('nome-canal-atual').textContent = canal.nome;
  mostrarView('chat');
  document.getElementById('lista-mensagens').innerHTML = '';
  cancelarResposta();
  cancelarEdicao();
  removerAnexoPendente();
  for (const v of estado.digitando.values()) clearTimeout(v.timer);
  estado.digitando.clear();
  atualizarIndicadorDigitando();
  try {
    const historico = await api(`/canais/${canal.id}/mensagens`);
    for (const m of historico) adicionarMensagemNaTela(m);
    const ws = await garantirWs();
    ws.send(JSON.stringify({ tipo: 'entrar_canal', canalId: canal.id }));
  } catch (err) { toast(err.message); }
}

const EMOJIS_RAPIDOS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

// Troca @Nome (de alguém que é membro do servidor atual) por um destaque visual.
// Trabalha em cima do texto JÁ escapado (sem HTML perigoso), então é seguro.
function destacarMencoes(textoEscapado) {
  if (!estado.membrosServidorAtual.length) return textoEscapado;
  const nomes = [...estado.membrosServidorAtual].sort((a, b) => b.nome.length - a.nome.length);
  let resultado = textoEscapado;
  for (const membro of nomes) {
    const nomeEscapado = escapeHtml(membro.nome).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('@' + nomeEscapado + '\\b', 'gi');
    resultado = resultado.replace(re, `<span class="mencao">@${escapeHtml(membro.nome)}</span>`);
  }
  return resultado;
}

function mensagemMeMenciona(texto) {
  if (!estado.usuario) return false;
  const re = new RegExp('@' + estado.usuario.nome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
  return re.test(texto || '');
}

function renderizarReacoes(mensagemId, reacoes) {
  const entradas = Object.entries(reacoes || {});
  if (!entradas.length) return '';
  return `<div class="msg-reacoes">${entradas.map(([emoji, userIds]) => {
    const minha = userIds.includes(estado.usuario.id) ? ' minha' : '';
    return `<button class="reacao-chip${minha}" data-mensagem-id="${mensagemId}" data-emoji="${emoji}">${emoji} ${userIds.length}</button>`;
  }).join('')}</div>`;
}

function fecharMenusDeAcoes() {
  document.querySelectorAll('.menu-acoes').forEach(m => m.remove());
  document.querySelectorAll('.msg.tem-menu-aberto').forEach(li => li.classList.remove('tem-menu-aberto'));
}

function conteudoMensagem(m) {
  if (m.apagada) return '<div class="msg-balao msg-apagada">Mensagem apagada</div>';
  let html = '';
  if (m.respostaPara) {
    html += `<div class="msg-citacao"><strong>${escapeHtml(m.respostaPara.nome)}</strong> · ${escapeHtml(m.respostaPara.texto)}</div>`;
  }
  html += '<div class="msg-balao">';
  if (m.anexo) {
    html += `<img class="msg-imagem" src="${escapeHtml(m.anexo.url)}" alt="${escapeHtml(m.anexo.nome)}" loading="lazy">`;
  }
  if (m.texto) {
    html += `<div>${destacarMencoes(escapeHtml(m.texto))}</div>`;
  }
  if (m.editadoEm) html += '<span class="msg-editado-marca">(editada)</span>';
  html += '</div>';
  return html;
}

function adicionarMensagemNaTela(m) {
  const ul = document.getElementById('lista-mensagens');

  // Evita exibir novamente uma mensagem que já está na lista.
  if (m.id != null && Array.from(ul.children).some(item =>
    item.dataset.mensagemId === String(m.id)
  )) return;

  const ehEu = m.userId === estado.usuario.id;
  const hora = new Date(m.criadoEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  // Agrupa com a mensagem anterior se for da mesma pessoa (visual tipo Discord/WhatsApp)
  const ultimaLi = ul.lastElementChild;
  const agrupar = ultimaLi && ultimaLi.dataset.userId === m.userId && !m.respostaPara;

  const li = document.createElement('li');
  li.className = 'msg' + (ehEu ? ' eu' : '') + (agrupar ? ' agrupada' : '') + (mensagemMeMenciona(m.texto) && !ehEu ? ' me-mencionou' : '');
  li.dataset.userId = m.userId;
  li.dataset.mensagemId = m.id;
  li.dataset.nomeAutor = m.nome;
  li.innerHTML = `
    <div class="msg-avatar" style="background:${corPorNome(m.nome)}">${escapeHtml(iniciais(m.nome))}</div>
    <div class="msg-corpo">
      ${agrupar ? '' : `<div class="autor">${escapeHtml(m.nome)}</div>`}
      ${conteudoMensagem(m)}
      <div class="msg-reacoes-wrap">${renderizarReacoes(m.id, m.reacoes)}</div>
      <div class="hora">${hora}</div>
    </div>
    ${m.apagada ? '' : `<div class="msg-acoes"><button class="btn-abrir-menu" title="Mais opções">⋯</button></div>`}
  `;
  ul.appendChild(li);
  ul.scrollTop = ul.scrollHeight;
}

// Delegação de eventos: a lista é recriada/crescida o tempo todo, então um
// único listener no container cobre as mensagens antigas e as novas.
document.getElementById('lista-mensagens').addEventListener('click', (e) => {
  const chipReacao = e.target.closest('.reacao-chip');
  if (chipReacao) {
    enviarReacao(chipReacao.dataset.mensagemId, chipReacao.dataset.emoji);
    return;
  }
  const botaoMenu = e.target.closest('.btn-abrir-menu');
  if (botaoMenu) {
    e.stopPropagation();
    abrirMenuAcoes(botaoMenu);
    return;
  }
  const imagem = e.target.closest('.msg-imagem');
  if (imagem) {
    window.open(imagem.src, '_blank');
    return;
  }
  fecharMenusDeAcoes();
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.msg-acoes')) fecharMenusDeAcoes();
});

function abrirMenuAcoes(botao) {
  fecharMenusDeAcoes();
  const li = botao.closest('.msg');
  li.classList.add('tem-menu-aberto');
  const mensagemId = li.dataset.mensagemId;
  const ehEu = li.classList.contains('eu');

  const menu = document.createElement('div');
  menu.className = 'menu-acoes';
  menu.innerHTML = `
    <div class="menu-acoes-emojis">${EMOJIS_RAPIDOS.map(em => `<button data-emoji="${em}">${em}</button>`).join('')}</div>
    <button data-acao="responder">↩ Responder</button>
    ${ehEu ? '<button data-acao="editar">✎ Editar</button>' : ''}
    ${ehEu ? '<button data-acao="apagar" class="perigo">🗑 Apagar</button>' : ''}
  `;
  menu.addEventListener('click', (e) => {
    const emojiBtn = e.target.closest('[data-emoji]');
    if (emojiBtn) { enviarReacao(mensagemId, emojiBtn.dataset.emoji); fecharMenusDeAcoes(); return; }
    const acaoBtn = e.target.closest('[data-acao]');
    if (!acaoBtn) return;
    if (acaoBtn.dataset.acao === 'responder') iniciarResposta(mensagemId);
    if (acaoBtn.dataset.acao === 'editar') iniciarEdicao(mensagemId);
    if (acaoBtn.dataset.acao === 'apagar') apagarMensagem(mensagemId);
    fecharMenusDeAcoes();
  });
  botao.closest('.msg-acoes').appendChild(menu);
}

function enviarReacao(mensagemId, emoji) {
  if (!estado.ws || !estado.canalAtual) return;
  estado.ws.send(JSON.stringify({ tipo: 'reagir', canalId: estado.canalAtual.id, mensagemId, emoji }));
}

function iniciarResposta(mensagemId) {
  const li = document.querySelector(`.msg[data-mensagem-id="${mensagemId}"]`);
  if (!li) return;
  const nome = li.dataset.nomeAutor;
  const balao = li.querySelector('.msg-balao');
  const textoPreview = (balao ? balao.textContent : '').slice(0, 100);
  estado.respondendoA = { id: mensagemId, nome: nome || '...', texto: textoPreview };
  cancelarEdicao();
  document.getElementById('barra-resposta-nome').textContent = estado.respondendoA.nome;
  document.getElementById('barra-resposta-texto').textContent = textoPreview;
  document.getElementById('barra-resposta').classList.remove('oculto');
  document.getElementById('input-mensagem').focus();
}

document.getElementById('btn-cancelar-resposta').addEventListener('click', () => {
  estado.respondendoA = null;
  document.getElementById('barra-resposta').classList.add('oculto');
});

function iniciarEdicao(mensagemId) {
  const li = document.querySelector(`.msg[data-mensagem-id="${mensagemId}"]`);
  if (!li) return;
  const balao = li.querySelector('.msg-balao');
  // pega só o texto puro (ignora marcação de "(editada)" e citação)
  const clone = balao.cloneNode(true);
  clone.querySelectorAll('.msg-editado-marca, .msg-imagem').forEach(n => n.remove());
  cancelarResposta();
  estado.editandoId = mensagemId;
  document.getElementById('barra-edicao').classList.remove('oculto');
  const input = document.getElementById('input-mensagem');
  input.value = clone.textContent.trim();
  input.focus();
}

function cancelarResposta() {
  estado.respondendoA = null;
  document.getElementById('barra-resposta').classList.add('oculto');
}
function cancelarEdicao() {
  estado.editandoId = null;
  document.getElementById('barra-edicao').classList.add('oculto');
  document.getElementById('input-mensagem').value = '';
}
document.getElementById('btn-cancelar-edicao').addEventListener('click', cancelarEdicao);

function apagarMensagem(mensagemId) {
  if (!estado.ws || !estado.canalAtual) return;
  if (!confirm('Apagar esta mensagem?')) return;
  estado.ws.send(JSON.stringify({ tipo: 'apagar_mensagem', canalId: estado.canalAtual.id, mensagemId }));
}

function atualizarMensagemNaTela(mensagemId, aplicar) {
  const li = document.querySelector(`.msg[data-mensagem-id="${mensagemId}"]`);
  if (!li) return;
  aplicar(li);
}

document.getElementById('form-mensagem').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('input-mensagem');
  const texto = input.value.trim();
  if (!estado.canalAtual || !estado.ws) return;

  if (estado.editandoId) {
    if (!texto) return;
    estado.ws.send(JSON.stringify({ tipo: 'editar_mensagem', canalId: estado.canalAtual.id, mensagemId: estado.editandoId, texto }));
    cancelarEdicao();
    return;
  }

  if (!texto && !estado.anexoPendente) return;

  let anexo = null;
  if (estado.anexoPendente) {
    const pendente = estado.anexoPendente;
    const botaoEnviar = document.querySelector('.barra-mensagem button[type="submit"]');
    botaoEnviar.disabled = true;
    try {
      anexo = await api('/upload', { method: 'POST', body: { dataBase64: pendente.dataBase64, tipo: pendente.tipo, nomeOriginal: pendente.nomeOriginal } });
    } catch (err) {
      toast(err.message);
      botaoEnviar.disabled = false;
      return;
    }
    botaoEnviar.disabled = false;
  }

  estado.ws.send(JSON.stringify({
    tipo: 'mensagem', canalId: estado.canalAtual.id, texto,
    respostaPara: estado.respondendoA ? estado.respondendoA.id : null,
    anexo,
  }));
  input.value = '';
  cancelarResposta();
  removerAnexoPendente();
});

/* --- anexar imagem --- */
document.getElementById('btn-anexar').addEventListener('click', () => {
  document.getElementById('input-arquivo').click();
});

document.getElementById('input-arquivo').addEventListener('change', (e) => {
  const arquivo = e.target.files[0];
  e.target.value = ''; // permite escolher o mesmo arquivo de novo depois
  if (!arquivo) return;
  if (arquivo.size > 6 * 1024 * 1024) {
    toast('Imagem muito grande (máx. 6MB).');
    return;
  }
  const leitor = new FileReader();
  leitor.onload = () => {
    const resultado = leitor.result; // "data:image/png;base64,AAAA..."
    const base64 = resultado.slice(resultado.indexOf(',') + 1);
    estado.anexoPendente = { dataBase64: base64, tipo: arquivo.type, nomeOriginal: arquivo.name };
    document.getElementById('preview-anexo-img').src = resultado;
    document.getElementById('preview-anexo').classList.remove('oculto');
  };
  leitor.readAsDataURL(arquivo);
});

function removerAnexoPendente() {
  estado.anexoPendente = null;
  document.getElementById('preview-anexo').classList.add('oculto');
  document.getElementById('preview-anexo-img').src = '';
}
document.getElementById('btn-remover-anexo').addEventListener('click', removerAnexoPendente);

/* --- "fulano está digitando..." --- */
document.getElementById('input-mensagem').addEventListener('input', () => {
  if (!estado.ws || !estado.canalAtual || estado.editandoId) return;
  const agora = Date.now();
  if (agora - estado.ultimoEnvioDigitando < 2500) return;
  estado.ultimoEnvioDigitando = agora;
  estado.ws.send(JSON.stringify({ tipo: 'digitando', canalId: estado.canalAtual.id }));
});

function atualizarIndicadorDigitando() {
  const el = document.getElementById('indicador-digitando');
  const nomes = [...estado.digitando.values()].map(v => v.nome);
  if (!nomes.length) { el.classList.remove('mostrar'); return; }
  const texto = nomes.length === 1 ? `${nomes[0]} está digitando...` : `${nomes.join(', ')} estão digitando...`;
  el.textContent = texto;
  el.classList.add('mostrar');
}

function registrarDigitando(usuarioId, nome) {
  if (usuarioId === estado.usuario.id) return;
  const existente = estado.digitando.get(usuarioId);
  if (existente) clearTimeout(existente.timer);
  const timer = setTimeout(() => {
    estado.digitando.delete(usuarioId);
    atualizarIndicadorDigitando();
  }, 3500);
  estado.digitando.set(usuarioId, { nome, timer });
  atualizarIndicadorDigitando();
}

function sairDoCanalAtual() {
  // Canais de TEXTO continuam "inscritos" (não mandamos sair_canal) pra
  // continuar recebendo notificação de mensagem mesmo fora da tela do chat.
  // Canais de VOZ precisam sair de verdade, senão a chamada não encerra.
  if (estado.canalAtual && estado.canalAtual.tipo === 'voz' && estado.ws) {
    estado.ws.send(JSON.stringify({ tipo: 'sair_canal', canalId: estado.canalAtual.id }));
    encerrarChamada();
  }
  estado.canalAtual = null;
}

/* =========================================================
   Chamada de voz/vídeo (WebRTC mesh)
   ========================================================= */
// Além do STUN, incluímos um servidor TURN público gratuito (Open Relay Project)
// como retransmissor de reserva. Sem TURN, celulares em redes diferentes/mais
// restritas costumam ficar travados em "conectando" pra sempre, porque STUN
// sozinho não consegue furar todo tipo de roteador/operadora.
const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:openrelay.metered.ca:80' },
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
  ],
};

async function abrirCanalVoz(canal) {
  sairDoCanalAtual();
  estado.canalAtual = Object.assign({ serverId: estado.servidorAtual.id }, canal);
  document.getElementById('nome-canal-voz-atual').textContent = canal.nome;
  mostrarView('chamada');
  document.getElementById('grade-video').innerHTML = '';
  document.getElementById('status-gravacao').textContent = '';

  try {
    estado.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
  } catch (err) {
    toast('Não foi possível acessar microfone/câmera: ' + err.message);
    estado.localStream = new MediaStream(); // segue sem mídia local
  }

  estado.camLigado = false;
  estado.localStream.getVideoTracks().forEach(t => t.enabled = false);
  estado.micLigado = true;

  adicionarTileVideo('local', estado.usuario.nome + ' (você)', estado.localStream, true);

  const ws = await garantirWs();
  ws.send(JSON.stringify({ tipo: 'entrar_canal', canalId: canal.id }));
}

function adicionarTileVideo(id, rotulo, stream, local) {
  const grade = document.getElementById('grade-video');
  let tile = document.getElementById('tile-' + id);
  if (!tile) {
    tile = document.createElement('div');
    tile.className = 'video-tile';
    tile.id = 'tile-' + id;
    tile.innerHTML = `<video autoplay playsinline ${local ? 'muted' : ''}></video><div class="sem-cam" style="background:${corPorNome(rotulo)}">${escapeHtml(iniciais(rotulo))}</div><div class="anel-fala"></div><div class="rotulo">${escapeHtml(rotulo)}</div>`;
    grade.appendChild(tile);
  }
  tile.querySelector('.rotulo').textContent = rotulo;
  const video = tile.querySelector('video');
  video.srcObject = stream;
  tentarTocarVideo(video);
  atualizarVisibilidadeCam(id, stream);
  monitorarVolume(id, stream);
}

// Detecta quando a pessoa está falando (volume do microfone acima de um limiar)
// e acende um anel/brilho na tile dela — dá vida pra chamada e ajuda a saber
// quem está com o áudio ativo de verdade.
const monitoresDeVolume = new Map(); // id -> { ctx, raf }

function monitorarVolume(id, stream) {
  if (monitoresDeVolume.has(id)) pararMonitorVolume(id);
  if (!stream.getAudioTracks().length) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const origem = ctx.createMediaStreamSource(stream);
    const analisador = ctx.createAnalyser();
    analisador.fftSize = 512;
    origem.connect(analisador);
    const dados = new Uint8Array(analisador.frequencyBinCount);
    let raf;
    function passo() {
      analisador.getByteFrequencyData(dados);
      const media = dados.reduce((a, b) => a + b, 0) / dados.length;
      const tile = document.getElementById('tile-' + id);
      if (tile) tile.classList.toggle('falando', media > 14);
      raf = requestAnimationFrame(passo);
    }
    passo();
    monitoresDeVolume.set(id, { ctx, raf });
  } catch (e) { /* alguns navegadores podem recusar, segue sem o efeito */ }
}

function pararMonitorVolume(id) {
  const m = monitoresDeVolume.get(id);
  if (m) {
    cancelAnimationFrame(m.raf);
    m.ctx.close().catch(() => {});
    monitoresDeVolume.delete(id);
  }
}

// Navegadores (principalmente no celular) bloqueiam áudio/vídeo autoplay sem
// uma interação direta do usuário. Tentamos tocar, e se for bloqueado, ficamos
// esperando o próximo toque na tela da chamada pra tentar de novo.
function tentarTocarVideo(video) {
  const resultado = video.play();
  if (resultado && resultado.catch) {
    resultado.catch(() => {
      document.getElementById('view-chamada').addEventListener('click', function tentarDeNovo() {
        video.play().catch(() => {});
      }, { once: true });
      document.getElementById('status-gravacao').textContent = 'Toque na tela para ativar áudio/vídeo da chamada.';
    });
  }
}

function mostrarTilePendente(id, rotulo) {
  const grade = document.getElementById('grade-video');
  if (document.getElementById('tile-' + id)) return;
  const tile = document.createElement('div');
  tile.className = 'video-tile';
  tile.id = 'tile-' + id;
  tile.innerHTML = `<video autoplay playsinline></video><div class="sem-cam">${escapeHtml(iniciais(rotulo))}</div><div class="rotulo">${escapeHtml(rotulo)} · conectando...</div>`;
  tile.querySelector('video').style.display = 'none';
  grade.appendChild(tile);
}

function atualizarVisibilidadeCam(id, stream) {
  const tile = document.getElementById('tile-' + id);
  if (!tile) return;
  const temCamAtiva = stream.getVideoTracks().some(t => t.enabled);
  tile.querySelector('video').style.display = temCamAtiva ? 'block' : 'none';
  tile.querySelector('.sem-cam').style.display = temCamAtiva ? 'none' : 'flex';
}

function tipoDoCandidato(candidateStr) {
  const m = /typ (\w+)/.exec(candidateStr || '');
  return m ? m[1] : null;
}

function atualizarRotuloConexao(userId, texto) {
  const tile = document.getElementById('tile-' + userId);
  if (tile) tile.querySelector('.rotulo').textContent = texto;
}

function criarPeer(userId, nome, souIniciador) {
  if (estado.peers.has(userId)) return;
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const remoteStream = new MediaStream();
  // candidatosPendentes: guarda candidatos ICE que chegam ANTES da gente
  // conseguir aplicar a oferta/resposta remota — se tentar aplicar direto
  // nessa hora o navegador recusa (e a chamada trava em "conectando" pra
  // sempre). Guardamos e aplicamos depois que a descrição remota é setada.
  const diagnostico = { local: { host: 0, srflx: 0, relay: 0, prflx: 0 }, remoto: { host: 0, srflx: 0, relay: 0, prflx: 0 } };
  estado.peers.set(userId, { pc, stream: remoteStream, nome, candidatosPendentes: [], diagnostico });

  // Se depois de alguns segundos ainda não conectou, mostra na tela que tipo de
  // candidato de rede foi encontrado — isso diz se o problema é STUN, TURN, ou
  // se nenhum lado está nem gerando candidato nenhum.
  const timerDiagnostico = setTimeout(() => {
    if (pc.iceConnectionState === 'checking' || pc.iceConnectionState === 'new') {
      const d = diagnostico;
      atualizarRotuloConexao(userId, `${nome} · sem conectar (eu: h${d.local.host} s${d.local.srflx} r${d.local.relay} / ele: h${d.remoto.host} s${d.remoto.srflx} r${d.remoto.relay})`);
    }
  }, 7000);
  pc.addEventListener('iceconnectionstatechange', () => {
    if (pc.iceConnectionState !== 'checking' && pc.iceConnectionState !== 'new') clearTimeout(timerDiagnostico);
  });

  for (const track of estado.localStream.getTracks()) {
    pc.addTrack(track, estado.localStream);
  }

  pc.ontrack = (ev) => {
    remoteStream.addTrack(ev.track);
    adicionarTileVideo(userId, nome, remoteStream, false);
  };

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      const tipoCand = tipoDoCandidato(ev.candidate.candidate);
      if (tipoCand) diagnostico.local[tipoCand] = (diagnostico.local[tipoCand] || 0) + 1;
    }
    if (ev.candidate && estado.ws) {
      // IMPORTANTE: nunca mandar o objeto RTCIceCandidate inteiro pro JSON.stringify —
      // em vários navegadores ele serializa como {} (vazio), porque os campos são
      // "getters" herdados, não propriedades próprias do objeto. Extraímos na mão.
      estado.ws.send(JSON.stringify({
        tipo: 'sinal_webrtc', canalId: estado.canalAtual.id, destino: userId,
        payload: {
          tipo: 'candidate',
          candidate: {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
            usernameFragment: ev.candidate.usernameFragment,
          },
        },
      }));
    }
  };

  pc.oniceconnectionstatechange = () => {
    const estadoIce = pc.iceConnectionState;
    if (estadoIce === 'connected' || estadoIce === 'completed') {
      atualizarRotuloConexao(userId, nome);
    } else if (estadoIce === 'checking') {
      atualizarRotuloConexao(userId, nome + ' · conectando...');
    } else if (estadoIce === 'failed') {
      atualizarRotuloConexao(userId, nome + ' · falhou, tentando de novo...');
      if (souIniciador && pc.restartIce) {
        try { pc.restartIce(); } catch (e) { /* navegador não suporta */ }
      }
    } else if (estadoIce === 'disconnected') {
      atualizarRotuloConexao(userId, nome + ' · instável...');
    }
  };

  if (souIniciador) {
    pc.onnegotiationneeded = async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        // mesmo cuidado aqui: manda só {type, sdp} puro, nunca o objeto inteiro.
        estado.ws.send(JSON.stringify({
          tipo: 'sinal_webrtc', canalId: estado.canalAtual.id, destino: userId,
          payload: { tipo: 'offer', sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } },
        }));
      } catch (e) { console.error(e); }
    };
  }
}

async function receberSinal(origem, payload) {
  let peer = estado.peers.get(origem);
  if (!peer) {
    criarPeer(origem, 'Participante', false);
    peer = estado.peers.get(origem);
  }
  const pc = peer.pc;
  if (payload.tipo === 'offer') {
    await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
    await esvaziarCandidatosPendentes(peer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    estado.ws.send(JSON.stringify({
      tipo: 'sinal_webrtc', canalId: estado.canalAtual.id, destino: origem,
      payload: { tipo: 'answer', sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } },
    }));
  } else if (payload.tipo === 'answer') {
    await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
    await esvaziarCandidatosPendentes(peer);
  } else if (payload.tipo === 'candidate') {
    const tipoCand = tipoDoCandidato(payload.candidate && payload.candidate.candidate);
    if (tipoCand) peer.diagnostico.remoto[tipoCand] = (peer.diagnostico.remoto[tipoCand] || 0) + 1;
    if (pc.remoteDescription) {
      try { await pc.addIceCandidate(payload.candidate); } catch (e) { /* ignora */ }
    } else {
      peer.candidatosPendentes.push(payload.candidate);
    }
  }
}

async function esvaziarCandidatosPendentes(peer) {
  const lista = peer.candidatosPendentes.splice(0, peer.candidatosPendentes.length);
  for (const candidato of lista) {
    try { await peer.pc.addIceCandidate(candidato); } catch (e) { /* ignora */ }
  }
}

function removerPeer(userId) {
  const peer = estado.peers.get(userId);
  if (peer) {
    peer.pc.close();
    estado.peers.delete(userId);
  }
  pararMonitorVolume(userId);
  const tile = document.getElementById('tile-' + userId);
  if (tile) tile.remove();
}

document.getElementById('btn-toggle-mic').addEventListener('click', (e) => {
  estado.micLigado = !estado.micLigado;
  estado.localStream.getAudioTracks().forEach(t => t.enabled = estado.micLigado);
  e.currentTarget.classList.toggle('ativo', estado.micLigado);
  e.currentTarget.textContent = estado.micLigado ? '🎤' : '🔇';
});

document.getElementById('btn-toggle-cam').addEventListener('click', (e) => {
  estado.camLigado = !estado.camLigado;
  estado.localStream.getVideoTracks().forEach(t => t.enabled = estado.camLigado);
  e.currentTarget.classList.toggle('ativo', estado.camLigado);
  atualizarVisibilidadeCam('local', estado.localStream);
});

document.getElementById('btn-sair-chamada').addEventListener('click', () => {
  sairDoCanalAtual();
  mostrarView('canais');
});

function encerrarChamada() {
  pararGravacaoLocal(true);
  pararGravacaoChamada(true);
  for (const userId of [...estado.peers.keys()]) removerPeer(userId);
  pararMonitorVolume('local');
  if (estado.localStream) {
    estado.localStream.getTracks().forEach(t => t.stop());
    estado.localStream = null;
  }
  document.getElementById('grade-video').innerHTML = '';
}

/* =========================================================
   Gravação — baixa um arquivo de vídeo no final
   ========================================================= */
function baixarBlob(blob, nomeArquivo) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nomeArquivo;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function escolherMimeType() {
  const candidatos = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  for (const c of candidatos) if (MediaRecorder.isTypeSupported(c)) return c;
  return '';
}

/* --- Gravar só a minha câmera/microfone --- */
document.getElementById('btn-gravar-local').addEventListener('click', (e) => {
  if (estado.gravadorLocal) {
    pararGravacaoLocal(false);
  } else {
    iniciarGravacaoLocal(e.currentTarget);
  }
});

function iniciarGravacaoLocal(botao) {
  if (!estado.localStream || estado.localStream.getTracks().length === 0) {
    toast('Sem câmera/microfone para gravar.');
    return;
  }
  const chunks = [];
  const mime = escolherMimeType();
  const rec = new MediaRecorder(estado.localStream, mime ? { mimeType: mime } : undefined);
  rec.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
  rec.onstop = () => {
    const blob = new Blob(chunks, { type: 'video/webm' });
    baixarBlob(blob, `minha-gravacao-${Date.now()}.webm`);
    document.getElementById('status-gravacao').textContent = '';
  };
  rec.start();
  estado.gravadorLocal = rec;
  botao.textContent = '⏹ Parar';
  botao.classList.add('gravando');
  document.getElementById('status-gravacao').textContent = '⏺ Gravando sua câmera/voz...';
}

function pararGravacaoLocal(silencioso) {
  if (estado.gravadorLocal) {
    try { estado.gravadorLocal.stop(); } catch (e) {}
    estado.gravadorLocal = null;
  }
  const botao = document.getElementById('btn-gravar-local');
  botao.textContent = '⏺ Gravar eu';
  botao.classList.remove('gravando');
}

/* --- Gravar a "tela" da chamada (todos os vídeos + áudio de todos) --- */
let gravacaoChamadaCtx = null;

document.getElementById('btn-gravar-tela').addEventListener('click', (e) => {
  if (estado.gravadorChamada) {
    pararGravacaoChamada(false);
  } else {
    iniciarGravacaoChamada(e.currentTarget);
  }
});

function iniciarGravacaoChamada(botao) {
  const grade = document.getElementById('grade-video');
  if (!grade.querySelector('video')) {
    toast('Entre numa chamada antes de gravar.');
    return;
  }

  // --- vídeo: desenha todas as tiles num canvas em loop ---
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 540;
  const ctx = canvas.getContext('2d');
  let ativo = true;

  function desenhar() {
    if (!ativo) return;
    const videos = [...grade.querySelectorAll('.video-tile')];
    ctx.fillStyle = '#0b0d14';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const n = Math.max(videos.length, 1);
    const colunas = Math.ceil(Math.sqrt(n));
    const linhas = Math.ceil(n / colunas);
    const larguraCel = canvas.width / colunas;
    const alturaCel = canvas.height / linhas;
    videos.forEach((tile, i) => {
      const video = tile.querySelector('video');
      const col = i % colunas;
      const lin = Math.floor(i / colunas);
      const x = col * larguraCel, y = lin * alturaCel;
      if (video && video.style.display !== 'none' && video.videoWidth > 0) {
        ctx.drawImage(video, x + 4, y + 4, larguraCel - 8, alturaCel - 8);
      } else {
        ctx.fillStyle = '#191c28';
        ctx.fillRect(x + 4, y + 4, larguraCel - 8, alturaCel - 8);
        ctx.fillStyle = '#8b90a8';
        ctx.font = 'bold 28px sans-serif';
        ctx.textAlign = 'center';
        const rotulo = tile.querySelector('.rotulo');
        ctx.fillText(rotulo ? rotulo.textContent : '', x + larguraCel / 2, y + alturaCel / 2);
      }
    });
    requestAnimationFrame(desenhar);
  }
  desenhar();

  const streamVideo = canvas.captureStream(30);

  // --- áudio: mixa meu microfone + áudio de todos os participantes remotos ---
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  gravacaoChamadaCtx = new AudioCtx();
  const destino = gravacaoChamadaCtx.createMediaStreamDestination();
  function conectarAudio(stream) {
    if (!stream || stream.getAudioTracks().length === 0) return;
    try {
      const fonte = gravacaoChamadaCtx.createMediaStreamSource(stream);
      fonte.connect(destino);
    } catch (e) { /* stream pode já estar conectado ou vazio */ }
  }
  conectarAudio(estado.localStream);
  for (const peer of estado.peers.values()) conectarAudio(peer.stream);

  const streamFinal = new MediaStream([...streamVideo.getVideoTracks(), ...destino.stream.getAudioTracks()]);

  const chunks = [];
  const mime = escolherMimeType();
  const rec = new MediaRecorder(streamFinal, mime ? { mimeType: mime } : undefined);
  rec.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
  rec.onstop = () => {
    ativo = false;
    const blob = new Blob(chunks, { type: 'video/webm' });
    baixarBlob(blob, `chamada-${Date.now()}.webm`);
    document.getElementById('status-gravacao').textContent = '';
    if (gravacaoChamadaCtx) { gravacaoChamadaCtx.close(); gravacaoChamadaCtx = null; }
  };
  rec.start();
  estado.gravadorChamada = rec;
  botao.classList.add('gravando');
  document.getElementById('status-gravacao').textContent = '⏺ Gravando a chamada inteira...';
}

function pararGravacaoChamada(silencioso) {
  if (estado.gravadorChamada) {
    try { estado.gravadorChamada.stop(); } catch (e) {}
    estado.gravadorChamada = null;
  }
  document.getElementById('btn-gravar-tela').classList.remove('gravando');
}

/* =========================================================
   Boot
   ========================================================= */
if (estado.token && estado.usuario) {
  iniciarApp().catch(() => { localStorage.clear(); mostrarTela('tela-auth'); });
} else {
  mostrarTela('tela-auth');
}
