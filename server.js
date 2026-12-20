// server.js - Cartela da Sorte (servidor do jogo)
// Express + Socket.io + Postgres. Um servidor por comprador.
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const cors = require('cors');
const { Server } = require('socket.io');
const { pool, q, initDb } = require('./db');
const { gateways, gatewayConfigurado } = require('./pagamentos');

const PORT = process.env.PORT || 3000;
const ADM_SENHA = process.env.ADM_SENHA || '';
const DOMINIO = process.env.RAILWAY_PUBLIC_DOMAIN || process.env.DOMINIO || '';

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ======================= UTIL =======================
const so = (s) => String(s || '').replace(/\D/g, '');
const num4 = (s) => { const d = so(s); return d.length >= 1 && d.length <= 4 ? d.padStart(4, '0') : null; };
const nCartela = (id) => String(id).padStart(7, '0');
const ok = (res, d = {}) => res.json({ ok: true, ...d });
const erro = (res, msg, code = 400) => res.status(code).json({ ok: false, erro: msg });
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.log('[ERRO]', req.method, req.path, e.message); erro(res, e.message || 'Erro interno', 500); });

function cpfValido(c) {
  c = so(c);
  if (c.length !== 11 || /^(\d)\1+$/.test(c)) return false;
  let s = 0;
  for (let i = 0; i < 9; i++) s += +c[i] * (10 - i);
  let d1 = (s * 10) % 11; if (d1 === 10) d1 = 0;
  if (d1 !== +c[9]) return false;
  s = 0;
  for (let i = 0; i < 10; i++) s += +c[i] * (11 - i);
  let d2 = (s * 10) % 11; if (d2 === 10) d2 = 0;
  return d2 === +c[10];
}

// ======================= CONFIG =======================
const CONFIG_PADRAO = {
  nome: 'Cartela da Sorte',
  subtitulo: 'Plataforma de Cartelas Premiadas Online',
  cidade: '',
  logoId: null,
  bannerId: null,
  corPrincipal: '#e11d2e',
  whatsapp: '',
  regulamento: '',
  reservaMinutos: 15,
  maxCartelasCompra: 20,
  maxComprasPendentes: 3,
  pacotes: [1, 2, 5, 10, 20],
  permitirMultiplosPremios: true,
  mostrarNomeCompleto: false,
  pixModo: 'manual', // manual | auto
  chavePix: '',
  nomeRecebedor: '',
  gateway: 'mercadopago', // mercadopago | efi | asaas | pagbank
  mpToken: '',
  asaasToken: '', asaasSandbox: false,
  pagbankToken: '', pagbankSandbox: false,
  efiClientId: '', efiClientSecret: '', efiCertBase64: '', efiCertSenha: '', efiChavePix: '', efiSandbox: false,
};
const SEGREDOS = ['mpToken', 'asaasToken', 'pagbankToken', 'efiClientSecret', 'efiCertBase64', 'efiCertSenha'];
let CFG = { ...CONFIG_PADRAO };

async function carregarConfig() {
  const r = await q(`SELECT valor FROM config WHERE chave='geral'`);
  CFG = { ...CONFIG_PADRAO, ...(r.rows[0]?.valor || {}) };
}
async function salvarConfig() {
  await q(`INSERT INTO config(chave, valor) VALUES('geral', $1) ON CONFLICT (chave) DO UPDATE SET valor=$1`, [CFG]);
}
function configPublica() {
  return {
    nome: CFG.nome, subtitulo: CFG.subtitulo, cidade: CFG.cidade,
    logo: CFG.logoId ? `/midia/${CFG.logoId}` : null,
    banner: CFG.bannerId ? `/midia/${CFG.bannerId}` : null,
    corPrincipal: CFG.corPrincipal, whatsapp: CFG.whatsapp, regulamento: CFG.regulamento,
    reservaMinutos: CFG.reservaMinutos, maxCartelasCompra: CFG.maxCartelasCompra, pacotes: CFG.pacotes,
    pixModo: CFG.pixModo === 'auto' && gatewayConfigurado(CFG) ? 'auto' : 'manual',
    chavePix: CFG.chavePix, nomeRecebedor: CFG.nomeRecebedor,
  };
}
function nomePublico(nome) {
  if (CFG.mostrarNomeCompleto) return nome;
  const p = String(nome || '').trim().split(/\s+/);
  return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0];
}

// ======================= AUTH =======================
const tokenAdm = () => (ADM_SENHA ? crypto.createHmac('sha256', ADM_SENHA).update('adm-v1').digest('hex') : null);
function adm(req, res, next) {
  const t = req.headers['x-adm-token'];
  if (!tokenAdm() || t !== tokenAdm()) return erro(res, 'Não autorizado', 401);
  next();
}
async function jogadorDe(req) {
  const t = req.headers['x-token'];
  if (!t) return null;
  const r = await q(`SELECT * FROM jogadores WHERE token=$1`, [t]);
  return r.rows[0] || null;
}
const jogador = (fn) => wrap(async (req, res) => {
  const j = await jogadorDe(req);
  if (!j) return erro(res, 'Faça login para continuar', 401);
  req.jogador = j;
  return fn(req, res);
});

// ======================= CONSULTAS COMUNS =======================
async function sorteioCompleto(id, paraAdm = false) {
  const s = (await q(`SELECT * FROM sorteios WHERE id=$1`, [id])).rows[0];
  if (!s) return null;
  const premios = (await q(`
    SELECT p.*, c.numeros AS cartela_numeros, j.nome AS ganhador_nome, j.cidade AS ganhador_cidade,
           j.telefone AS ganhador_telefone, j.cpf AS ganhador_cpf, j.email AS ganhador_email
    FROM premios p
    LEFT JOIN cartelas c ON c.id = p.ganhador_cartela_id
    LEFT JOIN jogadores j ON j.id = c.jogador_id
    WHERE p.sorteio_id=$1 ORDER BY p.ordem, p.id`, [id])).rows;
  const sorteados = (await q(`SELECT numero, resultado, cartela_id, premio_id, criado_em FROM sorteados WHERE sorteio_id=$1 ORDER BY id`, [id])).rows;
  const vend = (await q(`SELECT COUNT(*)::int AS n FROM cartelas c JOIN compras co ON co.id=c.compra_id WHERE c.sorteio_id=$1 AND co.status='pago'`, [id])).rows[0].n;
  return {
    id: s.id, titulo: s.titulo, dataHora: s.data_hora, valorCartela: Number(s.valor_cartela),
    youtube: s.youtube_link, status: s.status, finalizadoEm: s.finalizado_em,
    cartelasVendidas: vend,
    premios: premios.map((p) => ({
      id: p.id, ordem: p.ordem, descricao: p.descricao, valor: p.valor != null ? Number(p.valor) : null,
      imagem: p.imagem_id ? `/midia/${p.imagem_id}` : null, imagemId: p.imagem_id,
      numeroSorteado: p.numero_sorteado, entregue: p.entregue, ganhoEm: p.ganho_em,
      ganhador: p.ganhador_cartela_id ? {
        nome: paraAdm ? p.ganhador_nome : nomePublico(p.ganhador_nome), cidade: p.ganhador_cidade,
        cartela: nCartela(p.ganhador_cartela_id), numeros: p.cartela_numeros,
        ...(paraAdm ? { telefone: p.ganhador_telefone, cpf: p.ganhador_cpf, email: p.ganhador_email } : {}),
      } : null,
    })),
    sorteados: sorteados.map((x) => ({ numero: x.numero, resultado: x.resultado, cartela: x.cartela_id ? nCartela(x.cartela_id) : null, premioId: x.premio_id, em: x.criado_em })),
  };
}

async function emitirSorteio(id) {
  const s = await sorteioCompleto(id);
  if (s) io.to('sorteio:' + id).emit('sorteio', s);
  io.to('publico').emit('sorteios_mudou');
  io.to('adm').emit('adm_atualizar', { sorteioId: id });
}

function compraFmt(c, cartelas) {
  return {
    id: c.id, sorteioId: c.sorteio_id, qtd: c.qtd, valor: Number(c.valor), status: c.status, modo: c.modo,
    copiaCola: c.pix_copia_cola, qr: c.pix_qr, avisouPago: c.avisou_pago, expiraEm: c.expira_em,
    criadoEm: c.criado_em, pagoEm: c.pago_em,
    cartelas: (cartelas || []).map((x) => ({ id: x.id, numero: nCartela(x.id), numeros: x.numeros })),
  };
}

// ======================= PAGAMENTO =======================
async function confirmarPagamento(compraId, via) {
  const r = await q(`UPDATE compras SET status='pago', pago_em=now(), obs=COALESCE(obs,'')||$2 WHERE id=$1 AND status='pendente' RETURNING *`, [compraId, `[pago via ${via}]`]);
  let c = r.rows[0];
  if (!c) {
    // pagou depois de expirar/cancelar: marca para o ADM devolver
    const r2 = await q(`UPDATE compras SET status='pago_atrasado', pago_em=now() WHERE id=$1 AND status IN ('expirado','cancelado') RETURNING *`, [compraId]);
    if (r2.rows[0]) {
      io.to('adm').emit('adm_alerta', { tipo: 'pago_atrasado', compraId, msg: `Compra #${compraId} foi paga depois de expirar. Devolva o valor.` });
      io.to('adm').emit('adm_atualizar', {});
    }
    return false;
  }
  const cartelas = (await q(`SELECT * FROM cartelas WHERE compra_id=$1 ORDER BY id`, [compraId])).rows;
  io.to('jogador:' + c.jogador_id).emit('compra_paga', compraFmt(c, cartelas));
  const j = (await q(`SELECT nome FROM jogadores WHERE id=$1`, [c.jogador_id])).rows[0];
  io.to('adm').emit('adm_alerta', { tipo: 'pago', compraId, msg: `✅ ${j?.nome || 'Jogador'} pagou ${c.qtd} cartela(s) - R$ ${Number(c.valor).toFixed(2)}` });
  emitirSorteio(c.sorteio_id);
  return true;
}

async function liberarNumeros(compraIds) {
  if (!compraIds.length) return;
  await q(`DELETE FROM cartela_numeros WHERE cartela_id IN (SELECT id FROM cartelas WHERE compra_id = ANY($1))`, [compraIds]);
}

async function verificarCompraAuto(c) {
  const g = gateways[c.gateway];
  if (!g || !c.pagamento_id) return;
  try {
    const st = await g.consultar(CFG, c.pagamento_id);
    if (st === 'pago') await confirmarPagamento(c.id, c.gateway);
  } catch (e) { console.log('[CONSULTA PIX]', c.id, e.message); }
}

// roda a cada 20s: expira reservas e consulta Pix automático
let rodandoCiclo = false;
async function ciclo() {
  if (rodandoCiclo) return;
  rodandoCiclo = true;
  try {
    // 1. consulta pagamentos automáticos pendentes (e os que expiraram há pouco)
    const pend = (await q(`SELECT * FROM compras WHERE modo='auto' AND pagamento_id IS NOT NULL AND
      (status='pendente' OR (status IN ('expirado','cancelado') AND expira_em > now() - interval '2 hours'))`)).rows;
    for (const c of pend) await verificarCompraAuto(c);
    // 2. expira reservas vencidas (manual só expira se o jogador não avisou que pagou)
    const exp = (await q(`UPDATE compras SET status='expirado' WHERE status='pendente' AND expira_em < now() AND avisou_pago=false RETURNING id, jogador_id, sorteio_id`)).rows;
    if (exp.length) {
      await liberarNumeros(exp.map((x) => x.id));
      exp.forEach((x) => io.to('jogador:' + x.jogador_id).emit('compra_expirada', { id: x.id }));
      io.to('adm').emit('adm_atualizar', {});
      console.log('[EXPIRADAS]', exp.map((x) => x.id).join(','));
    }
  } catch (e) { console.log('[CICLO]', e.message); }
  rodandoCiclo = false;
}

// ======================= ROTAS PÚBLICAS =======================
app.get('/health', (_, res) => res.json({ status: 'ok' }));

app.get('/midia/:id', wrap(async (req, res) => {
  const r = await q(`SELECT mime, dados FROM midias WHERE id=$1`, [parseInt(req.params.id) || 0]);
  if (!r.rows[0]) return res.sendStatus(404);
  res.set('Content-Type', r.rows[0].mime).set('Cache-Control', 'public, max-age=86400').send(r.rows[0].dados);
}));

app.get('/api/config', (_, res) => ok(res, { config: configPublica() }));

app.get('/api/sorteios', wrap(async (_, res) => {
  const ativos = (await q(`SELECT id FROM sorteios WHERE status IN ('aberto','encerrado','ao_vivo') ORDER BY data_hora`)).rows;
  const lista = [];
  for (const s of ativos) lista.push(await sorteioCompleto(s.id));
  ok(res, { sorteios: lista });
}));

app.get('/api/sorteios/:id', wrap(async (req, res) => {
  const s = await sorteioCompleto(parseInt(req.params.id) || 0);
  if (!s || s.status === 'rascunho') return erro(res, 'Sorteio não encontrado', 404);
  ok(res, { sorteio: s });
}));

app.get('/api/sorteios/:id/disponivel', wrap(async (req, res) => {
  const nums = String(req.query.n || '').split(',').map(num4).filter(Boolean);
  const r = await q(`SELECT numero FROM cartela_numeros WHERE sorteio_id=$1 AND numero = ANY($2)`, [parseInt(req.params.id) || 0, nums]);
  const ocupados = r.rows.map((x) => x.numero);
  ok(res, { ocupados, livres: nums.filter((n) => !ocupados.includes(n)) });
}));

async function numerosLivresAleatorios(sorteioId, qtd, evitar = []) {
  const usados = new Set((await q(`SELECT numero FROM cartela_numeros WHERE sorteio_id=$1`, [sorteioId])).rows.map((x) => x.numero));
  evitar.forEach((n) => usados.add(n));
  if (usados.size + qtd > 10000) throw new Error('Não há números suficientes disponíveis neste sorteio');
  const out = [];
  while (out.length < qtd) {
    const n = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    if (!usados.has(n)) { usados.add(n); out.push(n); }
  }
  return out;
}

app.get('/api/sorteios/:id/surpresinha', wrap(async (req, res) => {
  const qtd = Math.min(parseInt(req.query.qtd) || 1, 50);
  const evitar = String(req.query.evitar || '').split(',').map(num4).filter(Boolean);
  const nums = await numerosLivresAleatorios(parseInt(req.params.id) || 0, qtd * 4, evitar);
  const cartelas = [];
  for (let i = 0; i < qtd; i++) cartelas.push(nums.slice(i * 4, i * 4 + 4));
  ok(res, { cartelas, numeros: nums });
}));

// cadastro / login
app.post('/api/cadastro', wrap(async (req, res) => {
  let { nome, cpf, telefone, email, cidade } = req.body || {};
  nome = String(nome || '').trim(); cpf = so(cpf); telefone = so(telefone); email = String(email || '').trim().toLowerCase(); cidade = String(cidade || '').trim();
  if (nome.split(/\s+/).length < 2) return erro(res, 'Digite seu nome completo');
  if (!cpfValido(cpf)) return erro(res, 'CPF inválido');
  if (telefone.length < 10 || telefone.length > 11) return erro(res, 'Telefone inválido (DDD + número)');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return erro(res, 'E-mail inválido');
  if (!cidade) return erro(res, 'Digite sua cidade');
  const ex = (await q(`SELECT * FROM jogadores WHERE cpf=$1`, [cpf])).rows[0];
  if (ex) return erro(res, 'Este CPF já tem cadastro. Use "Entrar" com CPF e telefone.');
  const token = crypto.randomBytes(24).toString('hex');
  const j = (await q(`INSERT INTO jogadores(nome,cpf,telefone,email,cidade,token) VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [nome, cpf, telefone, email, cidade, token])).rows[0];
  ok(res, { token, jogador: { nome: j.nome, cidade: j.cidade, email: j.email, telefone: j.telefone, cpf: j.cpf } });
}));

app.post('/api/login', wrap(async (req, res) => {
  const cpf = so(req.body?.cpf), tel = so(req.body?.telefone);
  const j = (await q(`SELECT * FROM jogadores WHERE cpf=$1`, [cpf])).rows[0];
  if (!j || j.telefone !== tel) return erro(res, 'CPF ou telefone não conferem');
  let token = j.token;
  if (!token) { token = crypto.randomBytes(24).toString('hex'); await q(`UPDATE jogadores SET token=$1 WHERE id=$2`, [token, j.id]); }
  ok(res, { token, jogador: { nome: j.nome, cidade: j.cidade, email: j.email, telefone: j.telefone, cpf: j.cpf } });
}));

app.get('/api/eu', jogador(async (req, res) => {
  const j = req.jogador;
  ok(res, { jogador: { nome: j.nome, cidade: j.cidade, email: j.email, telefone: j.telefone, cpf: j.cpf } });
}));

app.put('/api/eu', jogador(async (req, res) => {
  const { email, cidade, telefone } = req.body || {};
  const tel = so(telefone);
  if (tel && (tel.length < 10 || tel.length > 11)) return erro(res, 'Telefone inválido');
  await q(`UPDATE jogadores SET email=COALESCE(NULLIF($1,''),email), cidade=COALESCE(NULLIF($2,''),cidade), telefone=COALESCE(NULLIF($3,''),telefone) WHERE id=$4`,
    [String(email || '').trim().toLowerCase(), String(cidade || '').trim(), tel, req.jogador.id]);
  ok(res);
}));

// compra
app.post('/api/compras', jogador(async (req, res) => {
  const j = req.jogador;
  const sorteioId = parseInt(req.body?.sorteioId) || 0;
  let cartelas = Array.isArray(req.body?.cartelas) ? req.body.cartelas : null;
  const qtdAuto = parseInt(req.body?.qtd) || 0;

  const s = (await q(`SELECT * FROM sorteios WHERE id=$1`, [sorteioId])).rows[0];
  if (!s || s.status !== 'aberto') return erro(res, 'As vendas deste sorteio não estão abertas');

  const pend = (await q(`SELECT COUNT(*)::int n FROM compras WHERE jogador_id=$1 AND status='pendente'`, [j.id])).rows[0].n;
  if (pend >= CFG.maxComprasPendentes) return erro(res, 'Você tem compras aguardando pagamento. Pague ou espere expirar antes de fazer outra.');

  if (!cartelas) {
    if (qtdAuto < 1) return erro(res, 'Escolha a quantidade de cartelas');
    const nums = await numerosLivresAleatorios(sorteioId, qtdAuto * 4);
    cartelas = [];
    for (let i = 0; i < qtdAuto; i++) cartelas.push(nums.slice(i * 4, i * 4 + 4));
  }
  if (!cartelas.length) return erro(res, 'Nenhuma cartela');
  if (cartelas.length > CFG.maxCartelasCompra) return erro(res, `Máximo de ${CFG.maxCartelasCompra} cartelas por compra`);
  const todos = [];
  for (const c of cartelas) {
    if (!Array.isArray(c) || c.length !== 4) return erro(res, 'Cada cartela precisa de 4 números');
    for (const n of c) {
      const v = num4(n);
      if (!v) return erro(res, `Número inválido: ${n}`);
      if (todos.includes(v)) return erro(res, `O número ${v} está repetido`);
      todos.push(v);
    }
  }
  const norm = cartelas.map((c) => c.map(num4));
  const qtd = norm.length;
  const valor = Number(s.valor_cartela) * qtd;
  const modoAuto = CFG.pixModo === 'auto' && gatewayConfigurado(CFG);
  const expiraSeg = Math.max(2, parseInt(CFG.reservaMinutos) || 15) * 60;

  const client = await pool.connect();
  let compra, cartelasCriadas = [];
  try {
    await client.query('BEGIN');
    compra = (await client.query(
      `INSERT INTO compras(sorteio_id, jogador_id, qtd, valor, modo, gateway, expira_em) VALUES($1,$2,$3,$4,$5,$6, now() + ($7 || ' seconds')::interval) RETURNING *`,
      [sorteioId, j.id, qtd, valor, modoAuto ? 'auto' : 'manual', modoAuto ? CFG.gateway : null, String(expiraSeg)])).rows[0];
    for (const nums of norm) {
      const c = (await client.query(`INSERT INTO cartelas(compra_id, sorteio_id, jogador_id, numeros) VALUES($1,$2,$3,$4) RETURNING *`, [compra.id, sorteioId, j.id, nums])).rows[0];
      for (const n of nums) {
        const r = await client.query(`INSERT INTO cartela_numeros(sorteio_id, numero, cartela_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING numero`, [sorteioId, n, c.id]);
        if (!r.rows[0]) { const e = new Error(`O número ${n} acabou de ser escolhido por outra pessoa. Escolha outro.`); e.ocupado = n; throw e; }
      }
      cartelasCriadas.push(c);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    if (e.ocupado) return res.status(409).json({ ok: false, erro: e.message, ocupado: e.ocupado });
    throw e;
  }
  client.release();

  if (modoAuto) {
    try {
      const p = await gateways[CFG.gateway].criar(CFG, {
        valor, descricao: `${CFG.nome} - ${qtd} cartela(s)`, jogador: j, referencia: `C${compra.id}`, expiraSeg,
        notificacao: DOMINIO ? `https://${DOMINIO}/webhook/${CFG.gateway}` : undefined,
      });
      compra = (await q(`UPDATE compras SET pagamento_id=$1, pix_copia_cola=$2, pix_qr=$3 WHERE id=$4 RETURNING *`, [p.pagamentoId, p.copiaCola, p.qr, compra.id])).rows[0];
    } catch (e) {
      console.log('[PIX AUTO ERRO]', e.message);
      await q(`UPDATE compras SET status='cancelado', obs=$2 WHERE id=$1`, [compra.id, 'Erro Pix: ' + e.message]);
      await liberarNumeros([compra.id]);
      return erro(res, 'Não foi possível gerar o Pix agora. Tente de novo em instantes.');
    }
  }
  io.to('adm').emit('adm_alerta', { tipo: 'nova_compra', compraId: compra.id, msg: `🛒 ${j.nome} reservou ${qtd} cartela(s)` });
  io.to('adm').emit('adm_atualizar', {});
  ok(res, { compra: compraFmt(compra, cartelasCriadas) });
}));

app.get('/api/compras/:id', jogador(async (req, res) => {
  const c = (await q(`SELECT * FROM compras WHERE id=$1 AND jogador_id=$2`, [parseInt(req.params.id) || 0, req.jogador.id])).rows[0];
  if (!c) return erro(res, 'Compra não encontrada', 404);
  if (c.status === 'pendente' && c.modo === 'auto') await verificarCompraAuto(c);
  const c2 = (await q(`SELECT * FROM compras WHERE id=$1`, [c.id])).rows[0];
  const cartelas = (await q(`SELECT * FROM cartelas WHERE compra_id=$1 ORDER BY id`, [c.id])).rows;
  ok(res, { compra: compraFmt(c2, cartelas) });
}));

app.post('/api/compras/:id/avisei', jogador(async (req, res) => {
  const c = (await q(`UPDATE compras SET avisou_pago=true WHERE id=$1 AND jogador_id=$2 AND status='pendente' AND modo='manual' RETURNING *`, [parseInt(req.params.id) || 0, req.jogador.id])).rows[0];
  if (!c) return erro(res, 'Compra não está aguardando pagamento');
  io.to('adm').emit('adm_alerta', { tipo: 'avisou_pago', compraId: c.id, msg: `💰 ${req.jogador.nome} avisou que pagou R$ ${Number(c.valor).toFixed(2)}. Confira e libere.` });
  io.to('adm').emit('adm_atualizar', {});
  ok(res);
}));

app.post('/api/compras/:id/cancelar', jogador(async (req, res) => {
  const c = (await q(`UPDATE compras SET status='cancelado' WHERE id=$1 AND jogador_id=$2 AND status='pendente' RETURNING id`, [parseInt(req.params.id) || 0, req.jogador.id])).rows[0];
  if (!c) return erro(res, 'Não é possível cancelar');
  await liberarNumeros([c.id]);
  io.to('adm').emit('adm_atualizar', {});
  ok(res);
}));

app.get('/api/meus-bilhetes', jogador(async (req, res) => {
  const r = await q(`
    SELECT c.id, c.numeros, co.id AS compra_id, co.status, co.modo, co.expira_em, co.avisou_pago,
           s.id AS sorteio_id, s.titulo, s.data_hora, s.status AS sorteio_status,
           (SELECT json_agg(json_build_object('ordem', p.ordem, 'descricao', p.descricao, 'valor', p.valor, 'numero', p.numero_sorteado))
              FROM premios p WHERE p.ganhador_cartela_id = c.id) AS premios
    FROM cartelas c JOIN compras co ON co.id=c.compra_id JOIN sorteios s ON s.id=c.sorteio_id
    WHERE c.jogador_id=$1 ORDER BY s.data_hora DESC, c.id DESC LIMIT 300`, [req.jogador.id]);
  ok(res, {
    bilhetes: r.rows.map((x) => ({
      id: x.id, numero: nCartela(x.id), numeros: x.numeros, compraId: x.compra_id, status: x.status, modo: x.modo,
      expiraEm: x.expira_em, avisouPago: x.avisou_pago,
      sorteio: { id: x.sorteio_id, titulo: x.titulo, dataHora: x.data_hora, status: x.sorteio_status },
      premios: x.premios || [],
    })),
  });
}));

app.get('/api/resultados', wrap(async (req, res) => {
  const lim = Math.min(parseInt(req.query.limite) || 20, 100);
  const ids = (await q(`SELECT id FROM sorteios WHERE status IN ('finalizado','ao_vivo') ORDER BY data_hora DESC LIMIT $1`, [lim])).rows;
  const lista = [];
  for (const s of ids) lista.push(await sorteioCompleto(s.id));
  ok(res, { sorteios: lista });
}));

app.get('/api/ganhadores', wrap(async (req, res) => {
  const lim = Math.min(parseInt(req.query.limite) || 30, 200);
  const r = await q(`
    SELECT p.*, s.titulo, s.data_hora, j.nome, j.cidade, c.numeros
    FROM premios p JOIN sorteios s ON s.id=p.sorteio_id
    JOIN cartelas c ON c.id=p.ganhador_cartela_id JOIN jogadores j ON j.id=c.jogador_id
    ORDER BY p.ganho_em DESC NULLS LAST LIMIT $1`, [lim]);
  ok(res, {
    ganhadores: r.rows.map((p) => ({
      nome: nomePublico(p.nome), cidade: p.cidade, ordem: p.ordem, descricao: p.descricao, valor: p.valor != null ? Number(p.valor) : null,
      imagem: p.imagem_id ? `/midia/${p.imagem_id}` : null, entregue: p.entregue, numero: p.numero_sorteado,
      cartela: nCartela(p.ganhador_cartela_id), numeros: p.numeros, sorteio: { id: p.sorteio_id, titulo: p.titulo, dataHora: p.data_hora },
    })),
  });
}));

app.get('/api/cartela/:numero', wrap(async (req, res) => {
  const id = parseInt(so(req.params.numero)) || 0;
  const r = (await q(`SELECT c.*, co.status, s.titulo, s.data_hora, s.status AS sorteio_status, j.nome, j.cidade
    FROM cartelas c JOIN compras co ON co.id=c.compra_id JOIN sorteios s ON s.id=c.sorteio_id JOIN jogadores j ON j.id=c.jogador_id WHERE c.id=$1`, [id])).rows[0];
  if (!r || r.status !== 'pago') return erro(res, 'Cartela não encontrada', 404);
  const premios = (await q(`SELECT ordem, descricao, valor, numero_sorteado FROM premios WHERE ganhador_cartela_id=$1`, [id])).rows;
  ok(res, { cartela: { numero: nCartela(r.id), numeros: r.numeros, dono: nomePublico(r.nome), cidade: r.cidade, sorteio: { id: r.sorteio_id, titulo: r.titulo, dataHora: r.data_hora, status: r.sorteio_status }, premios } });
}));

// webhooks: só usam o ID recebido e confirmam consultando o próprio gateway
function webhook(req, res) {
  res.sendStatus(200);
  const b = req.body || {};
  const ids = [b?.data?.id, b?.resource, b?.payment?.id, b?.id, ...(Array.isArray(b?.pix) ? b.pix.map((p) => p.txid) : [])]
    .filter(Boolean).map(String);
  if (!ids.length) return;
  q(`SELECT * FROM compras WHERE pagamento_id = ANY($1)`, [ids])
    .then((r) => Promise.all(r.rows.map(verificarCompraAuto)))
    .catch((e) => console.log('[WEBHOOK]', e.message));
}
app.post('/webhook/:gateway', webhook);
app.post('/webhook/:gateway/pix', webhook); // Efí chama com /pix no final

// ======================= ROTAS DO ADM =======================
app.post('/api/adm/login', (req, res) => {
  if (!ADM_SENHA) return erro(res, 'Senha do ADM não configurada no servidor (variável ADM_SENHA)');
  if (String(req.body?.senha || '') !== ADM_SENHA) return erro(res, 'Senha incorreta', 401);
  ok(res, { token: tokenAdm() });
});

app.get('/api/adm/painel', adm, wrap(async (_, res) => {
  const ativos = (await q(`SELECT id FROM sorteios WHERE status IN ('rascunho','aberto','encerrado','ao_vivo') ORDER BY data_hora`)).rows;
  const lista = [];
  for (const s of ativos) {
    const sc = await sorteioCompleto(s.id, true);
    const t = (await q(`SELECT
      COALESCE(SUM(valor) FILTER (WHERE status='pago'),0) AS arrecadado,
      COUNT(*) FILTER (WHERE status='pendente')::int AS pendentes,
      COUNT(*) FILTER (WHERE status='pendente' AND avisou_pago)::int AS avisaram,
      COUNT(*) FILTER (WHERE status='pago_atrasado')::int AS atrasados
      FROM compras WHERE sorteio_id=$1`, [s.id])).rows[0];
    lista.push({ ...sc, arrecadado: Number(t.arrecadado), pendentes: t.pendentes, avisaram: t.avisaram, atrasados: t.atrasados });
  }
  const jog = (await q(`SELECT COUNT(*)::int n FROM jogadores`)).rows[0].n;
  ok(res, { sorteios: lista, jogadores: jog, pixAutoOk: gatewayConfigurado(CFG), pixModo: CFG.pixModo, link: DOMINIO ? `https://${DOMINIO}` : '' });
}));

app.get('/api/adm/config', adm, (_, res) => {
  const c = { ...CFG };
  c.efiCertBase64 = CFG.efiCertBase64 ? '(certificado enviado)' : '';
  ok(res, { config: c, gatewayOk: gatewayConfigurado(CFG), link: DOMINIO ? `https://${DOMINIO}` : '' });
});

app.post('/api/adm/config', adm, wrap(async (req, res) => {
  const b = req.body || {};
  for (const k of Object.keys(CONFIG_PADRAO)) {
    if (!(k in b)) continue;
    let v = b[k];
    if (k === 'efiCertBase64' && (v === '(certificado enviado)' || v === undefined)) continue;
    if (typeof CONFIG_PADRAO[k] === 'number') v = Number(v) || 0;
    if (typeof CONFIG_PADRAO[k] === 'boolean') v = v === true || v === 'true';
    if (k === 'pacotes') v = (Array.isArray(v) ? v : String(v).split(',')).map((x) => parseInt(x)).filter((x) => x > 0).slice(0, 8);
    if (typeof CONFIG_PADRAO[k] === 'string' && typeof v === 'string') v = v.trim();
    CFG[k] = v;
  }
  if (CFG.reservaMinutos < 2) CFG.reservaMinutos = 2;
  await salvarConfig();
  io.to('publico').emit('config_mudou');
  ok(res, { gatewayOk: gatewayConfigurado(CFG) });
}));

app.post('/api/adm/testar-pix', adm, wrap(async (_, res) => {
  if (!gatewayConfigurado(CFG)) return erro(res, 'Preencha as credenciais do banco escolhido');
  const p = await gateways[CFG.gateway].criar(CFG, {
    valor: 1, descricao: 'Teste de configuração', referencia: 'TESTE' + Date.now(), expiraSeg: 300,
    jogador: { nome: 'Teste Configuracao', cpf: '19100000000', email: 'teste@teste.com', telefone: '37999999999' },
  });
  ok(res, { copiaCola: p.copiaCola, qr: p.qr });
}));

app.post('/api/adm/midia', adm, wrap(async (req, res) => {
  const m = String(req.body?.dataUrl || '').match(/^data:(image\/[a-z+]+);base64,(.+)$/);
  if (!m) return erro(res, 'Imagem inválida');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 3 * 1024 * 1024) return erro(res, 'Imagem muito grande (máx 3MB)');
  const r = await q(`INSERT INTO midias(mime, dados) VALUES($1,$2) RETURNING id`, [m[1], buf]);
  ok(res, { id: r.rows[0].id, url: `/midia/${r.rows[0].id}` });
}));

// sorteios
app.get('/api/adm/sorteios', adm, wrap(async (_, res) => {
  const r = await q(`SELECT s.*, (SELECT COUNT(*)::int FROM cartelas c JOIN compras co ON co.id=c.compra_id WHERE c.sorteio_id=s.id AND co.status='pago') AS vendidas,
    (SELECT COALESCE(SUM(valor),0) FROM compras WHERE sorteio_id=s.id AND status='pago') AS arrecadado,
    (SELECT COUNT(*)::int FROM premios WHERE sorteio_id=s.id) AS n_premios
    FROM sorteios s ORDER BY s.data_hora DESC LIMIT 200`);
  ok(res, { sorteios: r.rows.map((s) => ({ id: s.id, titulo: s.titulo, dataHora: s.data_hora, valorCartela: Number(s.valor_cartela), youtube: s.youtube_link, status: s.status, vendidas: s.vendidas, arrecadado: Number(s.arrecadado), nPremios: s.n_premios })) });
}));

app.get('/api/adm/sorteios/:id', adm, wrap(async (req, res) => {
  const s = await sorteioCompleto(parseInt(req.params.id) || 0, true);
  if (!s) return erro(res, 'Sorteio não encontrado', 404);
  ok(res, { sorteio: s });
}));

app.post('/api/adm/sorteios', adm, wrap(async (req, res) => {
  const { titulo, dataHora, valorCartela, youtube, premios } = req.body || {};
  if (!titulo || !dataHora || !(Number(valorCartela) > 0)) return erro(res, 'Preencha título, data/hora e valor da cartela');
  const s = (await q(`INSERT INTO sorteios(titulo, data_hora, valor_cartela, youtube_link) VALUES($1,$2,$3,$4) RETURNING *`, [titulo, dataHora, Number(valorCartela), youtube || ''])).rows[0];
  if (Array.isArray(premios)) {
    let o = 1;
    for (const p of premios) if (p?.descricao) await q(`INSERT INTO premios(sorteio_id, ordem, descricao, valor) VALUES($1,$2,$3,$4)`, [s.id, o++, p.descricao, p.valor ? Number(p.valor) : null]);
  }
  ok(res, { id: s.id });
}));

app.put('/api/adm/sorteios/:id', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const s = (await q(`SELECT * FROM sorteios WHERE id=$1`, [id])).rows[0];
  if (!s) return erro(res, 'Sorteio não encontrado', 404);
  const { titulo, dataHora, valorCartela, youtube } = req.body || {};
  const vendas = (await q(`SELECT COUNT(*)::int n FROM compras WHERE sorteio_id=$1 AND status IN ('pago','pendente')`, [id])).rows[0].n;
  if (valorCartela !== undefined && Number(valorCartela) !== Number(s.valor_cartela) && vendas > 0) return erro(res, 'Não dá pra mudar o valor depois que começou a vender');
  await q(`UPDATE sorteios SET titulo=COALESCE($1,titulo), data_hora=COALESCE($2,data_hora), valor_cartela=COALESCE($3,valor_cartela), youtube_link=COALESCE($4,youtube_link) WHERE id=$5`,
    [titulo || null, dataHora || null, valorCartela !== undefined ? Number(valorCartela) : null, youtube !== undefined ? youtube : null, id]);
  emitirSorteio(id);
  ok(res);
}));

const TRANSICOES = {
  rascunho: ['aberto', 'cancelado'],
  aberto: ['encerrado', 'ao_vivo', 'cancelado', 'rascunho'],
  encerrado: ['aberto', 'ao_vivo', 'cancelado'],
  ao_vivo: ['encerrado', 'finalizado'],
  finalizado: [],
  cancelado: [],
};
app.post('/api/adm/sorteios/:id/status', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const novo = String(req.body?.status || '');
  const s = (await q(`SELECT * FROM sorteios WHERE id=$1`, [id])).rows[0];
  if (!s) return erro(res, 'Sorteio não encontrado', 404);
  if (!TRANSICOES[s.status]?.includes(novo)) return erro(res, `Não dá pra passar de "${s.status}" para "${novo}"`);
  if (novo === 'ao_vivo') {
    const np = (await q(`SELECT COUNT(*)::int n FROM premios WHERE sorteio_id=$1`, [id])).rows[0].n;
    if (!np) return erro(res, 'Cadastre pelo menos 1 prêmio antes de iniciar');
    // começou o sorteio: cancela tudo que não foi pago
    const canc = (await q(`UPDATE compras SET status='cancelado', obs=COALESCE(obs,'')||'[sorteio iniciado]' WHERE sorteio_id=$1 AND status='pendente' RETURNING id, jogador_id`, [id])).rows;
    await liberarNumeros(canc.map((c) => c.id));
    canc.forEach((c) => io.to('jogador:' + c.jogador_id).emit('compra_expirada', { id: c.id }));
  }
  if (novo === 'cancelado' && s.status !== 'rascunho') {
    const pagos = (await q(`SELECT COUNT(*)::int n FROM compras WHERE sorteio_id=$1 AND status='pago'`, [id])).rows[0].n;
    if (pagos && req.body?.confirmar !== true) return erro(res, `Este sorteio tem ${pagos} compra(s) paga(s). Confirme o cancelamento (você vai precisar devolver os valores).`);
    const canc = (await q(`UPDATE compras SET status='cancelado' WHERE sorteio_id=$1 AND status='pendente' RETURNING id`, [id])).rows;
    await liberarNumeros(canc.map((c) => c.id));
  }
  await q(`UPDATE sorteios SET status=$1, finalizado_em = CASE WHEN $1='finalizado' THEN now() ELSE finalizado_em END WHERE id=$2`, [novo, id]);
  emitirSorteio(id);
  ok(res);
}));

app.delete('/api/adm/sorteios/:id', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const n = (await q(`SELECT COUNT(*)::int n FROM compras WHERE sorteio_id=$1 AND status IN ('pago','pendente','pago_atrasado')`, [id])).rows[0].n;
  if (n) return erro(res, 'Este sorteio tem compras. Cancele em vez de apagar.');
  await q(`DELETE FROM sorteios WHERE id=$1`, [id]);
  io.to('publico').emit('sorteios_mudou');
  ok(res);
}));

// prêmios
app.post('/api/adm/sorteios/:id/premios', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const { descricao, valor, imagemId } = req.body || {};
  if (!descricao) return erro(res, 'Digite a descrição do prêmio');
  const s = (await q(`SELECT status FROM sorteios WHERE id=$1`, [id])).rows[0];
  if (!s || ['finalizado', 'cancelado'].includes(s.status)) return erro(res, 'Sorteio não aceita mais prêmios');
  const o = (await q(`SELECT COALESCE(MAX(ordem),0)+1 AS o FROM premios WHERE sorteio_id=$1`, [id])).rows[0].o;
  await q(`INSERT INTO premios(sorteio_id, ordem, descricao, valor, imagem_id) VALUES($1,$2,$3,$4,$5)`, [id, o, descricao, valor ? Number(valor) : null, imagemId || null]);
  emitirSorteio(id);
  ok(res);
}));

app.put('/api/adm/premios/:id', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const p = (await q(`SELECT * FROM premios WHERE id=$1`, [id])).rows[0];
  if (!p) return erro(res, 'Prêmio não encontrado', 404);
  const { descricao, valor, imagemId, ordem } = req.body || {};
  await q(`UPDATE premios SET descricao=COALESCE($1,descricao), valor=$2, imagem_id=$3, ordem=COALESCE($4,ordem) WHERE id=$5`,
    [descricao || null, valor === '' || valor == null ? null : Number(valor), imagemId === undefined ? p.imagem_id : imagemId || null, ordem ? parseInt(ordem) : null, id]);
  emitirSorteio(p.sorteio_id);
  ok(res);
}));

app.delete('/api/adm/premios/:id', adm, wrap(async (req, res) => {
  const p = (await q(`SELECT * FROM premios WHERE id=$1`, [parseInt(req.params.id) || 0])).rows[0];
  if (!p) return erro(res, 'Prêmio não encontrado', 404);
  if (p.ganhador_cartela_id) return erro(res, 'Este prêmio já tem ganhador');
  await q(`DELETE FROM premios WHERE id=$1`, [p.id]);
  emitirSorteio(p.sorteio_id);
  ok(res);
}));

app.post('/api/adm/premios/:id/entregue', adm, wrap(async (req, res) => {
  const v = req.body?.entregue !== false;
  const p = (await q(`UPDATE premios SET entregue=$1, entregue_em=CASE WHEN $1 THEN now() ELSE NULL END WHERE id=$2 AND ganhador_cartela_id IS NOT NULL RETURNING sorteio_id`, [v, parseInt(req.params.id) || 0])).rows[0];
  if (!p) return erro(res, 'Prêmio sem ganhador');
  emitirSorteio(p.sorteio_id);
  ok(res);
}));

// compras / participantes
app.get('/api/adm/compras', adm, wrap(async (req, res) => {
  const cond = [], par = [];
  if (req.query.sorteio) { par.push(parseInt(req.query.sorteio)); cond.push(`co.sorteio_id=$${par.length}`); }
  if (req.query.status === 'avisou') cond.push(`co.status='pendente' AND co.avisou_pago`);
  else if (req.query.status) { par.push(req.query.status); cond.push(`co.status=$${par.length}`); }
  if (req.query.busca) {
    const b = String(req.query.busca).trim();
    par.push('%' + b.toLowerCase() + '%'); const i = par.length;
    par.push(so(b) || '-'); const k = par.length;
    cond.push(`(lower(j.nome) LIKE $${i} OR j.cpf LIKE '%'||$${k}||'%' OR j.telefone LIKE '%'||$${k}||'%' OR EXISTS(SELECT 1 FROM cartelas c2 WHERE c2.compra_id=co.id AND (c2.id::text = ltrim($${k},'0') OR $${k} = ANY(c2.numeros))))`);
  }
  const r = await q(`SELECT co.*, j.nome, j.cpf, j.telefone, j.email, j.cidade, s.titulo,
      (SELECT json_agg(json_build_object('id', c.id, 'numeros', c.numeros) ORDER BY c.id) FROM cartelas c WHERE c.compra_id=co.id) AS cartelas
    FROM compras co JOIN jogadores j ON j.id=co.jogador_id JOIN sorteios s ON s.id=co.sorteio_id
    ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''} ORDER BY co.avisou_pago DESC, co.id DESC LIMIT 300`, par);
  ok(res, {
    compras: r.rows.map((c) => ({
      ...compraFmt(c, (c.cartelas || [])), sorteio: c.titulo, obs: c.obs,
      jogador: { id: c.jogador_id, nome: c.nome, cpf: c.cpf, telefone: c.telefone, email: c.email, cidade: c.cidade },
    })),
  });
}));

app.post('/api/adm/compras/:id/aprovar', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const c = (await q(`SELECT co.*, s.status AS s_status FROM compras co JOIN sorteios s ON s.id=co.sorteio_id WHERE co.id=$1`, [id])).rows[0];
  if (!c) return erro(res, 'Compra não encontrada', 404);
  if (c.status !== 'pendente') return erro(res, `Compra está "${c.status}", não dá pra aprovar`);
  if (!['aberto', 'encerrado'].includes(c.s_status)) return erro(res, 'O sorteio já começou ou terminou');
  await confirmarPagamento(id, 'ADM');
  ok(res);
}));

app.post('/api/adm/compras/:id/rejeitar', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const c = (await q(`UPDATE compras SET status='cancelado', obs=COALESCE(obs,'')||$2 WHERE id=$1 AND status='pendente' RETURNING *`, [id, '[rejeitada pelo ADM' + (req.body?.motivo ? ': ' + req.body.motivo : '') + ']'])).rows[0];
  if (!c) return erro(res, 'Compra não está pendente');
  await liberarNumeros([id]);
  io.to('jogador:' + c.jogador_id).emit('compra_expirada', { id, motivo: req.body?.motivo || 'Pagamento não identificado' });
  io.to('adm').emit('adm_atualizar', {});
  ok(res);
}));

app.post('/api/adm/compras/:id/devolvido', adm, wrap(async (req, res) => {
  const c = (await q(`UPDATE compras SET status='cancelado', obs=COALESCE(obs,'')||'[valor devolvido]' WHERE id=$1 AND status='pago_atrasado' RETURNING id`, [parseInt(req.params.id) || 0])).rows[0];
  if (!c) return erro(res, 'Compra não está como paga atrasada');
  io.to('adm').emit('adm_atualizar', {});
  ok(res);
}));

app.get('/api/adm/jogadores', adm, wrap(async (req, res) => {
  const b = String(req.query.busca || '').trim();
  const r = await q(`SELECT j.id, j.nome, j.cpf, j.telefone, j.email, j.cidade, j.criado_em,
     (SELECT COUNT(*)::int FROM cartelas c JOIN compras co ON co.id=c.compra_id WHERE c.jogador_id=j.id AND co.status='pago') AS cartelas,
     (SELECT COALESCE(SUM(valor),0) FROM compras WHERE jogador_id=j.id AND status='pago') AS gasto
     FROM jogadores j WHERE ($1='' OR lower(j.nome) LIKE '%'||lower($1)||'%' OR j.cpf LIKE '%'||$2||'%' OR j.telefone LIKE '%'||$2||'%')
     ORDER BY j.id DESC LIMIT 300`, [b, so(b) || '-']);
  ok(res, { jogadores: r.rows.map((j) => ({ ...j, gasto: Number(j.gasto) })) });
}));

// sorteio ao vivo: ADM digita o número
app.post('/api/adm/sorteios/:id/numero', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const numero = num4(req.body?.numero);
  if (!numero || so(req.body?.numero).length !== 4) return erro(res, 'Digite os 4 dígitos do número');
  const client = await pool.connect();
  let resultado;
  try {
    await client.query('BEGIN');
    const s = (await client.query(`SELECT * FROM sorteios WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!s) throw new Error('Sorteio não encontrado');
    if (s.status !== 'ao_vivo') throw new Error('O sorteio não está ao vivo. Toque em "Iniciar sorteio" primeiro.');
    const ja = (await client.query(`SELECT 1 FROM sorteados WHERE sorteio_id=$1 AND numero=$2`, [id, numero])).rows[0];
    if (ja) throw new Error(`O número ${numero} já foi sorteado`);
    const premio = (await client.query(`SELECT * FROM premios WHERE sorteio_id=$1 AND ganhador_cartela_id IS NULL ORDER BY ordem, id LIMIT 1`, [id])).rows[0];
    if (!premio) throw new Error('Todos os prêmios já têm ganhador');
    const cart = (await client.query(`SELECT c.*, j.nome, j.cidade, j.telefone FROM cartela_numeros cn
      JOIN cartelas c ON c.id=cn.cartela_id JOIN compras co ON co.id=c.compra_id JOIN jogadores j ON j.id=c.jogador_id
      WHERE cn.sorteio_id=$1 AND cn.numero=$2 AND co.status='pago'`, [id, numero])).rows[0];
    let tipo = 'nao_vendido';
    if (cart) {
      const jaGanhou = (await client.query(`SELECT 1 FROM premios WHERE ganhador_cartela_id=$1`, [cart.id])).rows[0];
      tipo = jaGanhou && !CFG.permitirMultiplosPremios ? 'ja_premiada' : 'ganhou';
    }
    if (tipo === 'ganhou') {
      await client.query(`UPDATE premios SET ganhador_cartela_id=$1, numero_sorteado=$2, ganho_em=now() WHERE id=$3`, [cart.id, numero, premio.id]);
    }
    await client.query(`INSERT INTO sorteados(sorteio_id, numero, resultado, cartela_id, premio_id) VALUES($1,$2,$3,$4,$5)`,
      [id, numero, tipo, cart?.id || null, tipo === 'ganhou' ? premio.id : null]);
    const resta = (await client.query(`SELECT COUNT(*)::int n FROM premios WHERE sorteio_id=$1 AND ganhador_cartela_id IS NULL`, [id])).rows[0].n;
    if (resta === 0) await client.query(`UPDATE sorteios SET status='finalizado', finalizado_em=now() WHERE id=$1`, [id]);
    await client.query('COMMIT');
    resultado = {
      numero, tipo, finalizado: resta === 0,
      premio: { id: premio.id, ordem: premio.ordem, descricao: premio.descricao, valor: premio.valor != null ? Number(premio.valor) : null },
      ganhador: cart && tipo === 'ganhou' ? { nome: cart.nome, cidade: cart.cidade, telefone: cart.telefone, cartela: nCartela(cart.id), numeros: cart.numeros, jogadorId: cart.jogador_id } : null,
      cartela: cart ? nCartela(cart.id) : null,
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    return erro(res, e.message);
  }
  client.release();
  // aviso ao vivo para os jogadores (nome público)
  io.to('sorteio:' + id).emit('numero_sorteado', {
    ...resultado,
    ganhador: resultado.ganhador ? { nome: nomePublico(resultado.ganhador.nome), cidade: resultado.ganhador.cidade, cartela: resultado.ganhador.cartela, numeros: resultado.ganhador.numeros } : null,
  });
  if (resultado.ganhador) io.to('jogador:' + resultado.ganhador.jogadorId).emit('voce_ganhou', { numero, cartela: resultado.ganhador.cartela, premio: resultado.premio });
  emitirSorteio(id);
  ok(res, { resultado });
}));

app.post('/api/adm/sorteios/:id/desfazer', adm, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const u = (await q(`SELECT * FROM sorteados WHERE sorteio_id=$1 ORDER BY id DESC LIMIT 1`, [id])).rows[0];
  if (!u) return erro(res, 'Nenhum número para desfazer');
  if (u.premio_id) await q(`UPDATE premios SET ganhador_cartela_id=NULL, numero_sorteado=NULL, ganho_em=NULL, entregue=false WHERE id=$1`, [u.premio_id]);
  await q(`DELETE FROM sorteados WHERE id=$1`, [u.id]);
  await q(`UPDATE sorteios SET status='ao_vivo', finalizado_em=NULL WHERE id=$1 AND status='finalizado'`, [id]);
  io.to('sorteio:' + id).emit('numero_desfeito', { numero: u.numero });
  emitirSorteio(id);
  ok(res, { numero: u.numero });
}));

// ======================= SOCKET =======================
io.on('connection', (socket) => {
  socket.join('publico');
  socket.on('entrar_sorteio', (id) => {
    for (const r of socket.rooms) if (r.startsWith('sorteio:')) socket.leave(r);
    if (id) socket.join('sorteio:' + parseInt(id));
  });
  socket.on('jogador', async (token) => {
    try {
      const r = await q(`SELECT id FROM jogadores WHERE token=$1`, [String(token || '')]);
      if (r.rows[0]) socket.join('jogador:' + r.rows[0].id);
    } catch {}
  });
  socket.on('adm', (token, cb) => {
    const okk = tokenAdm() && token === tokenAdm();
    if (okk) socket.join('adm');
    if (typeof cb === 'function') cb({ ok: !!okk });
  });
});

// página do jogador para qualquer outra rota
app.get(/^\/(?!api|midia|socket\.io|webhook).*/, (_, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ======================= INICIAR =======================
(async () => {
  await initDb();
  await carregarConfig();
  if (!ADM_SENHA) console.log('⚠️  ADM_SENHA não definida: o app ADM não vai conseguir entrar.');
  setInterval(ciclo, 20000);
  server.listen(PORT, () => console.log(`Cartela da Sorte rodando na porta ${PORT}`));
})().catch((e) => { console.error('Falha ao iniciar:', e); process.exit(1); });
