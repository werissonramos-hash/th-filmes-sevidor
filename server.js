'use strict';
/*
 * TH Filmes e Séries — servidor online
 * Node.js puro, sem dependências externas (só módulos nativos).
 *
 * Como rodar:  node server.js
 * Variáveis de ambiente:
 *   PORT            porta do servidor (padrão: 3000)
 *   ADMIN_PASSWORD  senha da área /admin (se não definir, usa o padrão
 *                   documentado no README e avisa no log — troque!)
 *   DATA_DIR        pasta dos dados (padrão: ./data ao lado deste arquivo)
 */
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

// ---------------------------------------------------------------- config
const PORT = parseInt(process.env.PORT, 10) || 3000;
const SENHA_PADRAO = 'admin123';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || SENHA_PADRAO;
const USANDO_SENHA_PADRAO = !process.env.ADMIN_PASSWORD;
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const DIR_VIDEOS = path.join(DATA_DIR, 'videos');
const DIR_CAPAS = path.join(DATA_DIR, 'capas');
const DIR_TMP = path.join(DATA_DIR, 'tmp');
const ARQUIVO_CATALOGO = path.join(DATA_DIR, 'catalogo.json');
const ARQUIVO_PLANOS = path.join(DATA_DIR, 'planos.json');
const CATEGORIAS = ['filme', 'serie', 'anime'];
const EXT_VIDEO = ['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi'];
const EXT_CAPA = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif',
};

// ---------------------------------------------------------------- catálogo
let catalogo = []; // itens internos (com nome dos arquivos em disco)
let filaEscrita = Promise.resolve(); // serializa alterações no catálogo
// Planos com Pix manual: configurações + assinantes com código de acesso.
let planos = {
  config: { precoMensal: '', chavePix: '', recebedor: '', contato: '' },
  assinantes: [],
};
let filaPlanos = Promise.resolve();

async function prepararPastas() {
  await fsp.mkdir(DIR_VIDEOS, { recursive: true });
  await fsp.mkdir(DIR_CAPAS, { recursive: true });
  await fsp.mkdir(DIR_TMP, { recursive: true });
  try {
    const texto = await fsp.readFile(ARQUIVO_CATALOGO, 'utf8');
    const dados = JSON.parse(texto);
    catalogo = Array.isArray(dados) ? dados : (dados.itens || []);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error('Aviso: não consegui ler catalogo.json (' + e.message + '). Começando vazio.');
    }
    catalogo = [];
    await salvarCatalogo();
  }
  try {
    const texto = await fsp.readFile(ARQUIVO_PLANOS, 'utf8');
    const dados = JSON.parse(texto);
    if (dados && typeof dados === 'object') {
      planos.config = Object.assign(planos.config, dados.config || {});
      planos.assinantes = Array.isArray(dados.assinantes) ? dados.assinantes : [];
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error('Aviso: não consegui ler planos.json (' + e.message + '). Começando vazio.');
    }
    await salvarPlanos();
  }
}

function salvarPlanos() {
  const tarefa = filaPlanos.then(async () => {
    const tmp = ARQUIVO_PLANOS + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(planos, null, 2), 'utf8');
    await fsp.rename(tmp, ARQUIVO_PLANOS);
  });
  filaPlanos = tarefa.catch(() => {});
  return tarefa;
}

// ---------------------------------------------------------------- planos / assinantes (Pix manual)
function configPlanoPublica() {
  return {
    precoMensal: planos.config.precoMensal || '',
    chavePix: planos.config.chavePix || '',
    recebedor: planos.config.recebedor || '',
    contato: planos.config.contato || '',
  };
}
function gerarCodigoAcesso() {
  const alfabeto = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const parte = () => Array.from(crypto.randomBytes(4))
    .map((b) => alfabeto[b % alfabeto.length]).join('');
  let codigo;
  do { codigo = 'TH-' + parte() + '-' + parte(); }
  while (planos.assinantes.some((a) => a.codigo === codigo));
  return codigo;
}
function statusAssinante(a) {
  if (!a) return 'invalida';
  if (a.bloqueado) return 'bloqueada';
  if (!a.vencimento || new Date(a.vencimento).getTime() <= Date.now()) return 'vencida';
  return 'ativa';
}
function assinantePublico(a) {
  return {
    id: a.id, nome: a.nome, contato: a.contato, codigo: a.codigo,
    bloqueado: !!a.bloqueado, vencimento: a.vencimento || null,
    status: statusAssinante(a), criadoEm: a.criadoEm,
  };
}
async function criarAssinante(dados) {
  const nome = String((dados && dados.nome) || '').trim();
  if (!nome) { const e = new Error('Informe o nome do assinante.'); e.status = 400; throw e; }
  const dias = inteiroOuPadrao(dados.dias, 30);
  const ativar = dados.ativar !== false && dados.ativar !== 'false';
  const assinante = {
    id: crypto.randomUUID(),
    nome: nome.slice(0, 120),
    contato: String(dados.contato || '').trim().slice(0, 120),
    codigo: gerarCodigoAcesso(),
    bloqueado: false,
    vencimento: ativar
      ? new Date(Date.now() + dias * 24 * 60 * 60 * 1000).toISOString() : null,
    criadoEm: new Date().toISOString(),
  };
  planos.assinantes.push(assinante);
  await salvarPlanos();
  return assinante;
}
async function aplicarAcaoAssinante(id, acao, dados) {
  const indice = planos.assinantes.findIndex((a) => a.id === id);
  if (indice < 0) { const e = new Error('Assinante não encontrado.'); e.status = 404; throw e; }
  const assinante = planos.assinantes[indice];
  if (acao === 'apagar' || acao === 'remover') {
    planos.assinantes.splice(indice, 1);
    await salvarPlanos();
    return { assinante, removido: true };
  }
  const dias = inteiroOuPadrao(dados && dados.dias, 30);
  if (acao === 'renovar' || acao === 'ativar') {
    const base = Math.max(Date.now(),
      assinante.vencimento ? new Date(assinante.vencimento).getTime() : 0);
    assinante.vencimento = new Date(base + dias * 24 * 60 * 60 * 1000).toISOString();
    assinante.bloqueado = false;
  } else if (acao === 'bloquear') {
    assinante.bloqueado = true;
  } else if (acao === 'desbloquear') {
    assinante.bloqueado = false;
  } else {
    const e = new Error('Ação inválida.'); e.status = 400; throw e;
  }
  await salvarPlanos();
  return { assinante, removido: false };
}
function formatarDataBR(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d) ? '—' : d.toLocaleDateString('pt-BR');
}
function rotuloStatusServidor(a) {
  const st = statusAssinante(a);
  return st === 'ativa' ? '✅ Ativa' : (st === 'bloqueada' ? '⛔ Bloqueada' : '⌛ Vencida');
}
function formatarTamanhoServidor(bytes) {
  if (bytes > 1024 * 1024 * 1024) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes > 1024 * 1024) return (bytes / 1048576).toFixed(1) + ' MB';
  return Math.round(bytes / 1024) + ' KB';
}
// Linhas já prontas no HTML: a lista e os botões existem mesmo sem JS.
// Cada ação é um formulário nativo (POST) com confirmação só como reforço.
function linhasAssinantesHtml() {
  if (!planos.assinantes.length) {
    return '<tr><td colspan="5">Nenhum assinante ainda.</td></tr>';
  }
  return planos.assinantes.map((a) => {
    const base = '/admin/assinantes/' + encodeURIComponent(a.id);
    const bloquear = a.bloqueado ? 'desbloquear' : 'bloquear';
    return '<tr><td>' + escaparHtml(a.nome + (a.contato ? ' (' + a.contato + ')' : '')) +
      '</td><td><strong>' + escaparHtml(a.codigo) + '</strong></td><td>' +
      rotuloStatusServidor(a) + '</td><td>' + formatarDataBR(a.vencimento) + '</td><td>' +
      '<form method="post" action="' + base + '/renovar" style="display:inline">' +
      '<button type="submit" class="secundario">↻ +30 dias</button></form> ' +
      '<form method="post" action="' + base + '/' + bloquear + '" style="display:inline">' +
      '<button type="submit" class="' + (a.bloqueado ? 'secundario' : 'perigo') + '">' +
      (a.bloqueado ? 'Desbloquear' : 'Bloquear') + '</button></form> ' +
      '<form method="post" action="' + base + '/apagar" style="display:inline" ' +
      'onsubmit="return confirm(\'Remover este assinante? ' +
      'O código dele para de funcionar.\')">' +
      '<button type="submit" class="perigo" title="Remover assinante">🗑</button></form>' +
      '</td></tr>';
  }).join('');
}
function linhasCatalogoHtml() {
  const itens = catalogoOrdenado();
  if (!itens.length) return '<tr><td colspan="5">Nenhum item no catálogo ainda.</td></tr>';
  return itens.map((item) => {
    const detalhe = item.temporada ? ('T' + item.temporada + ' E' + item.episodio) : '—';
    return '<tr><td>' + escaparHtml(item.titulo) + '</td><td>' +
      escaparHtml(item.categoria) + '</td><td>' + detalhe + '</td><td>' +
      formatarTamanhoServidor(item.tamanho) + '</td><td>' +
      '<form method="post" action="/admin/item/' + encodeURIComponent(item.id) +
      '/apagar" style="display:inline" onsubmit="return confirm(\'Apagar este item do servidor? O vídeo e a capa serão removidos. Essa ação não tem volta.\')">' +
      '<button type="submit" class="perigo" title="Apagar do servidor">🗑 Apagar</button>' +
      '</form></td></tr>';
  }).join('');
}
function buscarAssinantePorCodigo(codigo) {
  const c = String(codigo || '').trim().toUpperCase();
  if (!c) return null;
  return planos.assinantes.find((a) => String(a.codigo).toUpperCase() === c) || null;
}
function codigoDaRequisicao(req, url) {
  return req.headers['x-access-code'] ||
    (url && (url.searchParams.get('codigo') || url.searchParams.get('acesso'))) || '';
}
// Assistir/baixar online exige assinatura ativa; admin (logado/senha) é livre.
function podeAssistirOnline(req, url) {
  if (estaAutenticado(req)) return true;
  const a = buscarAssinantePorCodigo(codigoDaRequisicao(req, url));
  return !!a && statusAssinante(a) === 'ativa';
}
function negarSemAssinatura(res) {
  return enviarJson(res, 403, {
    ok: false, assinaturaNecessaria: true,
    erro: 'Assinatura necessária para assistir/baixar online. ' +
      'Pague o plano mensal via Pix e use seu código de acesso.',
    plano: configPlanoPublica(),
  });
}
async function lerJsonOuForm(req) {
  const corpo = await lerCorpoPequeno(req);
  if (!corpo) return {};
  if (String(req.headers['content-type'] || '').includes('application/json')) {
    try { return JSON.parse(corpo); } catch (e) { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(corpo));
}


function salvarCatalogo() {
  // Escrita atômica: grava num arquivo temporário e renomeia por cima.
  const tarefa = filaEscrita.then(async () => {
    const tmp = ARQUIVO_CATALOGO + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(catalogo, null, 2), 'utf8');
    await fsp.rename(tmp, ARQUIVO_CATALOGO);
  });
  filaEscrita = tarefa.catch(() => {});
  return tarefa;
}

function itemPublico(item) {
  return {
    id: item.id,
    titulo: item.titulo,
    categoria: item.categoria,
    temporada: item.temporada,
    episodio: item.episodio,
    genero: item.genero,
    capa: item.arquivoCapa ? '/capa/' + item.id : null,
    video: '/video/' + item.id,
    capaUrl: item.arquivoCapa ? '/capa/' + item.id : null,
    videoUrl: '/video/' + item.id,
    downloadUrl: '/download/' + item.id,
    tamanho: item.tamanho,
    nomeOriginal: item.nomeOriginal,
    criadoEm: item.criadoEm,
  };
}

function catalogoOrdenado() {
  return [...catalogo].sort((a, b) =>
    String(a.titulo).localeCompare(String(b.titulo), 'pt-BR') ||
    (a.temporada || 0) - (b.temporada || 0) ||
    (a.episodio || 0) - (b.episodio || 0));
}

// ---------------------------------------------------------------- autenticação
function senhaConfere(tentativa) {
  const a = crypto.createHash('sha256').update(String(tentativa || '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

const SEGREDO_SESSAO = crypto.randomBytes(32); // sessões caem ao reiniciar
function criarTokenSessao() {
  const expira = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const assinatura = crypto.createHmac('sha256', SEGREDO_SESSAO)
    .update(String(expira)).digest('hex');
  return expira + '.' + assinatura;
}
function tokenValido(token) {
  if (!token) return false;
  const [expira, assinatura] = String(token).split('.');
  if (!expira || !assinatura || Number(expira) < Date.now()) return false;
  const esperado = crypto.createHmac('sha256', SEGREDO_SESSAO)
    .update(String(expira)).digest('hex');
  const a = Buffer.from(assinatura);
  const b = Buffer.from(esperado);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function estaAutenticado(req) {
  // 1) cookie de sessão do login em /admin
  const cookies = String(req.headers.cookie || '');
  for (const parte of cookies.split(';')) {
    const [nome, ...resto] = parte.trim().split('=');
    if (nome === 'th_admin' && tokenValido(decodeURIComponent(resto.join('=')))) return true;
  }
  // 2) Cabeçalho X-Admin-Password (usado pelo app ao apagar do catálogo online)
  const senhaCabecalho = req.headers['x-admin-password'];
  if (senhaCabecalho && senhaConfere(senhaCabecalho)) return true;
  // 3) HTTP Basic Auth (útil para curl/testes): usuário "admin", senha = ADMIN_PASSWORD
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Basic ')) {
    const decodificado = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const sep = decodificado.indexOf(':');
    if (sep >= 0 && decodificado.slice(0, sep) === 'admin' &&
        senhaConfere(decodificado.slice(sep + 1))) return true;
  }
  return false;
}

// Limite simples de tentativas de login por IP
const tentativasLogin = new Map();
function loginBloqueado(ip) {
  const reg = tentativasLogin.get(ip);
  return reg && reg.falhas >= 10 && Date.now() - reg.primeira < 15 * 60 * 1000;
}
function registrarFalhaLogin(ip) {
  const agora = Date.now();
  const reg = tentativasLogin.get(ip);
  if (!reg || agora - reg.primeira > 15 * 60 * 1000) {
    tentativasLogin.set(ip, { falhas: 1, primeira: agora });
  } else {
    reg.falhas += 1;
  }
}

// ---------------------------------------------------------------- respostas
function enviarJson(res, status, objeto) {
  const corpo = JSON.stringify(objeto);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(corpo),
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(corpo);
}
function enviarHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  });
  res.end(html);
}
function erroJson(res, status, mensagem) {
  enviarJson(res, status, { ok: false, erro: mensagem });
}

function escaparHtml(texto) {
  return String(texto || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function lerCorpoPequeno(req, limite = 64 * 1024) {
  const partes = [];
  let total = 0;
  for await (const pedaco of req) {
    total += pedaco.length;
    if (total > limite) throw new Error('Corpo muito grande');
    partes.push(pedaco);
  }
  return Buffer.concat(partes).toString('utf8');
}

function inteiroOuPadrao(valor, padrao) {
  const n = parseInt(valor, 10);
  return Number.isFinite(n) && n > 0 ? n : padrao;
}

// ---------------------------------------------------------------- upload multipart (sem dependências)
// Parser em streaming: grava os arquivos em disco pedaço a pedaço, sem
// carregar o vídeo inteiro na memória. Funciona com o formulário do
// navegador e com curl -F.
async function analisarMultipart(req, boundary) {
  const delimitador = Buffer.from('--' + boundary);
  const delimitadorCorpo = Buffer.from('\r\n--' + boundary);
  const campos = {};
  const arquivos = []; // { campo, nomeOriginal, tipo, caminhoTmp, tamanho }
  let buf = Buffer.alloc(0);
  let estado = 'preambulo'; // preambulo -> cabecalhos -> corpo -> fim
  let atual = null; // parte sendo recebida

  async function escreverAtual(dados) {
    if (!dados.length || !atual) return;
    atual.tamanho += dados.length;
    if (atual.fluxo) {
      if (!atual.fluxo.write(dados)) {
        await new Promise((resolve) => atual.fluxo.once('drain', resolve));
      }
    } else {
      if (atual.tamanho > 1024 * 1024) throw new Error('Campo de formulário muito grande');
      atual.pedacos.push(dados);
    }
  }

  async function fecharAtual() {
    if (!atual) return;
    if (atual.fluxo) {
      await new Promise((resolve, reject) => {
        atual.fluxo.end((e) => (e ? reject(e) : resolve()));
      });
      arquivos.push({
        campo: atual.campo, nomeOriginal: atual.nomeOriginal,
        tipo: atual.tipo, caminhoTmp: atual.caminhoTmp, tamanho: atual.tamanho,
      });
    } else {
      campos[atual.campo] = Buffer.concat(atual.pedacos).toString('utf8');
    }
    atual = null;
  }

  function abrirParte(cabecalhosTexto) {
    let campo = '';
    let nomeOriginal = null;
    let tipo = 'application/octet-stream';
    for (const linha of cabecalhosTexto.split('\r\n')) {
      const sep = linha.indexOf(':');
      if (sep < 0) continue;
      const nome = linha.slice(0, sep).trim().toLowerCase();
      const valor = linha.slice(sep + 1).trim();
      if (nome === 'content-disposition') {
        const mNome = /name="([^"]*)"/.exec(valor);
        const mArquivo = /filename="([^"]*)"/.exec(valor);
        if (mNome) campo = mNome[1];
        if (mArquivo) nomeOriginal = mArquivo[1];
      } else if (nome === 'content-type') {
        tipo = valor;
      }
    }
    if (nomeOriginal) {
      const caminhoTmp = path.join(DIR_TMP,
        crypto.randomBytes(12).toString('hex') + '.part');
      atual = {
        campo, nomeOriginal, tipo, caminhoTmp, tamanho: 0,
        fluxo: fs.createWriteStream(caminhoTmp), pedacos: null,
      };
    } else {
      // campo de texto (ou arquivo vazio, quando o usuário não escolheu capa)
      atual = { campo, nomeOriginal: null, tipo, tamanho: 0, fluxo: null, pedacos: [] };
    }
  }

  try {
    for await (const pedaco of req) {
      buf = buf.length ? Buffer.concat([buf, pedaco]) : pedaco;
      let avancou = true;
      while (avancou && estado !== 'fim') {
        avancou = false;
        if (estado === 'preambulo') {
          const idx = buf.indexOf(delimitador);
          if (idx < 0) {
            // guarda só o rabo que pode ser o começo do delimitador
            buf = buf.subarray(Math.max(0, buf.length - delimitador.length));
            break;
          }
          if (buf.length < idx + delimitador.length + 2) break; // espera mais dados
          const depois = buf.subarray(idx + delimitador.length, idx + delimitador.length + 2);
          buf = buf.subarray(idx + delimitador.length + 2);
          estado = depois.toString() === '--' ? 'fim' : 'cabecalhos';
          avancou = true;
        } else if (estado === 'cabecalhos') {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) {
            if (buf.length > 64 * 1024) throw new Error('Cabeçalhos do upload muito grandes');
            break;
          }
          abrirParte(buf.subarray(0, idx).toString('utf8'));
          buf = buf.subarray(idx + 4);
          estado = 'corpo';
          avancou = true;
        } else if (estado === 'corpo') {
          const idx = buf.indexOf(delimitadorCorpo);
          if (idx >= 0) {
            if (buf.length < idx + delimitadorCorpo.length + 2) break; // espera os 2 bytes seguintes
            await escreverAtual(buf.subarray(0, idx));
            await fecharAtual();
            const depois = buf.subarray(
              idx + delimitadorCorpo.length, idx + delimitadorCorpo.length + 2);
            buf = buf.subarray(idx + delimitadorCorpo.length + 2);
            estado = depois.toString() === '--' ? 'fim' : 'cabecalhos';
            avancou = true;
          } else {
            // grava tudo menos o rabo que pode ser início do delimitador
            const seguro = buf.length - (delimitadorCorpo.length - 1);
            if (seguro > 0) {
              await escreverAtual(buf.subarray(0, seguro));
              buf = buf.subarray(seguro);
            }
            break;
          }
        }
      }
    }
  } catch (e) {
    if (atual && atual.fluxo) atual.fluxo.destroy();
    for (const arq of arquivos) await fsp.unlink(arq.caminhoTmp).catch(() => {});
    if (atual && atual.caminhoTmp) await fsp.unlink(atual.caminhoTmp).catch(() => {});
    throw e;
  }
  if (estado !== 'fim') {
    for (const arq of arquivos) await fsp.unlink(arq.caminhoTmp).catch(() => {});
    throw new Error('Upload incompleto ou inválido (multipart mal formado)');
  }
  return { campos, arquivos };
}

async function tratarUpload(req, res, nativo) {
  // No envio nativo (formulário sem JS), volta para /admin com a mensagem
  // perto do botão Enviar; no envio via JS, responde JSON como antes.
  const falhar = (status, mensagem) => {
    if (nativo) {
      const destino = status === 401
        ? '/admin?upload=sessao#upload'
        : '/admin?upload=erro&msg=' + encodeURIComponent(mensagem) + '#upload';
      res.writeHead(302, { Location: destino });
      return res.end();
    }
    return erroJson(res, status, mensagem);
  };
  if (!estaAutenticado(req)) {
    req.resume();
    return falhar( 401, 'Não autorizado. Faça login em /admin.');
  }
  const tipoConteudo = String(req.headers['content-type'] || '');
  const m = /multipart\/form-data\s*;\s*boundary=(.+)$/i.exec(tipoConteudo);
  if (!m) return falhar( 400, 'Envie o formulário como multipart/form-data.');
  const boundary = m[1].trim().replace(/^"|"$/g, '');

  let resultado;
  try {
    resultado = await analisarMultipart(req, boundary);
  } catch (e) {
    return falhar( 400, 'Falha no upload: ' + e.message);
  }
  const { campos, arquivos } = resultado;
  const limparTemporarios = async () => {
    for (const arq of arquivos) await fsp.unlink(arq.caminhoTmp).catch(() => {});
  };

  const titulo = String(campos.titulo || '').trim();
  const categoria = String(campos.categoria || 'filme').trim().toLowerCase();
  const genero = String(campos.genero || '').trim();
  const temporada = inteiroOuPadrao(campos.temporada, 1);
  const episodioInicial = inteiroOuPadrao(
    campos.episodioInicial || campos.episodio, 1);

  const videos = arquivos.filter((a) =>
    ['videos', 'video', 'arquivos'].includes(a.campo) && a.tamanho > 0);
  const capa = arquivos.find((a) => a.campo === 'capa' && a.tamanho > 0) || null;

  if (!titulo) { await limparTemporarios(); return falhar( 400, 'Informe o título.'); }
  if (!CATEGORIAS.includes(categoria)) {
    await limparTemporarios();
    return falhar( 400, 'Categoria inválida. Use filme, serie ou anime.');
  }
  if (!videos.length) {
    await limparTemporarios();
    return falhar( 400, 'Selecione pelo menos um arquivo de vídeo.');
  }
  for (const v of videos) {
    const ext = path.extname(v.nomeOriginal).toLowerCase();
    if (!EXT_VIDEO.includes(ext)) {
      await limparTemporarios();
      return falhar( 400,
        'Formato de vídeo não aceito: ' + v.nomeOriginal +
        '. Use ' + EXT_VIDEO.join(', ') + '.');
    }
  }
  if (capa && !EXT_CAPA.includes(path.extname(capa.nomeOriginal).toLowerCase())) {
    await limparTemporarios();
    return falhar( 400, 'Formato de capa não aceito. Use jpg, png, webp ou gif.');
  }

  // Move os temporários para o lugar definitivo e monta os itens.
  const criados = [];
  const arquivosMovidos = [];
  try {
    let arquivoCapa = null;
    if (capa) {
      arquivoCapa = crypto.randomBytes(10).toString('hex') +
        path.extname(capa.nomeOriginal).toLowerCase();
      const destino = path.join(DIR_CAPAS, arquivoCapa);
      await fsp.rename(capa.caminhoTmp, destino);
      arquivosMovidos.push(destino);
    }
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      const id = crypto.randomUUID();
      const ext = path.extname(v.nomeOriginal).toLowerCase();
      const arquivoVideo = id + ext;
      const destino = path.join(DIR_VIDEOS, arquivoVideo);
      await fsp.rename(v.caminhoTmp, destino);
      arquivosMovidos.push(destino);
      criados.push({
        id,
        titulo,
        categoria,
        temporada: categoria === 'filme' ? null : temporada,
        episodio: categoria === 'filme' ? null : episodioInicial + i,
        genero,
        arquivoVideo,
        arquivoCapa,
        tamanho: v.tamanho,
        nomeOriginal: path.basename(v.nomeOriginal),
        criadoEm: new Date().toISOString(),
      });
    }
  } catch (e) {
    for (const caminho of arquivosMovidos) await fsp.unlink(caminho).catch(() => {});
    await limparTemporarios();
    return falhar( 500, 'Erro ao salvar os arquivos: ' + e.message);
  }

  catalogo.push(...criados);
  await salvarCatalogo();
  console.log('Upload: "' + titulo + '" (' + categoria + ') — ' +
    criados.length + ' arquivo(s).');
  if (nativo) {
    res.writeHead(302, {
      Location: '/admin?upload=ok&n=' + criados.length + '#upload',
    });
    return res.end();
  }
  enviarJson(res, 201, { ok: true, itens: criados.map(itemPublico) });
}

async function tratarExcluir(req, res, id, nativo) {
  if (!estaAutenticado(req)) {
    if (nativo) {
      res.writeHead(302, { Location: '/admin?catalogo=sessao#catalogo' });
      return res.end();
    }
    return erroJson(res, 401, 'Não autorizado.');
  }
  const indice = catalogo.findIndex((i) => i.id === id);
  if (indice < 0) {
    if (nativo) {
      res.writeHead(302, {
        Location: '/admin?catalogo=erro&msg=' +
          encodeURIComponent('Item não encontrado.') + '#catalogo',
      });
      return res.end();
    }
    return erroJson(res, 404, 'Item não encontrado.');
  }
  const [item] = catalogo.splice(indice, 1);
  await salvarCatalogo();
  await fsp.unlink(path.join(DIR_VIDEOS, path.basename(item.arquivoVideo))).catch(() => {});
  // Só apaga a capa se nenhum outro item usa a mesma capa.
  if (item.arquivoCapa &&
      !catalogo.some((i) => i.arquivoCapa === item.arquivoCapa)) {
    await fsp.unlink(path.join(DIR_CAPAS, path.basename(item.arquivoCapa))).catch(() => {});
  }
  if (nativo) {
    res.writeHead(302, {
      Location: '/admin?catalogo=ok&msg=' + encodeURIComponent(
        '🗑 "' + item.titulo + '" apagado do servidor.') + '#catalogo',
    });
    return res.end();
  }
  enviarJson(res, 200, { ok: true, excluido: itemPublico(item) });
}

// ---------------------------------------------------------------- servir arquivos (streaming com Range)
function servirArquivo(req, res, caminho, opcoes = {}) {
  fs.stat(caminho, (erroStat, stats) => {
    if (erroStat || !stats.isFile()) return erroJson(res, 404, 'Arquivo não encontrado.');
    const tamanho = stats.size;
    const tipo = MIME[path.extname(caminho).toLowerCase()] || 'application/octet-stream';
    const cabecalhos = {
      'Content-Type': tipo,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': opcoes.cache || 'public, max-age=3600',
    };
    if (opcoes.nomeDownload) {
      // filename simples em ASCII (compatibilidade) + filename* em UTF-8 (acentos)
      const simples = opcoes.nomeDownload
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/["\\]/g, '').replace(/[^\x20-\x7e]/g, '_');
      cabecalhos['Content-Disposition'] =
        'attachment; filename="' + simples +
        '"; filename*=UTF-8\'\'' + encodeURIComponent(opcoes.nomeDownload);
    }

    let inicio = 0;
    let fim = tamanho - 1;
    let parcial = false;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)/.exec(String(range).trim());
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') {
          // sufixo: últimos N bytes
          const n = parseInt(m[2], 10);
          if (n > 0) { inicio = Math.max(0, tamanho - n); parcial = true; }
        } else {
          inicio = parseInt(m[1], 10);
          fim = m[2] === '' ? tamanho - 1 : Math.min(parseInt(m[2], 10), tamanho - 1);
          parcial = true;
        }
        if (parcial && (inicio >= tamanho || fim < inicio)) {
          res.writeHead(416, {
            'Content-Range': 'bytes */' + tamanho,
            'Access-Control-Allow-Origin': '*',
          });
          return res.end();
        }
      }
    }

    cabecalhos['Content-Length'] = fim - inicio + 1;
    if (parcial) cabecalhos['Content-Range'] = 'bytes ' + inicio + '-' + fim + '/' + tamanho;
    res.writeHead(parcial ? 206 : 200, cabecalhos);
    if (req.method === 'HEAD') return res.end();
    const fluxo = fs.createReadStream(caminho, { start: inicio, end: fim });
    fluxo.on('error', () => res.destroy());
    req.on('close', () => fluxo.destroy());
    fluxo.pipe(res);
  });
}

function buscarItem(id) {
  if (!/^[a-zA-Z0-9-]+$/.test(id)) return null;
  return catalogo.find((i) => i.id === id) || null;
}

function nomeParaDownload(item) {
  const ext = path.extname(item.arquivoVideo);
  let nome = item.titulo;
  if (item.temporada && item.episodio) {
    nome += ' - T' + String(item.temporada).padStart(2, '0') +
            'E' + String(item.episodio).padStart(2, '0');
  }
  return nome + ext;
}

// ---------------------------------------------------------------- páginas
const ESTILO = `
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, Arial, sans-serif; background:#101418; color:#eef2f5; }
  header { padding:20px; background:#161d24; border-bottom:1px solid #26313c; }
  header h1 { margin:0; font-size:24px; }
  header p { margin:6px 0 0; color:#9fb0bd; }
  main { max-width:1100px; margin:0 auto; padding:20px; }
  .filtros { display:flex; gap:10px; flex-wrap:wrap; margin-bottom:18px; }
  input, select, button { font:inherit; border-radius:8px; border:1px solid #33424f;
    background:#1a232c; color:#eef2f5; padding:10px 12px; }
  button { background:#1f7a4d; border-color:#1f7a4d; cursor:pointer; font-weight:600; }
  button.secundario { background:#26313c; border-color:#33424f; }
  button.perigo { background:#8c2b2b; border-color:#8c2b2b; padding:6px 10px; }
  .grade { display:grid; grid-template-columns:repeat(auto-fill,minmax(210px,1fr)); gap:16px; }
  .cartao { background:#161d24; border:1px solid #26313c; border-radius:12px; overflow:hidden; }
  .cartao img, .sem-capa { width:100%; aspect-ratio:2/3; object-fit:cover; display:block;
    background:#22303c; }
  .sem-capa { display:flex; align-items:center; justify-content:center; font-size:44px; }
  .cartao .info { padding:12px; }
  .cartao h3 { margin:0 0 6px; font-size:16px; }
  .meta { color:#9fb0bd; font-size:13px; margin:0 0 10px; }
  .acoes { display:flex; gap:8px; }
  .acoes a, .acoes button { flex:1; text-align:center; text-decoration:none;
    background:#26313c; color:#eef2f5; border-radius:8px; padding:8px; border:1px solid #33424f; }
  video { width:100%; max-height:70vh; background:#000; border-radius:12px; margin-bottom:18px; }
  form .campo { margin-bottom:14px; }
  label { display:block; margin-bottom:6px; color:#c7d3dd; font-size:14px; }
  form input, form select { width:100%; }
  .linha { display:flex; gap:12px; } .linha .campo { flex:1; }
  .aviso { background:#3a2f14; border:1px solid #8a6d1f; padding:12px; border-radius:8px; }
  .ok { background:#14351f; border:1px solid #1f7a4d; padding:12px; border-radius:8px; }
  .erro { background:#3a1717; border:1px solid #8c2b2b; padding:12px; border-radius:8px; }
  progress { width:100%; height:18px; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  td, th { padding:8px; border-bottom:1px solid #26313c; text-align:left; }
  .oculto { display:none; }
`;

function paginaInicial() {
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TH Filmes e Séries</title><style>${ESTILO}</style></head>
<body>
<header><h1>🎬 TH Filmes e Séries</h1><p>Catálogo online</p></header>
<main>
  <video id="player" controls class="oculto"></video>
  <div class="filtros">
    <input id="busca" type="search" placeholder="Buscar pelo título ou gênero..." style="flex:1;min-width:200px">
    <select id="categoria">
      <option value="">Tudo</option><option value="filme">Filmes</option>
      <option value="serie">Séries</option><option value="anime">Animes</option>
    </select>
  </div>
  <div id="grade" class="grade"></div>
  <p id="vazio" class="oculto">Nenhum título encontrado. Suba vídeos em <a href="/admin" style="color:#7fd6a8">/admin</a>.</p>
</main>
<script>
var itens = [];
function rotulo(item) {
  var partes = [];
  if (item.categoria === 'filme') partes.push('Filme');
  if (item.categoria === 'serie') partes.push('Série');
  if (item.categoria === 'anime') partes.push('Anime');
  if (item.temporada) partes.push('Temporada ' + item.temporada);
  if (item.episodio) partes.push('Episódio ' + item.episodio);
  if (item.genero) partes.push(item.genero);
  return partes.join(' · ');
}
function desenhar() {
  var busca = document.getElementById('busca').value.toLowerCase();
  var cat = document.getElementById('categoria').value;
  var grade = document.getElementById('grade');
  grade.innerHTML = '';
  var visiveis = 0;
  itens.forEach(function (item) {
    if (cat && item.categoria !== cat) return;
    if (busca && (item.titulo + ' ' + item.genero).toLowerCase().indexOf(busca) < 0) return;
    visiveis++;
    var cartao = document.createElement('div'); cartao.className = 'cartao';
    if (item.capa) {
      var img = document.createElement('img'); img.src = item.capa; img.alt = item.titulo;
      cartao.appendChild(img);
    } else {
      var sem = document.createElement('div'); sem.className = 'sem-capa'; sem.textContent = '🎬';
      cartao.appendChild(sem);
    }
    var info = document.createElement('div'); info.className = 'info';
    var h = document.createElement('h3'); h.textContent = item.titulo;
    var meta = document.createElement('p'); meta.className = 'meta'; meta.textContent = rotulo(item);
    var acoes = document.createElement('div'); acoes.className = 'acoes';
    var assistir = document.createElement('button'); assistir.textContent = '▶ Assistir';
    assistir.onclick = function () {
      var player = document.getElementById('player');
      player.src = item.video; player.classList.remove('oculto');
      player.play(); player.scrollIntoView({ behavior: 'smooth' });
    };
    var baixar = document.createElement('a'); baixar.href = item.downloadUrl;
    baixar.textContent = '⬇ Baixar';
    acoes.appendChild(assistir); acoes.appendChild(baixar);
    info.appendChild(h); info.appendChild(meta); info.appendChild(acoes);
    cartao.appendChild(info); grade.appendChild(cartao);
  });
  document.getElementById('vazio').classList.toggle('oculto', visiveis > 0);
}
document.getElementById('busca').addEventListener('input', desenhar);
document.getElementById('categoria').addEventListener('change', desenhar);
fetch('/api/catalogo').then(function (r) { return r.json(); }).then(function (dados) {
  itens = dados.itens || []; desenhar();
});
</script></body></html>`;
}

function paginaLogin(erro) {
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin — TH Filmes e Séries</title><style>${ESTILO}</style></head>
<body>
<header><h1>🔐 Área do administrador</h1><p>Digite a senha para subir filmes e séries.</p></header>
<main style="max-width:420px">
  ${erro ? '<p class="erro">' + erro + '</p>' : ''}
  <form method="post" action="/admin/login">
    <div class="campo"><label for="senha">Senha de admin</label>
    <input id="senha" name="senha" type="password" required autofocus></div>
    <button type="submit" style="width:100%">Entrar</button>
  </form>
</main></body></html>`;
}

function paginaAdmin(avisoPlano, avisoUpload, avisoAssinante, avisoCatalogo) {
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin — TH Filmes e Séries</title><style>${ESTILO}</style></head>
<body>
<header><h1>⬆ Subir filmes e séries</h1>
<p><a href="/" style="color:#7fd6a8">Ver catálogo</a> ·
<a href="/admin/logout" style="color:#7fd6a8">Sair</a></p></header>
<main style="max-width:760px">
  ${USANDO_SENHA_PADRAO
    ? '<p class="aviso">⚠️ A variável ADMIN_PASSWORD não está definida: a senha é a padrão ' +
      '(veja o README). Defina uma senha sua antes de colocar no ar!</p>'
    : ''}
  <div id="mensagem"></div>
  <form id="formUpload" method="post" action="/admin/upload" enctype="multipart/form-data" onsubmit="return enviarUpload(event)">
    <div class="campo"><label for="titulo">Título *</label>
      <input id="titulo" name="titulo" required placeholder="Ex.: Minha Série Favorita"></div>
    <div class="linha">
      <div class="campo"><label for="categoria">Categoria *</label>
        <select id="categoria" name="categoria">
          <option value="filme">Filme</option>
          <option value="serie">Série</option>
          <option value="anime">Anime</option>
        </select></div>
      <div class="campo"><label for="genero">Gênero</label>
        <input id="genero" name="genero" placeholder="Ex.: Ação, Drama"></div>
    </div>
    <div class="linha" id="linhaEpisodio">
      <div class="campo"><label for="temporada">Temporada</label>
        <input id="temporada" name="temporada" type="number" min="1" value="1"></div>
      <div class="campo"><label for="episodioInicial">Episódio inicial</label>
        <input id="episodioInicial" name="episodioInicial" type="number" min="1" value="1">
        <small style="color:#9fb0bd">Se subir vários arquivos, os episódios são numerados em sequência a partir deste número, na ordem escolhida.</small></div>
    </div>
    <div class="campo"><label for="videos">Vídeo(s) * (pode selecionar vários de uma vez)</label>
      <input id="videos" name="videos" type="file" accept="video/*,.mkv,.avi" multiple required></div>
    <div class="campo"><label for="capa">Capa (opcional, imagem)</label>
      <input id="capa" name="capa" type="file" accept="image/*"></div>
    <progress id="progresso" value="0" max="100" class="oculto"></progress>
    <p id="progressoTexto" class="meta"></p>
    <button type="submit" id="botaoEnviar" style="width:100%">Enviar</button>
    <div id="mensagemUpload" aria-live="polite">${avisoUpload || ''}</div>
  </form>
<script>
// Registrado logo após o formulário: mesmo se algo falhar depois, o
// Enviar já funciona com progresso. Se o JS nem rodar, o formulário
// envia nativamente para POST /admin/upload e o servidor salva igual.
function mostrarMensagemUpload(texto, classe) {
  var div = document.getElementById('mensagemUpload');
  div.innerHTML = '';
  var p = document.createElement('p'); p.className = classe; p.textContent = texto;
  div.appendChild(p);
  if (typeof mostrarMensagem === 'function') mostrarMensagem(texto, classe);
}
function formatarTamanhoUpload(bytes) {
  if (bytes > 1024 * 1024 * 1024) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes > 1024 * 1024) return (bytes / 1048576).toFixed(1) + ' MB';
  return Math.round(bytes / 1024) + ' KB';
}
document.getElementById('categoria').addEventListener('change', function (e) {
  document.getElementById('linhaEpisodio').style.display =
    e.target.value === 'filme' ? 'none' : 'flex';
});
function enviarUpload(e) {
  if (e && e.preventDefault) e.preventDefault();
  var form = document.getElementById('formUpload');
  var dados = new FormData(form);
  var xhr = new XMLHttpRequest();
  var barra = document.getElementById('progresso');
  var texto = document.getElementById('progressoTexto');
  var botao = document.getElementById('botaoEnviar');
  barra.classList.remove('oculto'); barra.value = 0;
  botao.disabled = true; botao.textContent = 'Enviando... não feche esta página';
  mostrarMensagemUpload('Enviando... não feche esta página.', 'meta');
  xhr.upload.onprogress = function (ev) {
    if (ev.lengthComputable) {
      var pct = Math.round(ev.loaded / ev.total * 100);
      barra.value = pct;
      texto.textContent = pct + '% (' + formatarTamanhoUpload(ev.loaded) +
        ' de ' + formatarTamanhoUpload(ev.total) + ')';
    }
  };
  xhr.onload = function () {
    botao.disabled = false; botao.textContent = 'Enviar';
    barra.classList.add('oculto'); texto.textContent = '';
    var resposta = {};
    try { resposta = JSON.parse(xhr.responseText); } catch (err) {}
    if (xhr.status >= 200 && xhr.status < 300) {
      var n = (resposta.itens || []).length;
      mostrarMensagemUpload('✅ Enviado! ' + n +
        ' item(ns) adicionado(s) ao catálogo.', 'ok');
      form.reset();
      document.getElementById('temporada').value = 1;
      document.getElementById('episodioInicial').value = 1;
      if (typeof carregarLista === 'function') carregarLista();
    } else if (xhr.status === 401) {
      mostrarMensagemUpload('❌ Sua sessão caiu (o servidor reiniciou). ' +
        'Recarregue esta página, entre com a senha de novo e envie outra vez ' +
        '— seus dados continuam nos campos, mas escolha os arquivos de novo.', 'erro');
    } else {
      mostrarMensagemUpload('❌ ' + (resposta.erro ||
        'Erro no envio (código ' + xhr.status + ').'), 'erro');
    }
  };
  xhr.onerror = function () {
    botao.disabled = false; botao.textContent = 'Enviar';
    barra.classList.add('oculto'); texto.textContent = '';
    mostrarMensagemUpload('❌ Falha de conexão durante o envio. ' +
      'Confira a internet e tente de novo (arquivos menores sobem mais fácil).', 'erro');
  };
  xhr.open('POST', '/api/upload');
  xhr.send(dados);
  return false;
}
</script>

  <h2 id="plano" style="margin-top:36px">💳 Plano mensal (Pix manual)</h2>
  <p class="meta">O catálogo pode ser visto por todos, mas assistir/baixar online exige código de acesso de assinante ativo. Você (admin) continua livre.</p>
  <form id="formPlano" method="post" action="/admin/plano" onsubmit="return salvarPlano(event)">
    <div class="linha">
      <div class="campo"><label for="precoMensal">Preço mensal</label>
        <input id="precoMensal" name="precoMensal" value="${escaparHtml(planos.config.precoMensal || '')}" placeholder="Ex.: R$ 15,00/mês"></div>
      <div class="campo"><label for="recebedor">Nome do recebedor</label>
        <input id="recebedor" name="recebedor" value="${escaparHtml(planos.config.recebedor || '')}" placeholder="Nome que aparece no Pix"></div>
    </div>
    <div class="campo"><label for="chavePix">Chave Pix</label>
      <input id="chavePix" name="chavePix" value="${escaparHtml(planos.config.chavePix || '')}" placeholder="E-mail, telefone, CPF/CNPJ ou chave aleatória"></div>
    <div class="campo"><label for="contato">WhatsApp/contato para enviar o comprovante</label>
      <input id="contato" name="contato" value="${escaparHtml(planos.config.contato || '')}" placeholder="Ex.: WhatsApp (11) 99999-9999"></div>
    <button type="submit" id="botaoSalvarPlano" style="width:100%">Salvar plano</button>
    <div id="mensagemPlano" aria-live="polite">${avisoPlano || ''}</div>
  </form>
<script>
// Registrado logo após o formulário (antes do resto da página): mesmo se
// algo falhar depois, o Salvar plano já funciona. Se o JS nem rodar, o
// formulário envia nativamente para POST /admin/plano e o servidor salva.
var planoEditado = false;
['precoMensal', 'recebedor', 'chavePix', 'contato'].forEach(function (id) {
  document.getElementById(id).addEventListener('input', function () { planoEditado = true; });
});
function mostrarMensagemPlano(texto, classe) {
  var div = document.getElementById('mensagemPlano');
  div.innerHTML = '';
  var p = document.createElement('p'); p.className = classe; p.textContent = texto;
  div.appendChild(p);
  if (typeof mostrarMensagem === 'function') mostrarMensagem(texto, classe);
}
function preencherCamposPlano(c) {
  document.getElementById('precoMensal').value = c.precoMensal || '';
  document.getElementById('chavePix').value = c.chavePix || '';
  document.getElementById('recebedor').value = c.recebedor || '';
  document.getElementById('contato').value = c.contato || '';
}
function salvarPlano(e) {
  if (e && e.preventDefault) e.preventDefault();
  var botao = document.getElementById('botaoSalvarPlano');
  botao.disabled = true; botao.textContent = 'Salvando…';
  mostrarMensagemPlano('Salvando o plano…', 'meta');
  fetch('/api/admin/planos/config', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      precoMensal: document.getElementById('precoMensal').value,
      chavePix: document.getElementById('chavePix').value,
      recebedor: document.getElementById('recebedor').value,
      contato: document.getElementById('contato').value,
    }),
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (d) {
      if (r.status === 401) {
        throw new Error('Sua sessão caiu (o servidor reiniciou). Recarregue esta página, entre com a senha de novo e salve outra vez — seus dados continuam nos campos.');
      }
      if (!r.ok) throw new Error(d.erro || ('código ' + r.status));
      return d;
    });
  }).then(function (d) {
    // Mostra nos campos exatamente o que o servidor guardou e confirma
    // relendo o plano público, para não restar dúvida de que salvou.
    if (d.config) preencherCamposPlano(d.config);
    planoEditado = false;
    return fetch('/api/plano', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (pub) {
        if (pub && pub.plano) preencherCamposPlano(pub.plano);
        mostrarMensagemPlano('✅ Plano salvo! Já aparece na tela de Planos do app.', 'ok');
        if (typeof carregarPlanos === 'function') carregarPlanos();
      });
  }).catch(function (err) {
    mostrarMensagemPlano('❌ Não consegui salvar o plano: ' + err.message, 'erro');
  }).then(function () {
    botao.disabled = false; botao.textContent = 'Salvar plano';
  });
  return false;
}
</script>

  <h3 id="assinantes" style="margin-top:28px">Assinantes</h3>
  <p class="meta">Quando a pessoa pagar no Pix e mandar o comprovante, cadastre aqui: o código de acesso é gerado e já vale por 30 dias. Passe o código pra ela colar no app.</p>
  <form id="formAssinante" method="post" action="/admin/assinantes" onsubmit="return cadastrarAssinante(event)">
    <div class="linha">
      <div class="campo"><label for="assNome">Nome *</label>
        <input id="assNome" name="nome" required placeholder="Nome do assinante"></div>
      <div class="campo"><label for="assContato">Contato (WhatsApp/e-mail)</label>
        <input id="assContato" name="contato" placeholder="Para você saber quem é"></div>
    </div>
    <button type="submit" id="botaoCadastrarAssinante" style="width:100%">➕ Cadastrar e ativar 30 dias</button>
    <div id="mensagemAssinante" aria-live="polite">${avisoAssinante || ''}</div>
  </form>
<script>
// Registrado logo após o formulário: mesmo se algo falhar depois, o
// Cadastrar já funciona e mostra o código logo abaixo do botão. Se o JS
// nem rodar, o formulário envia nativamente para POST /admin/assinantes
// e o servidor cria o assinante e volta mostrando o código aqui.
function mostrarMensagemAssinante(texto, classe) {
  var div = document.getElementById('mensagemAssinante');
  div.innerHTML = '';
  var p = document.createElement('p'); p.className = classe; p.textContent = texto;
  div.appendChild(p);
  if (typeof mostrarMensagem === 'function') mostrarMensagem(texto, classe);
}
function cadastrarAssinante(e) {
  if (e && e.preventDefault) e.preventDefault();
  var botao = document.getElementById('botaoCadastrarAssinante');
  botao.disabled = true; botao.textContent = 'Cadastrando…';
  mostrarMensagemAssinante('Cadastrando assinante…', 'meta');
  fetch('/api/admin/assinantes', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nome: document.getElementById('assNome').value,
      contato: document.getElementById('assContato').value,
    }),
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (d) {
      if (r.status === 401) {
        throw new Error('Sua sessão caiu (o servidor reiniciou). Recarregue esta página, entre com a senha de novo e cadastre outra vez — seus dados continuam nos campos.');
      }
      if (!r.ok) throw new Error(d.erro || ('código ' + r.status));
      return d;
    });
  }).then(function (d) {
    var a = d.assinante || {};
    var venc = a.vencimento ? new Date(a.vencimento).toLocaleDateString('pt-BR') : '';
    mostrarMensagemAssinante('✅ Assinante criado! Código de acesso: ' + a.codigo +
      (venc ? ' (vale até ' + venc + ')' : '') +
      '. Passe esse código pra pessoa colar no app.', 'ok');
    document.getElementById('formAssinante').reset();
    if (typeof carregarPlanos === 'function') carregarPlanos();
  }).catch(function (err) {
    mostrarMensagemAssinante('❌ Não consegui cadastrar: ' + err.message, 'erro');
  }).then(function () {
    botao.disabled = false; botao.textContent = '➕ Cadastrar e ativar 30 dias';
  });
  return false;
}
</script>
  <div style="overflow-x:auto;margin-top:14px"><table>
    <thead><tr><th>Nome</th><th>Código de acesso</th><th>Status</th><th>Vencimento</th><th>Ações</th></tr></thead>
    <tbody id="listaAssinantes">${linhasAssinantesHtml()}</tbody>
  </table></div>

  <h2 id="catalogo" style="margin-top:36px">No catálogo</h2>
  <p class="meta">Use o botão <strong>🗑 Apagar</strong> para remover um filme ou episódio do servidor (o vídeo e a capa são apagados).</p>
  <div id="mensagemCatalogo" aria-live="polite">${avisoCatalogo || ''}</div>
  <div style="overflow-x:auto"><table>
    <thead><tr><th>Título</th><th>Categoria</th><th>Temp./Ep.</th><th>Tamanho</th><th>Ação</th></tr></thead>
    <tbody id="lista">${linhasCatalogoHtml()}</tbody>
  </table></div>
</main>
<script>
function mostrarMensagem(texto, classe) {
  var div = document.getElementById('mensagem');
  div.innerHTML = '';
  var p = document.createElement('p'); p.className = classe; p.textContent = texto;
  div.appendChild(p);
}
function mostrarMensagemCatalogo(texto, classe) {
  var div = document.getElementById('mensagemCatalogo');
  if (div) {
    div.innerHTML = '';
    var p = document.createElement('p'); p.className = classe; p.textContent = texto;
    div.appendChild(p);
  }
  mostrarMensagem(texto, classe);
}
function formAcaoNativo(action, rotulo, classe, confirmacao) {
  var form = document.createElement('form');
  form.method = 'post'; form.action = action; form.style.display = 'inline';
  if (confirmacao) form.onsubmit = function () { return confirm(confirmacao); };
  var botao = document.createElement('button');
  botao.type = 'submit'; botao.className = classe; botao.textContent = rotulo;
  form.appendChild(botao);
  return form;
}
function formatarTamanho(bytes) {
  if (bytes > 1024 * 1024 * 1024) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes > 1024 * 1024) return (bytes / 1048576).toFixed(1) + ' MB';
  return Math.round(bytes / 1024) + ' KB';
}
function carregarLista() {
  fetch('/api/catalogo').then(function (r) { return r.json(); }).then(function (dados) {
    var tbody = document.getElementById('lista');
    tbody.innerHTML = '';
    if (!(dados.itens || []).length) {
      var trVazia = document.createElement('tr');
      var tdVazia = document.createElement('td'); tdVazia.colSpan = 5;
      tdVazia.textContent = 'Nenhum item no catálogo ainda.';
      trVazia.appendChild(tdVazia); tbody.appendChild(trVazia);
    }
    (dados.itens || []).forEach(function (item) {
      var tr = document.createElement('tr');
      [item.titulo, item.categoria,
       item.temporada ? ('T' + item.temporada + ' E' + item.episodio) : '—',
       formatarTamanho(item.tamanho)].forEach(function (texto) {
        var td = document.createElement('td'); td.textContent = texto; tr.appendChild(td);
      });
      var tdAcao = document.createElement('td');
      var detalhe = item.temporada ? (' (T' + item.temporada + ' E' + item.episodio + ')') : '';
      tdAcao.appendChild(formAcaoNativo(
        '/admin/item/' + encodeURIComponent(item.id) + '/apagar',
        '🗑 Apagar', 'perigo',
        'Apagar "' + item.titulo + '"' + detalhe + ' do servidor?\n\n' +
        'O vídeo e a capa serão removidos do catálogo online. Essa ação não tem volta.'));
      tr.appendChild(tdAcao);
      tbody.appendChild(tr);
    });
  });
}
function fmtData(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  return isNaN(d) ? '—' : d.toLocaleDateString('pt-BR');
}
function rotuloStatus(a) {
  if (a.status === 'ativa') return '✅ Ativa';
  if (a.status === 'bloqueada') return '⛔ Bloqueada';
  return '⌛ Vencida';
}
function acaoAssinante(id, acao, textoOk) {
  fetch('/api/admin/assinantes/' + encodeURIComponent(id) + '/' + acao,
    { method: 'POST', credentials: 'same-origin' })
    .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) {
      if (r.status === 401) throw new Error('Sua sessão caiu. Recarregue a página e entre de novo.');
      if (!r.ok) throw new Error(d.erro || ('código ' + r.status));
      mostrarMensagemAssinante(textoOk, 'ok'); carregarPlanos();
    }); })
    .catch(function (e) { mostrarMensagemAssinante('❌ ' + e.message, 'erro'); });
}
function carregarPlanos() {
  fetch('/api/admin/planos', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (dados) {
    var c = dados.config || {};
    // Não apaga o que a pessoa já digitou se esta resposta chegar atrasada.
    if (!planoEditado) preencherCamposPlano(c);
    var tbody = document.getElementById('listaAssinantes');
    tbody.innerHTML = '';
    (dados.assinantes || []).forEach(function (a) {
      var tr = document.createElement('tr');
      [a.nome + (a.contato ? ' (' + a.contato + ')' : ''), a.codigo,
       rotuloStatus(a), fmtData(a.vencimento)].forEach(function (texto) {
        var td = document.createElement('td'); td.textContent = texto; tr.appendChild(td);
      });
      var tdAcoes = document.createElement('td');
      var baseAcao = '/admin/assinantes/' + encodeURIComponent(a.id);
      tdAcoes.appendChild(formAcaoNativo(baseAcao + '/renovar', '↻ +30 dias', 'secundario', ''));
      tdAcoes.appendChild(document.createTextNode(' '));
      tdAcoes.appendChild(formAcaoNativo(
        baseAcao + '/' + (a.bloqueado ? 'desbloquear' : 'bloquear'),
        a.bloqueado ? 'Desbloquear' : 'Bloquear',
        a.bloqueado ? 'secundario' : 'perigo', ''));
      tdAcoes.appendChild(document.createTextNode(' '));
      tdAcoes.appendChild(formAcaoNativo(baseAcao + '/apagar', '🗑', 'perigo',
        'Remover o assinante ' + a.nome + '? O código dele para de funcionar.'));
      tr.appendChild(tdAcoes);
      tbody.appendChild(tr);
    });
    if (!(dados.assinantes || []).length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td'); td.colSpan = 5;
      td.textContent = 'Nenhum assinante ainda.';
      tr.appendChild(td); tbody.appendChild(tr);
    }
  }).catch(function () {});
}
carregarLista();
carregarPlanos();
</script></body></html>`;
}

// ---------------------------------------------------------------- rotas
const servidor = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const caminho = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, Content-Type, Authorization, X-Admin-Password, X-Access-Code',
        'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
      });
      return res.end();
    }

    if (caminho === '/' && req.method === 'GET') {
      return enviarHtml(res, 200, paginaInicial());
    }
    if (caminho === '/health' && req.method === 'GET') {
      return enviarJson(res, 200, { ok: true, itens: catalogo.length });
    }

    if (caminho === '/api/catalogo' && req.method === 'GET') {
      let itens = catalogoOrdenado();
      const categoria = url.searchParams.get('categoria');
      const busca = (url.searchParams.get('busca') || '').toLowerCase();
      if (categoria) itens = itens.filter((i) => i.categoria === categoria);
      if (busca) {
        itens = itens.filter((i) =>
          (i.titulo + ' ' + i.genero).toLowerCase().includes(busca));
      }
      return enviarJson(res, 200, { total: itens.length, itens: itens.map(itemPublico) });
    }

    if (caminho === '/api/plano' && req.method === 'GET') {
      return enviarJson(res, 200, { ok: true, plano: configPlanoPublica() });
    }

    if (caminho === '/api/assinatura/validar' &&
        (req.method === 'GET' || req.method === 'POST')) {
      let codigo = codigoDaRequisicao(req, url);
      if (req.method === 'POST') {
        const dados = await lerJsonOuForm(req).catch(() => ({}));
        codigo = dados.codigo || dados.acesso || codigo;
      }
      const a = buscarAssinantePorCodigo(codigo);
      const status = statusAssinante(a);
      return enviarJson(res, 200, {
        ok: true, valida: !!a, ativa: status === 'ativa', status,
        nome: a ? a.nome : null,
        vencimento: a ? (a.vencimento || null) : null,
        plano: configPlanoPublica(),
      });
    }

    if (caminho === '/api/admin/planos' && req.method === 'GET') {
      if (!estaAutenticado(req)) return erroJson(res, 401, 'Não autorizado.');
      return enviarJson(res, 200, {
        ok: true, config: configPlanoPublica(),
        assinantes: planos.assinantes.map(assinantePublico),
      });
    }

    if (caminho === '/api/admin/planos/config' && req.method === 'POST') {
      if (!estaAutenticado(req)) return erroJson(res, 401, 'Não autorizado.');
      const dados = await lerJsonOuForm(req);
      for (const campo of ['precoMensal', 'chavePix', 'recebedor', 'contato']) {
        if (dados[campo] !== undefined) {
          planos.config[campo] = String(dados[campo] || '').trim().slice(0, 300);
        }
      }
      await salvarPlanos();
      return enviarJson(res, 200, { ok: true, config: configPlanoPublica() });
    }

    if (caminho === '/api/admin/assinantes' && req.method === 'POST') {
      if (!estaAutenticado(req)) return erroJson(res, 401, 'Não autorizado.');
      try {
        const assinante = await criarAssinante(await lerJsonOuForm(req));
        return enviarJson(res, 201, { ok: true, assinante: assinantePublico(assinante) });
      } catch (e) {
        return erroJson(res, e.status || 500, e.message);
      }
    }

    let mAss = /^\/api\/admin\/assinantes\/([a-zA-Z0-9-]+)(?:\/(renovar|ativar|bloquear|desbloquear))?$/.exec(caminho);
    if (mAss && (req.method === 'POST' || req.method === 'DELETE')) {
      if (!estaAutenticado(req)) return erroJson(res, 401, 'Não autorizado.');
      try {
        const acao = req.method === 'DELETE' && !mAss[2] ? 'apagar' : mAss[2];
        if (!acao) return erroJson(res, 400, 'Ação inválida.');
        const dados = await lerJsonOuForm(req).catch(() => ({}));
        const r = await aplicarAcaoAssinante(mAss[1], acao, dados);
        return enviarJson(res, 200, r.removido
          ? { ok: true, removido: assinantePublico(r.assinante) }
          : { ok: true, assinante: assinantePublico(r.assinante) });
      } catch (e) {
        return erroJson(res, e.status || 500, e.message);
      }
    }

    if (caminho === '/admin' && req.method === 'GET') {
      if (!estaAutenticado(req)) {
        const caiu = url.searchParams.get('upload') === 'sessao'
          ? 'Sua sessão caiu e o envio não foi feito. Entre com a senha e envie de novo.'
          : (url.searchParams.get('plano') === 'sessao'
            ? 'Sua sessão caiu. Entre com a senha e salve o plano de novo.'
            : (url.searchParams.get('assinante') === 'sessao'
              ? 'Sua sessão caiu e o assinante não foi cadastrado. Entre com a senha e cadastre de novo.'
              : (url.searchParams.get('catalogo') === 'sessao'
                ? 'Sua sessão caiu e nada foi apagado. Entre com a senha e tente de novo.'
                : '')));
        return enviarHtml(res, 200, paginaLogin(caiu));
      }
      const avisoPlano = url.searchParams.get('plano') === 'salvo'
        ? '<p class="ok">✅ Plano salvo! Já aparece na tela de Planos do app.</p>'
        : (url.searchParams.get('plano') === 'sessao'
          ? '<p class="erro">❌ Sua sessão caiu. Entre com a senha e salve o plano de novo.</p>'
          : '');
      const qUpload = url.searchParams.get('upload');
      const avisoUpload = qUpload === 'ok'
        ? '<p class="ok">✅ Enviado! ' +
          escaparHtml(url.searchParams.get('n') || '') +
          ' item(ns) adicionado(s) ao catálogo.</p>'
        : (qUpload === 'erro'
          ? '<p class="erro">❌ ' +
            escaparHtml(url.searchParams.get('msg') || 'Erro no envio.') + '</p>'
          : (qUpload === 'sessao'
            ? '<p class="erro">❌ Sua sessão caiu e o envio não foi feito. ' +
              'Envie de novo.</p>'
            : ''));
      const qAss = url.searchParams.get('assinante');
      const avisoAssinante = qAss === 'ok'
        ? '<p class="ok">✅ Assinante criado! Código de acesso: <strong>' +
          escaparHtml(url.searchParams.get('codigo') || '') + '</strong>' +
          (url.searchParams.get('vencimento')
            ? ' (vale até ' + escaparHtml(url.searchParams.get('vencimento')) + ')' : '') +
          '. Passe esse código pra pessoa colar no app.</p>'
        : (qAss === 'acao'
          ? '<p class="ok">' + escaparHtml(url.searchParams.get('msg') || 'Feito!') + '</p>'
          : (qAss === 'erro'
            ? '<p class="erro">❌ ' +
              escaparHtml(url.searchParams.get('msg') || 'Erro ao cadastrar.') + '</p>'
            : (qAss === 'sessao'
              ? '<p class="erro">❌ Sua sessão caiu e o assinante não foi ' +
                'cadastrado. Entre com a senha e cadastre de novo.</p>'
              : '')));
      const qCat = url.searchParams.get('catalogo');
      const avisoCatalogo = qCat === 'ok'
        ? '<p class="ok">' + escaparHtml(url.searchParams.get('msg') || 'Apagado.') + '</p>'
        : (qCat === 'erro'
          ? '<p class="erro">❌ ' +
            escaparHtml(url.searchParams.get('msg') || 'Erro ao apagar.') + '</p>'
          : (qCat === 'sessao'
            ? '<p class="erro">❌ Sua sessão caiu e nada foi apagado. ' +
              'Entre com a senha e tente de novo.</p>'
            : ''));
      return enviarHtml(res, 200,
        paginaAdmin(avisoPlano, avisoUpload, avisoAssinante, avisoCatalogo));
    }

    // Salvamento nativo do formulário do plano (reserva se o JS não rodar):
    // salva e volta para a seção do plano já com a mensagem de sucesso.
    if (caminho === '/admin/plano' && req.method === 'POST') {
      if (!estaAutenticado(req)) {
        res.writeHead(302, { Location: '/admin?plano=sessao#plano' });
        return res.end();
      }
      const dados = await lerJsonOuForm(req);
      for (const campo of ['precoMensal', 'chavePix', 'recebedor', 'contato']) {
        if (dados[campo] !== undefined) {
          planos.config[campo] = String(dados[campo] || '').trim().slice(0, 300);
        }
      }
      await salvarPlanos();
      res.writeHead(302, { Location: '/admin?plano=salvo#plano' });
      return res.end();
    }

    // Cadastro nativo de assinante (reserva se o JS não rodar): cria e
    // volta para a seção mostrando o código logo abaixo do botão.
    if (caminho === '/admin/assinantes' && req.method === 'POST') {
      if (!estaAutenticado(req)) {
        res.writeHead(302, { Location: '/admin?assinante=sessao#assinantes' });
        return res.end();
      }
      try {
        const assinante = await criarAssinante(await lerJsonOuForm(req));
        res.writeHead(302, {
          Location: '/admin?assinante=ok&codigo=' +
            encodeURIComponent(assinante.codigo) + '&vencimento=' +
            encodeURIComponent(formatarDataBR(assinante.vencimento)) + '#assinantes',
        });
      } catch (e) {
        res.writeHead(302, {
          Location: '/admin?assinante=erro&msg=' +
            encodeURIComponent(e.message) + '#assinantes',
        });
      }
      return res.end();
    }

    // Ações nativas do assinante (renovar/bloquear/desbloquear/apagar):
    // formulários da tabela, sem depender de JS.
    const mAssNativo =
      /^\/admin\/assinantes\/([a-zA-Z0-9-]+)\/(renovar|ativar|bloquear|desbloquear|apagar)$/
        .exec(caminho);
    if (mAssNativo && req.method === 'POST') {
      if (!estaAutenticado(req)) {
        res.writeHead(302, { Location: '/admin?assinante=sessao#assinantes' });
        return res.end();
      }
      try {
        const dados = await lerJsonOuForm(req).catch(() => ({}));
        const r = await aplicarAcaoAssinante(mAssNativo[1], mAssNativo[2], dados);
        const a = r.assinante;
        const msg = r.removido
          ? '🗑 Assinante ' + a.nome + ' removido.'
          : (mAssNativo[2] === 'bloquear'
            ? '⛔ ' + a.nome + ' bloqueado.'
            : (mAssNativo[2] === 'desbloquear'
              ? '✅ ' + a.nome + ' desbloqueado.'
              : '✅ Assinatura de ' + a.nome + ' renovada por 30 dias (vale até ' +
                formatarDataBR(a.vencimento) + ').'));
        res.writeHead(302, {
          Location: '/admin?assinante=acao&msg=' +
            encodeURIComponent(msg) + '#assinantes',
        });
      } catch (e) {
        res.writeHead(302, {
          Location: '/admin?assinante=erro&msg=' +
            encodeURIComponent(e.message) + '#assinantes',
        });
      }
      return res.end();
    }

    // Apagar item do catálogo pelo formulário nativo da tabela.
    const mItemNativo = /^\/admin\/item\/([a-zA-Z0-9-]+)\/apagar$/.exec(caminho);
    if (mItemNativo && req.method === 'POST') {
      return await tratarExcluir(req, res, mItemNativo[1], true);
    }

    if (caminho === '/admin/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress || '?';
      if (loginBloqueado(ip)) {
        return enviarHtml(res, 429,
          paginaLogin('Muitas tentativas erradas. Espere 15 minutos e tente de novo.'));
      }
      const corpo = await lerCorpoPequeno(req);
      let senha = '';
      if (String(req.headers['content-type'] || '').includes('application/json')) {
        try { senha = JSON.parse(corpo).senha || ''; } catch (e) { /* ignora */ }
      } else {
        senha = new URLSearchParams(corpo).get('senha') || '';
      }
      if (!senhaConfere(senha)) {
        registrarFalhaLogin(ip);
        return enviarHtml(res, 401, paginaLogin('Senha incorreta. Tente de novo.'));
      }
      const seguro = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(302, {
        Location: '/admin',
        'Set-Cookie': 'th_admin=' + encodeURIComponent(criarTokenSessao()) +
          '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + (7 * 24 * 60 * 60) + seguro,
      });
      return res.end();
    }

    if (caminho === '/admin/logout') {
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': 'th_admin=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
      });
      return res.end();
    }

    if (caminho === '/api/upload' && req.method === 'POST') {
      return await tratarUpload(req, res, false);
    }

    // Upload nativo do formulário (reserva se o JS não rodar): salva e
    // volta para /admin com a mensagem perto do botão Enviar.
    if (caminho === '/admin/upload' && req.method === 'POST') {
      return await tratarUpload(req, res, true);
    }

    let m = /^\/api\/item\/([a-zA-Z0-9-]+)$/.exec(caminho);
    if (m && req.method === 'DELETE') return await tratarExcluir(req, res, m[1]);

    m = /^\/(video|download|capa)\/([a-zA-Z0-9-]+)$/.exec(caminho);
    if (m && (req.method === 'GET' || req.method === 'HEAD')) {
      const item = buscarItem(m[2]);
      if (!item) return erroJson(res, 404, 'Item não encontrado.');
      if (m[1] === 'capa') {
        if (!item.arquivoCapa) return erroJson(res, 404, 'Este item não tem capa.');
        return servirArquivo(req, res,
          path.join(DIR_CAPAS, path.basename(item.arquivoCapa)),
          { cache: 'public, max-age=86400' });
      }
      if (!podeAssistirOnline(req, url)) return negarSemAssinatura(res);
      const caminhoVideo = path.join(DIR_VIDEOS, path.basename(item.arquivoVideo));
      if (m[1] === 'download') {
        return servirArquivo(req, res, caminhoVideo,
          { nomeDownload: nomeParaDownload(item), cache: 'no-store' });
      }
      return servirArquivo(req, res, caminhoVideo, { cache: 'no-store' });
    }

    return erroJson(res, 404, 'Página não encontrada.');
  } catch (e) {
    console.error('Erro ao atender ' + req.method + ' ' + req.url + ':', e);
    if (!res.headersSent) erroJson(res, 500, 'Erro interno do servidor.');
    else res.destroy();
  }
});

prepararPastas().then(() => {
  servidor.listen(PORT, () => {
    console.log('🎬 TH Filmes e Séries no ar na porta ' + PORT);
    console.log('   Catálogo:  http://localhost:' + PORT + '/');
    console.log('   Admin:     http://localhost:' + PORT + '/admin');
    console.log('   Dados em:  ' + DATA_DIR);
    if (USANDO_SENHA_PADRAO) {
      console.log('⚠️  AVISO: ADMIN_PASSWORD não definida — usando a senha padrão "' +
        SENHA_PADRAO + '". Defina ADMIN_PASSWORD com uma senha sua antes de colocar no ar!');
    }
  });
}).catch((e) => {
  console.error('Não consegui preparar a pasta de dados:', e);
  process.exit(1);
});
