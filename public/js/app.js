'use strict';

/* =========================================================
   Estado global
   ========================================================= */
const estado = {
  token: localStorage.getItem('orbe_token') || null,
  usuario: JSON.parse(localStorage.getItem('orbe_usuario') || 'null'),
  servidores: [],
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
}

async function carregarServidores() {
  try {
    estado.servidores = await api('/servidores');
    renderizarServidores();
  } catch (err) {
    toast(err.message);
  }
}

function iniciais(nome) {
  return nome.trim().slice(0, 2).toUpperCase();
}

function renderizarServidores() {
  const ul = document.getElementById('lista-servidores');
  ul.innerHTML = '';
  if (estado.servidores.length === 0) {
    ul.innerHTML = '<p style="color:var(--texto-fraco);padding:20px;text-align:center">Você ainda não está em nenhum servidor. Crie um ou entre com um convite.</p>';
    return;
  }
  for (const s of estado.servidores) {
    const li = document.createElement('li');
    li.className = 'item-servidor';
    li.innerHTML = `
      <div class="servidor-icone">${iniciais(s.nome)}</div>
      <div class="servidor-info"><strong>${escapeHtml(s.nome)}</strong><span>Convite: ${s.convite}</span></div>
    `;
    li.addEventListener('click', () => abrirServidor(s));
    ul.appendChild(li);
  }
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
    toast('Você entrou em ' + server.nome);
  } catch (err) { toast(err.message); }
});

/* =========================================================
   Canais
   ========================================================= */
async function abrirServidor(server) {
  estado.servidorAtual = server;
  document.getElementById('nome-servidor-atual').textContent = server.nome;
  mostrarView('canais');
  try {
    const canais = await api(`/servidores/${server.id}/canais`);
    renderizarCanais(canais);
  } catch (err) { toast(err.message); }
}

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
function garantirWs() {
  if (estado.ws && estado.ws.readyState === WebSocket.OPEN) return Promise.resolve(estado.ws);
  return new Promise((resolve, reject) => {
    const protocolo = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${protocolo}://${location.host}/ws?token=${encodeURIComponent(estado.token)}`);
    ws.addEventListener('open', () => { estado.ws = ws; resolve(ws); });
    ws.addEventListener('message', (ev) => tratarMensagemWs(JSON.parse(ev.data)));
    ws.addEventListener('close', () => {
      if (estado.ws === ws) estado.ws = null;
    });
    ws.addEventListener('error', (e) => reject(e));
  });
}

function tratarMensagemWs(msg) {
  if (msg.tipo === 'mensagem' && estado.canalAtual && msg.canalId === estado.canalAtual.id) {
    adicionarMensagemNaTela(msg.mensagem);
  }
  if (msg.tipo === 'entrou_canal' && estado.canalAtual && msg.canalId === estado.canalAtual.id) {
    // eu entrei: para cada membro já presente, EU inicio a conexão WebRTC
    for (const membro of msg.membros) {
      criarPeer(membro.id, membro.nome, true);
    }
  }
  if (msg.tipo === 'presenca_entrou' && estado.canalAtual && msg.canalId === estado.canalAtual.id && estado.canalAtual.tipo === 'voz') {
    // alguém novo entrou: EU (que já estava) inicio a conexão
    criarPeer(msg.usuario.id, msg.usuario.nome, true);
  }
  if (msg.tipo === 'presenca_saiu') {
    removerPeer(msg.usuarioId);
  }
  if (msg.tipo === 'sinal_webrtc') {
    receberSinal(msg.origem, msg.payload);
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
  try {
    const historico = await api(`/canais/${canal.id}/mensagens`);
    for (const m of historico) adicionarMensagemNaTela(m);
    const ws = await garantirWs();
    ws.send(JSON.stringify({ tipo: 'entrar_canal', canalId: canal.id }));
  } catch (err) { toast(err.message); }
}

function adicionarMensagemNaTela(m) {
  const ul = document.getElementById('lista-mensagens');
  const li = document.createElement('li');
  li.className = 'msg';
  const ehEu = m.userId === estado.usuario.id;
  const hora = new Date(m.criadoEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  li.innerHTML = `
    <div class="autor ${ehEu ? 'eu' : ''}">${escapeHtml(m.nome)}</div>
    <div class="texto">${escapeHtml(m.texto)}</div>
    <div class="hora">${hora}</div>
  `;
  ul.appendChild(li);
  ul.scrollTop = ul.scrollHeight;
}

document.getElementById('form-mensagem').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('input-mensagem');
  const texto = input.value.trim();
  if (!texto || !estado.canalAtual || !estado.ws) return;
  estado.ws.send(JSON.stringify({ tipo: 'mensagem', canalId: estado.canalAtual.id, texto }));
  input.value = '';
});

function sairDoCanalAtual() {
  if (estado.canalAtual && estado.ws) {
    estado.ws.send(JSON.stringify({ tipo: 'sair_canal', canalId: estado.canalAtual.id }));
  }
  if (estado.canalAtual && estado.canalAtual.tipo === 'voz') {
    encerrarChamada();
  }
  estado.canalAtual = null;
}

/* =========================================================
   Chamada de voz/vídeo (WebRTC mesh)
   ========================================================= */
const RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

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
    tile.innerHTML = `<video autoplay playsinline ${local ? 'muted' : ''}></video><div class="sem-cam">${escapeHtml(iniciais(rotulo))}</div><div class="rotulo">${escapeHtml(rotulo)}</div>`;
    grade.appendChild(tile);
  }
  const video = tile.querySelector('video');
  video.srcObject = stream;
  atualizarVisibilidadeCam(id, stream);
}

function atualizarVisibilidadeCam(id, stream) {
  const tile = document.getElementById('tile-' + id);
  if (!tile) return;
  const temCamAtiva = stream.getVideoTracks().some(t => t.enabled);
  tile.querySelector('video').style.display = temCamAtiva ? 'block' : 'none';
  tile.querySelector('.sem-cam').style.display = temCamAtiva ? 'none' : 'flex';
}

function criarPeer(userId, nome, souIniciador) {
  if (estado.peers.has(userId)) return;
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const remoteStream = new MediaStream();
  estado.peers.set(userId, { pc, stream: remoteStream, nome });

  for (const track of estado.localStream.getTracks()) {
    pc.addTrack(track, estado.localStream);
  }

  pc.ontrack = (ev) => {
    remoteStream.addTrack(ev.track);
    adicionarTileVideo(userId, nome, remoteStream, false);
  };

  pc.onicecandidate = (ev) => {
    if (ev.candidate && estado.ws) {
      estado.ws.send(JSON.stringify({
        tipo: 'sinal_webrtc', canalId: estado.canalAtual.id, destino: userId,
        payload: { tipo: 'candidate', candidate: ev.candidate },
      }));
    }
  };

  if (souIniciador) {
    pc.onnegotiationneeded = async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        estado.ws.send(JSON.stringify({
          tipo: 'sinal_webrtc', canalId: estado.canalAtual.id, destino: userId,
          payload: { tipo: 'offer', sdp: pc.localDescription },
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
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    estado.ws.send(JSON.stringify({
      tipo: 'sinal_webrtc', canalId: estado.canalAtual.id, destino: origem,
      payload: { tipo: 'answer', sdp: pc.localDescription },
    }));
  } else if (payload.tipo === 'answer') {
    await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
  } else if (payload.tipo === 'candidate') {
    try { await pc.addIceCandidate(payload.candidate); } catch (e) { /* ignora */ }
  }
}

function removerPeer(userId) {
  const peer = estado.peers.get(userId);
  if (peer) {
    peer.pc.close();
    estado.peers.delete(userId);
  }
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
  botao.classList.add('ativo');
  document.getElementById('status-gravacao').textContent = '⏺ Gravando sua câmera/voz...';
}

function pararGravacaoLocal(silencioso) {
  if (estado.gravadorLocal) {
    try { estado.gravadorLocal.stop(); } catch (e) {}
    estado.gravadorLocal = null;
  }
  const botao = document.getElementById('btn-gravar-local');
  botao.textContent = '⏺ Gravar eu';
  botao.classList.remove('ativo');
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
  botao.classList.add('ativo');
  document.getElementById('status-gravacao').textContent = '⏺ Gravando a chamada inteira...';
}

function pararGravacaoChamada(silencioso) {
  if (estado.gravadorChamada) {
    try { estado.gravadorChamada.stop(); } catch (e) {}
    estado.gravadorChamada = null;
  }
  document.getElementById('btn-gravar-tela').classList.remove('ativo');
}

/* =========================================================
   Boot
   ========================================================= */
if (estado.token && estado.usuario) {
  iniciarApp().catch(() => { localStorage.clear(); mostrarTela('tela-auth'); });
} else {
  mostrarTela('tela-auth');
}
