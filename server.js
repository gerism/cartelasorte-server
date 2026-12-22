// server.js - Cartela da Sorte (um servidor para todos os ADMs)
// Cada ADM cria a própria conta no app. Os jogadores entram pelo link /usuario.
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const cors = require('cors');
const { Server } = require('socket.io');
const { pool, q, initDb } = require('./db');
const { gateways, gatewayConfigurado } = require('./pagamentos');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const DOMINIO = process.env.RAILWAY_PUBLIC_DOMAIN || process.env.DOMINIO || '';
// licença (dono do sistema)
const ADMIN_SENHA = process.env.ADMIN_SENHA || '';
// valores da licença: mudam pelo painel /admin (as variáveis do Railway são só o valor inicial)
const DONO_PADRAO = {
  trialDias: parseFloat(process.env.TRIAL_DIAS || '7'),
  valorAssinatura: parseFloat(process.env.VALOR_ASSINATURA || '49.90'),
  diasAssinatura: parseFloat(process.env.DIAS_ASSINATURA || '30'),
  mpToken: process.env.MP_TOKEN_ASSINATURA || '',
  chavePix: process.env.PIX_ASSINATURA_CHAVE || '',
  whatsapp: process.env.WHATSAPP_SUPORTE || '',
};
let DONO = { ...DONO_PADRAO };
async function carregarDono() {
  const r = await q(`SELECT valor FROM sistema WHERE chave='dono'`);
  DONO = { ...DONO_PADRAO, ...(r.rows[0]?.valor || {}) };
}
async function salvarDono() {
  await q(`INSERT INTO sistema(chave, valor) VALUES('dono',$1) ON CONFLICT (chave) DO UPDATE SET valor=$1`, [DONO]);
}

const RESERVADOS = ['api', 'midia', 'socket.io', 'webhook', 'webhook-assinatura', 'admin', 'health', 'favicon.ico', 'robots.txt', 'index.html', 'sw.js', 'manifest', 'icones', 'qr', 'cartaz'];

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: true }));

// ======================= UTIL =======================
const so = (s) => String(s || '').replace(/\D/g, '');
const num4 = (s) => { const d = so(s); return d.length >= 1 && d.length <= 4 ? d.padStart(4, '0') : null; };
const nCartela = (id) => String(id).padStart(7, '0');
const ok = (res, d = {}) => res.json({ ok: true, ...d });
const erro = (res, msg, code = 400, extra = {}) => res.status(code).json({ ok: false, erro: msg, ...extra });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.log('[ERRO]', req.method, req.path, e.message); erro(res, e.message || 'Erro interno', 500); });
// prêmio em dinheiro: o nome é montado pelo valor (assim, quando acumula, o nome acompanha)
const brlTxt = (v) => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const descPremio = (p) => (p.tipo === 'dinheiro' ? `${brlTxt(p.valor)} em dinheiro` : p.descricao);
const fotoUrl = (x) => (x ? `/midia/${x}` : null);
const linkDe = (usuario) => (DOMINIO ? `https://${DOMINIO}/${usuario}` : `/${usuario}`);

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
function hashSenha(senha) {
  const sal = crypto.randomBytes(16).toString('hex');
  return sal + ':' + crypto.scryptSync(String(senha), sal, 64).toString('hex');
}
function senhaConfere(senha, hash) {
  const [sal, h] = String(hash || '').split(':');
  if (!sal || !h) return false;
  const a = crypto.scryptSync(String(senha), sal, 64);
  const b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ======================= CONFIG POR CONTA =======================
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
  pixModo: 'manual',
  chavePix: '',
  nomeRecebedor: '',
  gateway: 'mercadopago',
  mpToken: '',
  asaasToken: '', asaasSandbox: false,
  pagbankToken: '', pagbankSandbox: false,
  efiClientId: '', efiClientSecret: '', efiCertBase64: '', efiCertSenha: '', efiChavePix: '', efiSandbox: false,
};
const cfgDe = (conta) => ({ ...CONFIG_PADRAO, ...(conta?.config || {}) });
// regulamento padrão: usado quando o ADM deixa o campo vazio; já sai com os dados e as regras da conta
function regulamentoPadrao(cfg) {
  const nome = cfg.nome || 'Cartela da Sorte';
  const wpp = String(cfg.whatsapp || '').replace(/\D/g, '');
  const wppTxt = wpp.length >= 10 ? `(${wpp.slice(0, 2)}) ${wpp.slice(2, wpp.length - 4)}-${wpp.slice(-4)}` : '';
  const pag = cfg.pixModo === 'auto' && gatewayConfigurado(cfg)
    ? 'O pagamento é confirmado automaticamente assim que o Pix cai, em poucos segundos.'
    : 'Depois de pagar, toque em "Já paguei". A organização confere o Pix e confirma a sua cartela.';
  return [
    `REGULAMENTO – ${nome.toUpperCase()}`,
    '',
    '1. A CARTELA',
    '• Cada cartela tem 4 números de 4 dígitos (de 0000 a 9999).',
    '• O valor da cartela é o informado em cada sorteio.',
    '• Você pode escolher os seus números ou usar a Surpresinha, em que o sistema escolhe por você.',
    '• Cada número só pode ser vendido uma vez por sorteio. Ninguém mais terá o seu número.',
    `• Cada compra pode ter até ${cfg.maxCartelasCompra} cartelas.`,
    '',
    '2. COMPRA E PAGAMENTO',
    '• O pagamento é feito somente por Pix.',
    `• Ao escolher os números, eles ficam reservados por ${cfg.reservaMinutos} minutos. Se o Pix não for pago nesse prazo, a reserva é cancelada e os números voltam a ficar livres.`,
    `• ${pag}`,
    '• A cartela só participa do sorteio depois do pagamento confirmado. Confira as suas em "Meus Bilhetes".',
    '',
    '3. O SORTEIO',
    '• O sorteio acontece no dia e horário informados no sorteio, ao vivo.',
    '• Os números são sorteados um por vez. Quem tiver o número sorteado em uma de suas cartelas ganha o prêmio da vez, na ordem: 1º prêmio, 2º prêmio e assim por diante.',
    '• Se sair um número que não foi vendido, ele é anunciado como "não vendido" e é sorteado outro número.',
    cfg.permitirMultiplosPremios
      ? '• Uma mesma cartela pode ganhar mais de um prêmio no mesmo sorteio.'
      : '• Cada cartela ganha no máximo um prêmio por sorteio. Se sair o número de uma cartela que já ganhou, é sorteado outro número.',
    '• Os números sorteados e os ganhadores aparecem na hora em "Ao Vivo" e ficam registrados em "Resultados".',
    '',
    '4. PRÊMIO ACUMULADO',
    '• Se um prêmio não tiver ganhador, ele pode acumular para o próximo sorteio.',
    '• Prêmio em dinheiro acumulado é somado ao prêmio em dinheiro do próximo jogo, até alguém ganhar.',
    '',
    '5. ENTREGA DO PRÊMIO',
    '• O ganhador é avisado pelo telefone ou WhatsApp do cadastro.',
    '• O prêmio é entregue somente ao titular do cadastro, com conferência do CPF.',
    '• Prêmio em dinheiro é pago por Pix em chave no nome do ganhador.',
    '',
    '6. CADASTRO',
    '• Para participar é preciso ter 18 anos ou mais.',
    '• Nome, CPF, telefone, e-mail e cidade precisam ser verdadeiros. Cadastro com dados falsos perde o direito ao prêmio.',
    '• É permitido apenas um cadastro por CPF.',
    '',
    '7. CANCELAMENTO',
    '• Se um sorteio for cancelado, o valor das cartelas pagas é devolvido por Pix.',
    '',
    '8. DÚVIDAS',
    wppTxt ? `• Fale com a organização pelo WhatsApp ${wppTxt}.` : '• Fale com a organização pelo botão de contato da página.',
    '',
    'Ao comprar uma cartela, você declara que leu e concorda com este regulamento.',
  ].join('\n');
}
function configPublica(cfg) {
  return {
    nome: cfg.nome, subtitulo: cfg.subtitulo, cidade: cfg.cidade,
    logo: cfg.logoId ? `/midia/${cfg.logoId}` : null,
    banner: cfg.bannerId ? `/midia/${cfg.bannerId}` : null,
    corPrincipal: cfg.corPrincipal, whatsapp: cfg.whatsapp, regulamento: String(cfg.regulamento || '').trim() || regulamentoPadrao(cfg),
    reservaMinutos: cfg.reservaMinutos, maxCartelasCompra: cfg.maxCartelasCompra, pacotes: cfg.pacotes,
    pixModo: cfg.pixModo === 'auto' && gatewayConfigurado(cfg) ? 'auto' : 'manual',
    chavePix: cfg.chavePix, nomeRecebedor: cfg.nomeRecebedor,
  };
}
function nomePublico(nome, cfg) {
  if (cfg.mostrarNomeCompleto) return nome;
  const p = String(nome || '').trim().split(/\s+/);
  return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0];
}
async function contaPorId(id) { return (await q(`SELECT * FROM contas WHERE id=$1`, [id])).rows[0]; }

// ======================= LICENÇA =======================
function statusLicenca(conta) {
  const agora = Date.now();
  const trialFim = new Date(conta.criado_em).getTime() + DONO.trialDias * 86400000;
  const emTrial = agora < trialFim;
  const pagoAte = conta.pago_ate ? new Date(conta.pago_ate).getTime() : null;
  const assinaturaAtiva = !!(pagoAte && agora < pagoAte);
  return {
    liberado: !conta.bloqueado && (emTrial || assinaturaAtiva), bloqueadoPeloSuporte: !!conta.bloqueado,
    emTrial, minutosTrialRestantes: emTrial ? Math.ceil((trialFim - agora) / 60000) : 0,
    assinaturaAtiva, pagoAte, minutosAssinaturaRestantes: assinaturaAtiva ? Math.ceil((pagoAte - agora) / 60000) : 0,
    valorAssinatura: DONO.valorAssinatura, chavePixAssinatura: DONO.chavePix, whatsapp: DONO.whatsapp,
    pixAutomatico: !!DONO.mpToken,
  };
}
async function liberarConta(contaId, dias) {
  const c = await contaPorId(contaId);
  const base = c?.pago_ate && new Date(c.pago_ate) > new Date() ? new Date(c.pago_ate) : new Date();
  const ate = new Date(base.getTime() + dias * 86400000);
  await q(`UPDATE contas SET pago_ate=$1 WHERE id=$2`, [ate, contaId]);
  io.to('adm:' + contaId).emit('licenca_mudou');
  return ate;
}
async function conferirPagamentoLicenca(id) {
  if (!DONO.mpToken) return;
  const p = (await q(`SELECT * FROM pagamentos_licenca WHERE id=$1`, [String(id)])).rows[0];
  if (!p || p.status !== 'pendente') return;
  const r = await fetch(`https://api.mercadopago.com/v1/payments/${id}`, { headers: { Authorization: `Bearer ${DONO.mpToken}` } });
  const d = await r.json();
  if (d.status === 'approved') {
    const u = await q(`UPDATE pagamentos_licenca SET status='pago' WHERE id=$1 AND status='pendente' RETURNING conta_id`, [String(id)]);
    if (u.rows[0]) { const ate = await liberarConta(u.rows[0].conta_id, DONO.diasAssinatura); console.log('[LICENÇA] conta', u.rows[0].conta_id, 'paga até', ate.toISOString()); }
  } else if (['cancelled', 'rejected', 'expired'].includes(d.status)) {
    await q(`UPDATE pagamentos_licenca SET status=$2 WHERE id=$1`, [String(id), d.status]);
  }
}

// ======================= AUTENTICAÇÃO =======================
// ADM: token da conta. Bloqueia tudo se a licença venceu (menos licença e conta).
const LIVRES_SEM_LICENCA = ['/api/adm/licenca', '/api/adm/licenca/pagar', '/api/adm/conta', '/api/adm/senha'];
const adm = wrap(async (req, res, next) => {
  const t = req.headers['x-adm-token'];
  const conta = t ? (await q(`SELECT * FROM contas WHERE token=$1`, [String(t)])).rows[0] : null;
  if (!conta) return erro(res, 'Não autorizado', 401);
  req.conta = conta; req.cfg = cfgDe(conta);
  q(`UPDATE contas SET visto_em=now() WHERE id=$1 AND visto_em < now() - interval '5 minutes'`, [conta.id]).catch(() => {});
  if (!LIVRES_SEM_LICENCA.includes(req.path) && !statusLicenca(conta).liberado) return erro(res, 'Licença vencida', 402, { bloqueado: true });
  next();
});
// jogador: identifica o jogo pelo cabeçalho x-conta (o usuário do ADM, que está no link)
const contaPub = wrap(async (req, res, next) => {
  const u = String(req.headers['x-conta'] || req.query.conta || '').trim().toLowerCase();
  const conta = u ? (await q(`SELECT * FROM contas WHERE usuario=$1`, [u])).rows[0] : null;
  if (!conta) return erro(res, 'Jogo não encontrado. Confira o link.', 404);
  req.conta = conta; req.cfg = cfgDe(conta);
  next();
});
async function jogadorDe(req) {
  const t = req.headers['x-token'];
  if (!t) return null;
  return (await q(`SELECT * FROM jogadores WHERE token=$1 AND conta_id=$2`, [String(t), req.conta.id])).rows[0] || null;
}
const jogador = (fn) => [contaPub, wrap(async (req, res) => {
  const j = await jogadorDe(req);
  if (!j) return erro(res, 'Faça login para continuar', 401);
  req.jogador = j;
  return fn(req, res);
})];

// ======================= CONSULTAS COMUNS =======================
async function sorteioDaConta(id, contaId) {
  return (await q(`SELECT * FROM sorteios WHERE id=$1 AND conta_id=$2`, [parseInt(id) || 0, contaId])).rows[0];
}
async function sorteioCompleto(id, cfg, paraAdm = false) {
  const s = (await q(`SELECT * FROM sorteios WHERE id=$1`, [id])).rows[0];
  if (!s) return null;
  const premios = (await q(`
    SELECT p.*, c.numeros AS cartela_numeros, j.nome AS ganhador_nome, j.cidade AS ganhador_cidade,
           j.telefone AS ganhador_telefone, j.cpf AS ganhador_cpf, j.email AS ganhador_email, j.foto_id AS ganhador_foto
    FROM premios p
    LEFT JOIN cartelas c ON c.id = p.ganhador_cartela_id
    LEFT JOIN jogadores j ON j.id = c.jogador_id
    WHERE p.sorteio_id=$1 ORDER BY p.ordem, p.id`, [id])).rows;
  const sorteados = (await q(`SELECT numero, resultado, cartela_id, premio_id, criado_em FROM sorteados WHERE sorteio_id=$1 ORDER BY id`, [id])).rows;
  const vend = (await q(`SELECT COUNT(*)::int AS n FROM cartelas c JOIN compras co ON co.id=c.compra_id WHERE c.sorteio_id=$1 AND co.status='pago'`, [id])).rows[0].n;
  return {
    id: s.id, titulo: s.titulo, dataHora: s.data_hora, valorCartela: Number(s.valor_cartela),
    youtube: s.youtube_link, video: s.video_link || '', status: s.status, finalizadoEm: s.finalizado_em,
    cartelasVendidas: vend,
    premios: premios.map((p) => ({
      id: p.id, ordem: p.ordem, descricao: descPremio(p), tipo: p.tipo || 'objeto', descricaoOriginal: p.descricao, valor: p.valor != null ? Number(p.valor) : null,
      imagem: p.imagem_id ? `/midia/${p.imagem_id}` : null, imagemId: p.imagem_id,
      numeroSorteado: p.numero_sorteado, entregue: p.entregue, ganhoEm: p.ganho_em,
      acumulado: !!p.acumulado, valorAcumulado: Number(p.valor_acumulado || 0), veioAcumulado: !!p.veio_acumulado,
      ganhador: p.ganhador_cartela_id ? {
        nome: paraAdm ? p.ganhador_nome : nomePublico(p.ganhador_nome, cfg), cidade: p.ganhador_cidade,
        cartela: nCartela(p.ganhador_cartela_id), numeros: p.cartela_numeros, foto: fotoUrl(p.ganhador_foto),
        ...(paraAdm ? { telefone: p.ganhador_telefone, cpf: p.ganhador_cpf, email: p.ganhador_email } : {}),
      } : null,
    })),
    sorteados: sorteados.map((x) => ({ numero: x.numero, resultado: x.resultado, cartela: x.cartela_id ? nCartela(x.cartela_id) : null, premioId: x.premio_id, em: x.criado_em })),
  };
}
async function emitirSorteio(id) {
  const s0 = (await q(`SELECT conta_id FROM sorteios WHERE id=$1`, [id])).rows[0];
  if (!s0) return;
  const cfg = cfgDe(await contaPorId(s0.conta_id));
  const s = await sorteioCompleto(id, cfg);
  if (s) io.to('sorteio:' + id).emit('sorteio', s);
  io.to('publico:' + s0.conta_id).emit('sorteios_mudou');
  io.to('adm:' + s0.conta_id).emit('adm_atualizar', { sorteioId: id });
}
function compraFmt(c, cartelas) {
  return {
    id: c.id, sorteioId: c.sorteio_id, qtd: c.qtd, valor: Number(c.valor), status: c.status, modo: c.modo,
    copiaCola: c.pix_copia_cola, qr: c.pix_qr, avisouPago: c.avisou_pago, expiraEm: c.expira_em,
    criadoEm: c.criado_em, pagoEm: c.pago_em,
    cartelas: (cartelas || []).map((x) => ({ id: x.id, numero: nCartela(x.id), numeros: x.numeros })),
  };
}

// ======================= ACUMULADOS =======================
async function totalAcumuladoPendente(contaId) {
  const r = (await q(`SELECT descricao, valor, tipo FROM acumulados WHERE conta_id=$1 AND usado_em IS NULL ORDER BY id`, [contaId])).rows;
  return { itens: r.map((x) => ({ descricao: descPremio(x), tipo: x.tipo, valor: x.valor != null ? Number(x.valor) : null })), dinheiro: r.filter((x) => x.tipo === 'dinheiro').reduce((a, x) => a + Number(x.valor || 0), 0) };
}
// coloca os acumulados pendentes no sorteio que está abrindo as vendas
async function aplicarAcumulados(sorteioId, contaId) {
  const pend = (await q(`SELECT * FROM acumulados WHERE conta_id=$1 AND usado_em IS NULL ORDER BY id`, [contaId])).rows;
  if (!pend.length) return;
  for (const a of pend) {
    // dinheiro: soma no 1º prêmio em dinheiro do novo jogo; objeto (ou sem prêmio em dinheiro): vira prêmio extra
    const pd = a.tipo === 'dinheiro' ? (await q(`SELECT * FROM premios WHERE sorteio_id=$1 AND tipo='dinheiro' ORDER BY ordem, id LIMIT 1`, [sorteioId])).rows[0] : null;
    if (pd) {
      await q(`UPDATE premios SET valor=valor+$1, valor_acumulado=COALESCE(valor_acumulado,0)+$1 WHERE id=$2`, [a.valor, pd.id]);
    } else {
      const o = (await q(`SELECT COALESCE(MAX(ordem),0)+1 AS o FROM premios WHERE sorteio_id=$1`, [sorteioId])).rows[0].o;
      await q(`INSERT INTO premios(sorteio_id, ordem, descricao, valor, tipo, veio_acumulado) VALUES($1,$2,$3,$4,$5,true)`, [sorteioId, o, a.descricao, a.valor, a.tipo || 'objeto']);
    }
    await q(`UPDATE acumulados SET usado_em=$1 WHERE id=$2`, [sorteioId, a.id]);
  }
  console.log('[ACUMULADO] aplicado no sorteio', sorteioId, pend.length, 'item(s)');
}
// sorteio cancelado/apagado: o acumulado volta a ficar pendente
async function devolverAcumulados(sorteioId) {
  const us = (await q(`SELECT * FROM acumulados WHERE usado_em=$1`, [sorteioId])).rows;
  if (!us.length) return;
  await q(`UPDATE premios SET valor=valor-COALESCE(valor_acumulado,0), valor_acumulado=0 WHERE sorteio_id=$1 AND valor_acumulado>0`, [sorteioId]);
  await q(`DELETE FROM premios WHERE sorteio_id=$1 AND veio_acumulado AND ganhador_cartela_id IS NULL`, [sorteioId]);
  await q(`UPDATE acumulados SET usado_em=NULL WHERE usado_em=$1`, [sorteioId]);
}
async function acumularPremio(client, premio, sorteio) {
  await client.query(`UPDATE premios SET acumulado=true WHERE id=$1`, [premio.id]);
  await client.query(`INSERT INTO acumulados(conta_id, premio_id, sorteio_origem, descricao, valor, tipo) VALUES($1,$2,$3,$4,$5,$6)`,
    [sorteio.conta_id, premio.id, sorteio.id, premio.descricao, premio.valor, premio.tipo || 'objeto']);
  await client.query(`INSERT INTO sorteados(sorteio_id, numero, resultado, premio_id) VALUES($1,'----','acumulado',$2)`, [sorteio.id, premio.id]);
}

// ======================= PAGAMENTO DAS CARTELAS =======================
async function confirmarPagamento(compraId, via) {
  const r = await q(`UPDATE compras SET status='pago', pago_em=now(), obs=COALESCE(obs,'')||$2 WHERE id=$1 AND status='pendente' RETURNING *`, [compraId, `[pago via ${via}]`]);
  const c = r.rows[0];
  if (!c) {
    const r2 = await q(`UPDATE compras SET status='pago_atrasado', pago_em=now() WHERE id=$1 AND status IN ('expirado','cancelado') RETURNING *`, [compraId]);
    if (r2.rows[0]) {
      io.to('adm:' + r2.rows[0].conta_id).emit('adm_alerta', { tipo: 'pago_atrasado', compraId, msg: `Compra #${compraId} foi paga depois de expirar. Devolva o valor.` });
      io.to('adm:' + r2.rows[0].conta_id).emit('adm_atualizar', {});
    }
    return false;
  }
  const cartelas = (await q(`SELECT * FROM cartelas WHERE compra_id=$1 ORDER BY id`, [compraId])).rows;
  io.to('jogador:' + c.jogador_id).emit('compra_paga', compraFmt(c, cartelas));
  const j = (await q(`SELECT nome FROM jogadores WHERE id=$1`, [c.jogador_id])).rows[0];
  io.to('adm:' + c.conta_id).emit('adm_alerta', { tipo: 'pago', compraId, msg: `✅ ${j?.nome || 'Jogador'} pagou ${c.qtd} cartela(s) - R$ ${Number(c.valor).toFixed(2)}` });
  emitirSorteio(c.sorteio_id);
  return true;
}
async function liberarNumeros(compraIds) {
  if (!compraIds.length) return;
  await q(`DELETE FROM cartela_numeros WHERE cartela_id IN (SELECT id FROM cartelas WHERE compra_id = ANY($1))`, [compraIds]);
}
async function verificarCompraAuto(c, cfg) {
  const g = gateways[c.gateway];
  if (!g || !c.pagamento_id) return;
  try {
    if (!cfg) cfg = cfgDe(await contaPorId(c.conta_id));
    const st = await g.consultar(cfg, c.pagamento_id);
    if (st === 'pago') await confirmarPagamento(c.id, c.gateway);
  } catch (e) { console.log('[CONSULTA PIX]', c.id, e.message); }
}

let rodandoCiclo = false;
async function ciclo() {
  if (rodandoCiclo) return;
  rodandoCiclo = true;
  try {
    const pend = (await q(`SELECT co.*, ct.config AS conta_config FROM compras co JOIN contas ct ON ct.id=co.conta_id
      WHERE co.modo='auto' AND co.pagamento_id IS NOT NULL AND
      (co.status='pendente' OR (co.status IN ('expirado','cancelado') AND co.expira_em > now() - interval '2 hours'))`)).rows;
    for (const c of pend) await verificarCompraAuto(c, { ...CONFIG_PADRAO, ...(c.conta_config || {}) });
    const exp = (await q(`UPDATE compras SET status='expirado' WHERE status='pendente' AND expira_em < now() AND avisou_pago=false RETURNING id, jogador_id, conta_id`)).rows;
    if (exp.length) {
      await liberarNumeros(exp.map((x) => x.id));
      exp.forEach((x) => { io.to('jogador:' + x.jogador_id).emit('compra_expirada', { id: x.id }); io.to('adm:' + x.conta_id).emit('adm_atualizar', {}); });
    }
    const lic = (await q(`SELECT id FROM pagamentos_licenca WHERE status='pendente' AND criado_em > now() - interval '1 day'`)).rows;
    for (const p of lic) await conferirPagamentoLicenca(p.id);
  } catch (e) { console.log('[CICLO]', e.message); }
  rodandoCiclo = false;
}

// ======================= ROTAS GERAIS =======================
app.get('/health', (_, res) => res.json({ status: 'ok' }));
app.get('/robots.txt', (_, res) => res.type('text/plain').send('User-agent: *\nAllow: /\n'));
app.get('/midia/:id', wrap(async (req, res) => {
  const r = await q(`SELECT mime, dados FROM midias WHERE id=$1`, [parseInt(req.params.id) || 0]);
  if (!r.rows[0]) return res.sendStatus(404);
  res.set('Content-Type', r.rows[0].mime).set('Cache-Control', 'public, max-age=86400').send(r.rows[0].dados);
}));

// ======================= ROTAS DO JOGADOR (precisam de x-conta) =======================
app.get('/api/config', contaPub, (req, res) => ok(res, { config: configPublica(req.cfg), vendasLiberadas: statusLicenca(req.conta).liberado }));

app.get('/api/sorteios', contaPub, wrap(async (req, res) => {
  const ativos = (await q(`SELECT id FROM sorteios WHERE conta_id=$1 AND status IN ('aberto','encerrado','ao_vivo') ORDER BY data_hora`, [req.conta.id])).rows;
  const lista = [];
  for (const s of ativos) lista.push(await sorteioCompleto(s.id, req.cfg));
  ok(res, { sorteios: lista });
}));

app.get('/api/sorteios/:id', contaPub, wrap(async (req, res) => {
  const s0 = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s0 || s0.status === 'rascunho') return erro(res, 'Sorteio não encontrado', 404);
  ok(res, { sorteio: await sorteioCompleto(s0.id, req.cfg) });
}));

app.get('/api/sorteios/:id/disponivel', contaPub, wrap(async (req, res) => {
  const s0 = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s0) return erro(res, 'Sorteio não encontrado', 404);
  const nums = String(req.query.n || '').split(',').map(num4).filter(Boolean);
  const r = await q(`SELECT numero FROM cartela_numeros WHERE sorteio_id=$1 AND numero = ANY($2)`, [s0.id, nums]);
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

app.get('/api/sorteios/:id/surpresinha', contaPub, wrap(async (req, res) => {
  const s0 = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s0) return erro(res, 'Sorteio não encontrado', 404);
  const qtd = Math.min(parseInt(req.query.qtd) || 1, 50);
  const evitar = String(req.query.evitar || '').split(',').map(num4).filter(Boolean);
  const nums = await numerosLivresAleatorios(s0.id, qtd * 4, evitar);
  const cartelas = [];
  for (let i = 0; i < qtd; i++) cartelas.push(nums.slice(i * 4, i * 4 + 4));
  ok(res, { cartelas, numeros: nums });
}));

const jogadorFmt = (j) => ({ nome: j.nome, cidade: j.cidade, email: j.email, telefone: j.telefone, cpf: j.cpf, foto: fotoUrl(j.foto_id) });
app.post('/api/cadastro', contaPub, wrap(async (req, res) => {
  let { nome, cpf, telefone, email, cidade } = req.body || {};
  nome = String(nome || '').trim(); cpf = so(cpf); telefone = so(telefone); email = String(email || '').trim().toLowerCase(); cidade = String(cidade || '').trim();
  if (nome.split(/\s+/).length < 2) return erro(res, 'Digite seu nome completo');
  if (!cpfValido(cpf)) return erro(res, 'CPF inválido');
  if (telefone.length < 10 || telefone.length > 11) return erro(res, 'Telefone inválido (DDD + número)');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return erro(res, 'E-mail inválido');
  if (!cidade) return erro(res, 'Digite sua cidade');
  const ex = (await q(`SELECT 1 FROM jogadores WHERE cpf=$1 AND conta_id=$2`, [cpf, req.conta.id])).rows[0];
  if (ex) return erro(res, 'Este CPF já tem cadastro. Use "Entrar" com CPF e telefone.');
  const token = crypto.randomBytes(24).toString('hex');
  const j = (await q(`INSERT INTO jogadores(conta_id,nome,cpf,telefone,email,cidade,token) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [req.conta.id, nome, cpf, telefone, email, cidade, token])).rows[0];
  ok(res, { token, jogador: jogadorFmt(j) });
}));

app.post('/api/login', contaPub, wrap(async (req, res) => {
  const j = (await q(`SELECT * FROM jogadores WHERE cpf=$1 AND conta_id=$2`, [so(req.body?.cpf), req.conta.id])).rows[0];
  if (!j || j.telefone !== so(req.body?.telefone)) return erro(res, 'CPF ou telefone não conferem');
  let token = j.token;
  if (!token) { token = crypto.randomBytes(24).toString('hex'); await q(`UPDATE jogadores SET token=$1 WHERE id=$2`, [token, j.id]); }
  ok(res, { token, jogador: jogadorFmt(j) });
}));

app.get('/api/eu', ...jogador(async (req, res) => ok(res, { jogador: jogadorFmt(req.jogador) })));

app.put('/api/eu', ...jogador(async (req, res) => {
  const { email, cidade, telefone } = req.body || {};
  const tel = so(telefone);
  if (tel && (tel.length < 10 || tel.length > 11)) return erro(res, 'Telefone inválido');
  await q(`UPDATE jogadores SET email=COALESCE(NULLIF($1,''),email), cidade=COALESCE(NULLIF($2,''),cidade), telefone=COALESCE(NULLIF($3,''),telefone) WHERE id=$4`,
    [String(email || '').trim().toLowerCase(), String(cidade || '').trim(), tel, req.jogador.id]);
  ok(res);
}));

// foto do perfil do jogador
app.post('/api/eu/foto', ...jogador(async (req, res) => {
  const m = String(req.body?.dataUrl || '').match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
  if (!m) return erro(res, 'Imagem inválida');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 1024 * 1024) return erro(res, 'Foto muito grande');
  const r = await q(`INSERT INTO midias(conta_id, mime, dados) VALUES($1,$2,$3) RETURNING id`, [req.conta.id, m[1], buf]);
  const antiga = req.jogador.foto_id;
  await q(`UPDATE jogadores SET foto_id=$1 WHERE id=$2`, [r.rows[0].id, req.jogador.id]);
  if (antiga) q(`DELETE FROM midias WHERE id=$1`, [antiga]).catch(() => {});
  ok(res, { foto: fotoUrl(r.rows[0].id) });
}));
app.delete('/api/eu/foto', ...jogador(async (req, res) => {
  if (req.jogador.foto_id) { await q(`UPDATE jogadores SET foto_id=NULL WHERE id=$1`, [req.jogador.id]); q(`DELETE FROM midias WHERE id=$1`, [req.jogador.foto_id]).catch(() => {}); }
  ok(res);
}));

app.post('/api/compras', ...jogador(async (req, res) => {
  const j = req.jogador, cfg = req.cfg, contaId = req.conta.id;
  if (!statusLicenca(req.conta).liberado) return erro(res, 'As vendas estão temporariamente indisponíveis.');
  const s = await sorteioDaConta(req.body?.sorteioId, contaId);
  if (!s || s.status !== 'aberto') return erro(res, 'As vendas deste sorteio não estão abertas');
  let cartelas = Array.isArray(req.body?.cartelas) ? req.body.cartelas : null;
  const qtdAuto = parseInt(req.body?.qtd) || 0;

  const pend = (await q(`SELECT COUNT(*)::int n FROM compras WHERE jogador_id=$1 AND status='pendente'`, [j.id])).rows[0].n;
  if (pend >= cfg.maxComprasPendentes) return erro(res, 'Você tem compras aguardando pagamento. Pague ou espere expirar antes de fazer outra.');

  if (!cartelas) {
    if (qtdAuto < 1) return erro(res, 'Escolha a quantidade de cartelas');
    if (qtdAuto > cfg.maxCartelasCompra) return erro(res, `Máximo de ${cfg.maxCartelasCompra} cartelas por compra`);
    const nums = await numerosLivresAleatorios(s.id, qtdAuto * 4);
    cartelas = [];
    for (let i = 0; i < qtdAuto; i++) cartelas.push(nums.slice(i * 4, i * 4 + 4));
  }
  if (!cartelas.length) return erro(res, 'Nenhuma cartela');
  if (cartelas.length > cfg.maxCartelasCompra) return erro(res, `Máximo de ${cfg.maxCartelasCompra} cartelas por compra`);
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
  const modoAuto = cfg.pixModo === 'auto' && gatewayConfigurado(cfg);
  const expiraSeg = Math.max(2, parseInt(cfg.reservaMinutos) || 15) * 60;

  const client = await pool.connect();
  let compra; const cartelasCriadas = [];
  try {
    await client.query('BEGIN');
    compra = (await client.query(
      `INSERT INTO compras(conta_id, sorteio_id, jogador_id, qtd, valor, modo, gateway, expira_em) VALUES($1,$2,$3,$4,$5,$6,$7, now() + ($8 || ' seconds')::interval) RETURNING *`,
      [contaId, s.id, j.id, qtd, valor, modoAuto ? 'auto' : 'manual', modoAuto ? cfg.gateway : null, String(expiraSeg)])).rows[0];
    for (const nums of norm) {
      const c = (await client.query(`INSERT INTO cartelas(compra_id, sorteio_id, jogador_id, numeros) VALUES($1,$2,$3,$4) RETURNING *`, [compra.id, s.id, j.id, nums])).rows[0];
      for (const n of nums) {
        const r = await client.query(`INSERT INTO cartela_numeros(sorteio_id, numero, cartela_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING numero`, [s.id, n, c.id]);
        if (!r.rows[0]) { const e = new Error(`O número ${n} acabou de ser escolhido por outra pessoa. Escolha outro.`); e.ocupado = n; throw e; }
      }
      cartelasCriadas.push(c);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    if (e.ocupado) return erro(res, e.message, 409, { ocupado: e.ocupado });
    throw e;
  }
  client.release();

  if (modoAuto) {
    try {
      const p = await gateways[cfg.gateway].criar(cfg, {
        valor, descricao: `${cfg.nome} - ${qtd} cartela(s)`, jogador: j, referencia: `C${compra.id}`, expiraSeg,
        notificacao: DOMINIO ? `https://${DOMINIO}/webhook/${cfg.gateway}` : undefined,
      });
      compra = (await q(`UPDATE compras SET pagamento_id=$1, pix_copia_cola=$2, pix_qr=$3 WHERE id=$4 RETURNING *`, [p.pagamentoId, p.copiaCola, p.qr, compra.id])).rows[0];
    } catch (e) {
      console.log('[PIX AUTO ERRO]', e.message);
      await q(`UPDATE compras SET status='cancelado', obs=$2 WHERE id=$1`, [compra.id, 'Erro Pix: ' + e.message]);
      await liberarNumeros([compra.id]);
      return erro(res, 'Não foi possível gerar o Pix agora. Tente de novo em instantes.');
    }
  }
  io.to('adm:' + contaId).emit('adm_alerta', { tipo: 'nova_compra', compraId: compra.id, msg: `🛒 ${j.nome} reservou ${qtd} cartela(s)` });
  io.to('adm:' + contaId).emit('adm_atualizar', {});
  ok(res, { compra: compraFmt(compra, cartelasCriadas) });
}));

app.get('/api/compras/:id', ...jogador(async (req, res) => {
  const c = (await q(`SELECT * FROM compras WHERE id=$1 AND jogador_id=$2`, [parseInt(req.params.id) || 0, req.jogador.id])).rows[0];
  if (!c) return erro(res, 'Compra não encontrada', 404);
  if (c.status === 'pendente' && c.modo === 'auto') await verificarCompraAuto(c, req.cfg);
  const c2 = (await q(`SELECT * FROM compras WHERE id=$1`, [c.id])).rows[0];
  const cartelas = (await q(`SELECT * FROM cartelas WHERE compra_id=$1 ORDER BY id`, [c.id])).rows;
  ok(res, { compra: compraFmt(c2, cartelas) });
}));

app.post('/api/compras/:id/avisei', ...jogador(async (req, res) => {
  const c = (await q(`UPDATE compras SET avisou_pago=true WHERE id=$1 AND jogador_id=$2 AND status='pendente' AND modo='manual' RETURNING *`, [parseInt(req.params.id) || 0, req.jogador.id])).rows[0];
  if (!c) return erro(res, 'Compra não está aguardando pagamento');
  io.to('adm:' + c.conta_id).emit('adm_alerta', { tipo: 'avisou_pago', compraId: c.id, msg: `💰 ${req.jogador.nome} avisou que pagou R$ ${Number(c.valor).toFixed(2)}. Confira e libere.` });
  io.to('adm:' + c.conta_id).emit('adm_atualizar', {});
  ok(res);
}));

app.post('/api/compras/:id/cancelar', ...jogador(async (req, res) => {
  const c = (await q(`UPDATE compras SET status='cancelado' WHERE id=$1 AND jogador_id=$2 AND status='pendente' RETURNING id, conta_id`, [parseInt(req.params.id) || 0, req.jogador.id])).rows[0];
  if (!c) return erro(res, 'Não é possível cancelar');
  await liberarNumeros([c.id]);
  io.to('adm:' + c.conta_id).emit('adm_atualizar', {});
  ok(res);
}));

app.get('/api/meus-bilhetes', ...jogador(async (req, res) => {
  const r = await q(`
    SELECT c.id, c.numeros, co.id AS compra_id, co.status, co.modo, co.expira_em, co.avisou_pago,
           s.id AS sorteio_id, s.titulo, s.data_hora, s.status AS sorteio_status,
           (SELECT json_agg(json_build_object('ordem', p.ordem, 'descricao', CASE WHEN p.tipo='dinheiro' THEN 'R$ ' || replace(to_char(p.valor,'FM999G999G990D00'),'.',',') || ' em dinheiro' ELSE p.descricao END, 'valor', p.valor, 'numero', p.numero_sorteado))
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

app.get('/api/resultados', contaPub, wrap(async (req, res) => {
  const lim = Math.min(parseInt(req.query.limite) || 20, 100);
  const ids = (await q(`SELECT id FROM sorteios WHERE conta_id=$1 AND status IN ('finalizado','ao_vivo') ORDER BY data_hora DESC LIMIT $2`, [req.conta.id, lim])).rows;
  const lista = [];
  for (const s of ids) lista.push(await sorteioCompleto(s.id, req.cfg));
  ok(res, { sorteios: lista });
}));

app.get('/api/ganhadores', contaPub, wrap(async (req, res) => {
  const lim = Math.min(parseInt(req.query.limite) || 30, 200);
  const r = await q(`
    SELECT p.*, s.titulo, s.data_hora, j.nome, j.cidade, j.foto_id, c.numeros
    FROM premios p JOIN sorteios s ON s.id=p.sorteio_id
    JOIN cartelas c ON c.id=p.ganhador_cartela_id JOIN jogadores j ON j.id=c.jogador_id
    WHERE s.conta_id=$1 ORDER BY p.ganho_em DESC NULLS LAST LIMIT $2`, [req.conta.id, lim]);
  ok(res, {
    ganhadores: r.rows.map((p) => ({
      nome: nomePublico(p.nome, req.cfg), cidade: p.cidade, foto: fotoUrl(p.foto_id), ordem: p.ordem, descricao: descPremio(p), tipo: p.tipo, valor: p.valor != null ? Number(p.valor) : null,
      imagem: p.imagem_id ? `/midia/${p.imagem_id}` : null, entregue: p.entregue, numero: p.numero_sorteado,
      cartela: nCartela(p.ganhador_cartela_id), numeros: p.numeros, sorteio: { id: p.sorteio_id, titulo: p.titulo, dataHora: p.data_hora },
    })),
  });
}));

app.get('/api/cartela/:numero', contaPub, wrap(async (req, res) => {
  const id = parseInt(so(req.params.numero)) || 0;
  const r = (await q(`SELECT c.*, co.status, s.titulo, s.data_hora, s.status AS sorteio_status, j.nome, j.cidade
    FROM cartelas c JOIN compras co ON co.id=c.compra_id JOIN sorteios s ON s.id=c.sorteio_id JOIN jogadores j ON j.id=c.jogador_id
    WHERE c.id=$1 AND s.conta_id=$2`, [id, req.conta.id])).rows[0];
  if (!r || r.status !== 'pago') return erro(res, 'Cartela não encontrada', 404);
  const premios = (await q(`SELECT ordem, descricao, valor, tipo, numero_sorteado FROM premios WHERE ganhador_cartela_id=$1`, [id])).rows.map((p) => ({ ...p, descricao: descPremio(p) }));
  ok(res, { cartela: { numero: nCartela(r.id), numeros: r.numeros, dono: nomePublico(r.nome, req.cfg), cidade: r.cidade, sorteio: { id: r.sorteio_id, titulo: r.titulo, dataHora: r.data_hora, status: r.sorteio_status }, premios } });
}));

// webhooks dos bancos: só usam o ID e confirmam consultando o próprio banco
function webhook(req, res) {
  res.sendStatus(200);
  const b = req.body || {};
  const ids = [b?.data?.id, b?.resource, b?.payment?.id, b?.id, ...(Array.isArray(b?.pix) ? b.pix.map((p) => p.txid) : [])].filter(Boolean).map(String);
  if (!ids.length) return;
  q(`SELECT * FROM compras WHERE pagamento_id = ANY($1)`, [ids])
    .then((r) => Promise.all(r.rows.map((c) => verificarCompraAuto(c))))
    .catch((e) => console.log('[WEBHOOK]', e.message));
}
app.post('/webhook/:gateway', webhook);
app.post('/webhook/:gateway/pix', webhook);
app.post('/webhook-assinatura', (req, res) => {
  res.sendStatus(200);
  const id = req.body?.data?.id || req.body?.resource;
  if (id) conferirPagamentoLicenca(id).catch((e) => console.log('[WEBHOOK LICENÇA]', e.message));
});

// ======================= CONTA DO ADM (cadastro / login) =======================
app.post('/api/adm/cadastro', wrap(async (req, res) => {
  const usuario = String(req.body?.usuario || '').trim().toLowerCase();
  const senha = String(req.body?.senha || '');
  const nome = String(req.body?.nome || '').trim();
  if (!/^[a-z0-9][a-z0-9._-]{2,29}$/.test(usuario)) return erro(res, 'Usuário: de 3 a 30 letras ou números, sem espaço e sem acento');
  if (RESERVADOS.includes(usuario)) return erro(res, 'Esse usuário não pode ser usado. Escolha outro.');
  if (senha.length < 6) return erro(res, 'A senha precisa ter pelo menos 6 caracteres');
  if (!nome) return erro(res, 'Digite o nome do seu jogo');
  const ex = (await q(`SELECT 1 FROM contas WHERE usuario=$1`, [usuario])).rows[0];
  if (ex) return erro(res, 'Esse usuário já existe. Escolha outro.');
  const token = crypto.randomBytes(32).toString('hex');
  const c = (await q(`INSERT INTO contas(usuario, senha_hash, token, config) VALUES($1,$2,$3,$4) RETURNING *`, [usuario, hashSenha(senha), token, { nome }])).rows[0];
  console.log('[NOVA CONTA]', usuario);
  ok(res, { token, usuario: c.usuario, link: linkDe(c.usuario) });
}));

app.post('/api/adm/login', wrap(async (req, res) => {
  const usuario = String(req.body?.usuario || '').trim().toLowerCase();
  const c = (await q(`SELECT * FROM contas WHERE usuario=$1`, [usuario])).rows[0];
  if (!c || !senhaConfere(req.body?.senha || '', c.senha_hash)) return erro(res, 'Usuário ou senha incorretos', 401);
  let token = c.token;
  if (!token) { token = crypto.randomBytes(32).toString('hex'); await q(`UPDATE contas SET token=$1 WHERE id=$2`, [token, c.id]); }
  ok(res, { token, usuario: c.usuario, link: linkDe(c.usuario) });
}));

app.get('/api/adm/conta', adm, (req, res) => ok(res, { usuario: req.conta.usuario, link: linkDe(req.conta.usuario), nome: req.cfg.nome }));

app.post('/api/adm/senha', adm, wrap(async (req, res) => {
  if (!senhaConfere(req.body?.atual || '', req.conta.senha_hash)) return erro(res, 'Senha atual incorreta');
  const nova = String(req.body?.nova || '');
  if (nova.length < 6) return erro(res, 'A nova senha precisa ter pelo menos 6 caracteres');
  const token = crypto.randomBytes(32).toString('hex'); // desconecta outros aparelhos
  await q(`UPDATE contas SET senha_hash=$1, token=$2 WHERE id=$3`, [hashSenha(nova), token, req.conta.id]);
  ok(res, { token });
}));

app.get('/api/adm/licenca', adm, (req, res) => ok(res, statusLicenca(req.conta)));

app.post('/api/adm/licenca/pagar', adm, wrap(async (req, res) => {
  if (!DONO.mpToken) return erro(res, 'Pix automático não configurado. Pague na chave Pix e mande o comprovante.');
  const cpf = so(req.body?.cpf);
  if (cpf.length !== 11) return erro(res, 'CPF inválido. Digite os 11 dígitos.');
  const r = await fetch('https://api.mercadopago.com/v1/payments', {
    method: 'POST',
    headers: { Authorization: `Bearer ${DONO.mpToken}`, 'Content-Type': 'application/json', 'X-Idempotency-Key': `lic-${req.conta.id}-${Date.now()}` },
    body: JSON.stringify({
      transaction_amount: DONO.valorAssinatura, description: 'Cartela da Sorte - Mensalidade', payment_method_id: 'pix',
      payer: { email: 'adm-' + req.conta.usuario + '@cartelasorte.app', first_name: req.conta.usuario, last_name: 'ADM', identification: { type: 'CPF', number: cpf } },
      notification_url: DOMINIO ? `https://${DOMINIO}/webhook-assinatura` : undefined,
      metadata: { conta_id: req.conta.id },
    }),
  });
  const d = await r.json();
  if (!d.id) return erro(res, d.message || 'Erro ao gerar Pix');
  await q(`INSERT INTO pagamentos_licenca(id, conta_id, valor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [String(d.id), req.conta.id, DONO.valorAssinatura]);
  const t = d.point_of_interaction?.transaction_data || {};
  ok(res, { qrCode: t.qr_code, qrCodeBase64: t.qr_code_base64, valor: DONO.valorAssinatura });
}));

// ======================= ROTAS DO ADM (dados do jogo) =======================
app.get('/api/adm/regulamento-padrao', adm, (req, res) => ok(res, { texto: regulamentoPadrao(req.cfg) }));
app.get('/api/adm/painel', adm, wrap(async (req, res) => {
  const ativos = (await q(`SELECT id FROM sorteios WHERE conta_id=$1 AND status IN ('rascunho','aberto','encerrado','ao_vivo') ORDER BY data_hora`, [req.conta.id])).rows;
  const lista = [];
  for (const s of ativos) {
    const sc = await sorteioCompleto(s.id, req.cfg, true);
    const t = (await q(`SELECT
      COALESCE(SUM(valor) FILTER (WHERE status='pago'),0) AS arrecadado,
      COUNT(*) FILTER (WHERE status='pendente')::int AS pendentes,
      COUNT(*) FILTER (WHERE status='pendente' AND avisou_pago)::int AS avisaram,
      COUNT(*) FILTER (WHERE status='pago_atrasado')::int AS atrasados
      FROM compras WHERE sorteio_id=$1`, [s.id])).rows[0];
    lista.push({ ...sc, arrecadado: Number(t.arrecadado), pendentes: t.pendentes, avisaram: t.avisaram, atrasados: t.atrasados });
  }
  const jog = (await q(`SELECT COUNT(*)::int n FROM jogadores WHERE conta_id=$1`, [req.conta.id])).rows[0].n;
  ok(res, { sorteios: lista, jogadores: jog, pixAutoOk: gatewayConfigurado(req.cfg), pixModo: req.cfg.pixModo, link: linkDe(req.conta.usuario), acumulado: await totalAcumuladoPendente(req.conta.id) });
}));

app.get('/api/adm/config', adm, (req, res) => {
  const c = { ...req.cfg };
  c.efiCertBase64 = req.cfg.efiCertBase64 ? '(certificado enviado)' : '';
  ok(res, { config: c, gatewayOk: gatewayConfigurado(req.cfg), link: linkDe(req.conta.usuario) });
});

app.post('/api/adm/config', adm, wrap(async (req, res) => {
  const b = req.body || {}, cfg = req.cfg;
  for (const k of Object.keys(CONFIG_PADRAO)) {
    if (!(k in b)) continue;
    let v = b[k];
    if (k === 'efiCertBase64' && (v === '(certificado enviado)' || v === undefined)) continue;
    if (typeof CONFIG_PADRAO[k] === 'number') v = Number(v) || 0;
    if (typeof CONFIG_PADRAO[k] === 'boolean') v = v === true || v === 'true';
    if (k === 'pacotes') v = (Array.isArray(v) ? v : String(v).split(',')).map((x) => parseInt(x)).filter((x) => x > 0).slice(0, 8);
    if (typeof CONFIG_PADRAO[k] === 'string' && typeof v === 'string') v = v.trim();
    cfg[k] = v;
  }
  if (cfg.reservaMinutos < 2) cfg.reservaMinutos = 2;
  if (cfg.maxCartelasCompra < 1) cfg.maxCartelasCompra = 1;
  if (cfg.maxComprasPendentes < 1) cfg.maxComprasPendentes = 1;
  await q(`UPDATE contas SET config=$1 WHERE id=$2`, [cfg, req.conta.id]);
  io.to('publico:' + req.conta.id).emit('config_mudou');
  ok(res, { gatewayOk: gatewayConfigurado(cfg) });
}));

app.post('/api/adm/testar-pix', adm, wrap(async (req, res) => {
  if (!gatewayConfigurado(req.cfg)) return erro(res, 'Preencha as credenciais do banco escolhido');
  const p = await gateways[req.cfg.gateway].criar(req.cfg, {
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
  const r = await q(`INSERT INTO midias(conta_id, mime, dados) VALUES($1,$2,$3) RETURNING id`, [req.conta.id, m[1], buf]);
  ok(res, { id: r.rows[0].id, url: `/midia/${r.rows[0].id}` });
}));

// sorteios
app.get('/api/adm/sorteios', adm, wrap(async (req, res) => {
  const r = await q(`SELECT s.*, (SELECT COUNT(*)::int FROM cartelas c JOIN compras co ON co.id=c.compra_id WHERE c.sorteio_id=s.id AND co.status='pago') AS vendidas,
    (SELECT COALESCE(SUM(valor),0) FROM compras WHERE sorteio_id=s.id AND status='pago') AS arrecadado,
    (SELECT COUNT(*)::int FROM premios WHERE sorteio_id=s.id) AS n_premios
    FROM sorteios s WHERE s.conta_id=$1 ORDER BY s.data_hora DESC LIMIT 200`, [req.conta.id]);
  ok(res, { sorteios: r.rows.map((s) => ({ id: s.id, titulo: s.titulo, dataHora: s.data_hora, valorCartela: Number(s.valor_cartela), youtube: s.youtube_link, status: s.status, vendidas: s.vendidas, arrecadado: Number(s.arrecadado), nPremios: s.n_premios })) });
}));

app.get('/api/adm/sorteios/:id', adm, wrap(async (req, res) => {
  const s0 = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s0) return erro(res, 'Sorteio não encontrado', 404);
  ok(res, { sorteio: await sorteioCompleto(s0.id, req.cfg, true) });
}));

app.post('/api/adm/sorteios', adm, wrap(async (req, res) => {
  const { titulo, dataHora, valorCartela, youtube, premios } = req.body || {};
  if (!titulo || !dataHora || !(Number(valorCartela) > 0)) return erro(res, 'Preencha título, data/hora e valor da cartela');
  const s = (await q(`INSERT INTO sorteios(conta_id, titulo, data_hora, valor_cartela, youtube_link) VALUES($1,$2,$3,$4,$5) RETURNING *`, [req.conta.id, titulo, dataHora, Number(valorCartela), youtube || ''])).rows[0];
  if (Array.isArray(premios)) {
    let o = 1;
    for (const p of premios) {
      const pr = normPremio(p);
      if (!pr.erro) await q(`INSERT INTO premios(sorteio_id, ordem, descricao, valor, tipo) VALUES($1,$2,$3,$4,$5)`, [s.id, o++, pr.descricao, pr.valor, pr.tipo]);
    }
  }
  ok(res, { id: s.id });
}));

app.put('/api/adm/sorteios/:id', adm, wrap(async (req, res) => {
  const s = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s) return erro(res, 'Sorteio não encontrado', 404);
  const { titulo, dataHora, valorCartela, youtube, video } = req.body || {};
  const vendas = (await q(`SELECT COUNT(*)::int n FROM compras WHERE sorteio_id=$1 AND status IN ('pago','pendente')`, [s.id])).rows[0].n;
  if (valorCartela !== undefined && Number(valorCartela) !== Number(s.valor_cartela) && vendas > 0) return erro(res, 'Não dá pra mudar o valor depois que começou a vender');
  await q(`UPDATE sorteios SET titulo=COALESCE($1,titulo), data_hora=COALESCE($2,data_hora), valor_cartela=COALESCE($3,valor_cartela), youtube_link=COALESCE($4,youtube_link), video_link=COALESCE($6,video_link) WHERE id=$5`,
    [titulo || null, dataHora || null, valorCartela !== undefined ? Number(valorCartela) : null, youtube !== undefined ? youtube : null, s.id, video !== undefined ? String(video).trim() : null]);
  emitirSorteio(s.id);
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
  const s = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s) return erro(res, 'Sorteio não encontrado', 404);
  const novo = String(req.body?.status || '');
  if (!TRANSICOES[s.status]?.includes(novo)) return erro(res, `Não dá pra passar de "${s.status}" para "${novo}"`);
  if (novo === 'ao_vivo') {
    const np = (await q(`SELECT COUNT(*)::int n FROM premios WHERE sorteio_id=$1`, [s.id])).rows[0].n;
    if (!np) return erro(res, 'Cadastre pelo menos 1 prêmio antes de iniciar');
    const canc = (await q(`UPDATE compras SET status='cancelado', obs=COALESCE(obs,'')||'[sorteio iniciado]' WHERE sorteio_id=$1 AND status='pendente' RETURNING id, jogador_id`, [s.id])).rows;
    await liberarNumeros(canc.map((c) => c.id));
    canc.forEach((c) => io.to('jogador:' + c.jogador_id).emit('compra_expirada', { id: c.id }));
  }
  if (novo === 'cancelado' && s.status !== 'rascunho') {
    const pagos = (await q(`SELECT COUNT(*)::int n FROM compras WHERE sorteio_id=$1 AND status='pago'`, [s.id])).rows[0].n;
    if (pagos && req.body?.confirmar !== true) return erro(res, `Este sorteio tem ${pagos} compra(s) paga(s). Confirme o cancelamento (você vai precisar devolver os valores).`);
    const canc = (await q(`UPDATE compras SET status='cancelado' WHERE sorteio_id=$1 AND status='pendente' RETURNING id`, [s.id])).rows;
    await liberarNumeros(canc.map((c) => c.id));
  }
  if (novo === 'finalizado') {
    // prêmios que ficaram sem ganhador acumulam para o próximo jogo
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const rest = (await client.query(`SELECT * FROM premios WHERE sorteio_id=$1 AND ganhador_cartela_id IS NULL AND NOT acumulado ORDER BY ordem`, [s.id])).rows;
      for (const p of rest) await acumularPremio(client, p, s);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); client.release(); throw e; }
    client.release();
  }
  if (novo === 'cancelado') await devolverAcumulados(s.id);
  await q(`UPDATE sorteios SET status=$1, finalizado_em = CASE WHEN $1='finalizado' THEN now() ELSE finalizado_em END WHERE id=$2`, [novo, s.id]);
  if (novo === 'aberto') await aplicarAcumulados(s.id, req.conta.id);
  emitirSorteio(s.id);
  ok(res);
}));

// apaga um sorteio e tudo dele (compras, cartelas, números, prêmios) e as fotos de prêmio que ficaram sem uso
async function apagarSorteioTudo(s) {
  const imgs = (await q(`SELECT imagem_id FROM premios WHERE sorteio_id=$1 AND imagem_id IS NOT NULL`, [s.id])).rows.map((r) => r.imagem_id);
  // finalizado: o acumulado que ele usou já foi sorteado, não devolve. Cancelado: já devolveu ao cancelar.
  if (!['finalizado', 'cancelado'].includes(s.status)) await devolverAcumulados(s.id);
  await q(`DELETE FROM sorteios WHERE id=$1`, [s.id]);
  for (const id of imgs) {
    const uso = (await q(`SELECT 1 FROM premios WHERE imagem_id=$1 LIMIT 1`, [id])).rows.length;
    if (!uso) await q(`DELETE FROM midias WHERE id=$1 AND conta_id=$2`, [id, s.conta_id]).catch(() => {});
  }
}

app.delete('/api/adm/sorteios/:id', adm, wrap(async (req, res) => {
  const s = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s) return erro(res, 'Sorteio não encontrado', 404);
  if (!['finalizado', 'cancelado'].includes(s.status)) {
    const n = (await q(`SELECT COUNT(*)::int n FROM compras WHERE sorteio_id=$1 AND status IN ('pago','pendente','pago_atrasado')`, [s.id])).rows[0].n;
    if (n) return erro(res, 'Este sorteio tem compras. Cancele ou finalize antes de apagar.');
  }
  await apagarSorteioTudo(s);
  io.to('publico:' + req.conta.id).emit('sorteios_mudou');
  ok(res);
}));

// limpar de uma vez: finalizados e cancelados (opcional: só os com mais de X dias)
app.post('/api/adm/sorteios/limpar', adm, wrap(async (req, res) => {
  const dias = Math.max(0, parseInt(req.body?.dias) || 0);
  const lista = (await q(`SELECT * FROM sorteios WHERE conta_id=$1 AND status IN ('finalizado','cancelado') AND COALESCE(finalizado_em, data_hora) < NOW() - ($2 || ' days')::interval`, [req.conta.id, String(dias)])).rows;
  for (const s of lista) await apagarSorteioTudo(s);
  io.to('publico:' + req.conta.id).emit('sorteios_mudou');
  ok(res, { apagados: lista.length });
}));

// prêmios
// reconhece prêmio em dinheiro escrito como texto: "1000 REAIS", "R$ 1.500,00", "mil reais", "2 mil em dinheiro"
function lerDinheiro(txt) {
  const t = String(txt || '').toLowerCase().trim();
  if (!/(reais|r\$|dinheiro|pix)/.test(t)) return null;
  const resto = t.replace(/r\$|reais|real|em dinheiro|dinheiro|no pix|pix|de|em/g, ' ').replace(/\s+/g, ' ').trim();
  let m = resto.match(/^([\d.,]+)\s*mil$/);
  if (m) return Number(m[1].replace(',', '.')) * 1000 || null;
  if (resto === 'mil') return 1000;
  m = resto.match(/^[\d.,]+$/);
  if (!m) return null;
  let n = resto;
  if (/,\d{1,2}$/.test(n)) n = n.split('.').join('').replace(',', '.');   // 1.500,00
  else n = n.split('.').join('').split(',').join('');                     // 1.000 ou 1000
  const v = Number(n);
  return v > 0 ? v : null;
}
// dinheiro: precisa de valor; objeto: precisa de descrição
function normPremio(p) {
  if (p?.tipo !== 'dinheiro' && !(Number(p?.valor) > 0) && lerDinheiro(p?.descricao)) p = { ...p, tipo: 'dinheiro', valor: lerDinheiro(p.descricao) };
  const tipo = p?.tipo === 'dinheiro' ? 'dinheiro' : (p?.tipo === 'objeto' ? 'objeto' : (p?.valor && !p?.descricao ? 'dinheiro' : 'objeto'));
  const valor = p?.valor === '' || p?.valor == null ? null : Number(p.valor);
  if (tipo === 'dinheiro') {
    if (!(valor > 0)) return { erro: 'Digite o valor do prêmio em dinheiro' };
    return { tipo, valor, descricao: 'Dinheiro' };
  }
  const descricao = String(p?.descricao || '').trim();
  if (!descricao) return { erro: 'Digite a descrição do prêmio' };
  return { tipo, valor: valor > 0 ? valor : null, descricao };
}
async function premioDaConta(id, contaId) {
  return (await q(`SELECT p.* FROM premios p JOIN sorteios s ON s.id=p.sorteio_id WHERE p.id=$1 AND s.conta_id=$2`, [parseInt(id) || 0, contaId])).rows[0];
}
app.post('/api/adm/sorteios/:id/premios', adm, wrap(async (req, res) => {
  const s = await sorteioDaConta(req.params.id, req.conta.id);
  const pr = normPremio(req.body || {});
  if (pr.erro) return erro(res, pr.erro);
  if (!s || ['finalizado', 'cancelado'].includes(s.status)) return erro(res, 'Sorteio não aceita mais prêmios');
  const o = (await q(`SELECT COALESCE(MAX(ordem),0)+1 AS o FROM premios WHERE sorteio_id=$1`, [s.id])).rows[0].o;
  await q(`INSERT INTO premios(sorteio_id, ordem, descricao, valor, tipo, imagem_id) VALUES($1,$2,$3,$4,$5,$6)`, [s.id, o, pr.descricao, pr.valor, pr.tipo, req.body?.imagemId || null]);
  emitirSorteio(s.id);
  ok(res);
}));

app.put('/api/adm/premios/:id', adm, wrap(async (req, res) => {
  const p = await premioDaConta(req.params.id, req.conta.id);
  if (!p) return erro(res, 'Prêmio não encontrado', 404);
  const { imagemId, ordem } = req.body || {};
  const pr = normPremio(req.body || {});
  if (pr.erro) return erro(res, pr.erro);
  // se o prêmio já recebeu acumulado, o valor digitado é a base e o acumulado continua somado
  const valorFinal = pr.tipo === 'dinheiro' ? pr.valor + Number(p.valor_acumulado || 0) : pr.valor;
  await q(`UPDATE premios SET descricao=$1, valor=$2, tipo=$3, imagem_id=$4, ordem=COALESCE($5,ordem), valor_acumulado=CASE WHEN $3='dinheiro' THEN valor_acumulado ELSE 0 END WHERE id=$6`,
    [pr.descricao, valorFinal, pr.tipo, imagemId === undefined ? p.imagem_id : imagemId || null, ordem ? parseInt(ordem) : null, p.id]);
  emitirSorteio(p.sorteio_id);
  ok(res);
}));

app.delete('/api/adm/premios/:id', adm, wrap(async (req, res) => {
  const p = await premioDaConta(req.params.id, req.conta.id);
  if (!p) return erro(res, 'Prêmio não encontrado', 404);
  if (p.ganhador_cartela_id) return erro(res, 'Este prêmio já tem ganhador');
  await q(`DELETE FROM premios WHERE id=$1`, [p.id]);
  emitirSorteio(p.sorteio_id);
  ok(res);
}));

app.post('/api/adm/premios/:id/entregue', adm, wrap(async (req, res) => {
  const p = await premioDaConta(req.params.id, req.conta.id);
  if (!p || !p.ganhador_cartela_id) return erro(res, 'Prêmio sem ganhador');
  const v = req.body?.entregue !== false;
  await q(`UPDATE premios SET entregue=$1, entregue_em=CASE WHEN $1 THEN now() ELSE NULL END WHERE id=$2`, [v, p.id]);
  emitirSorteio(p.sorteio_id);
  ok(res);
}));

// compras / participantes
app.get('/api/adm/compras', adm, wrap(async (req, res) => {
  const cond = ['co.conta_id=$1'], par = [req.conta.id];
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
    WHERE ${cond.join(' AND ')} ORDER BY co.avisou_pago DESC, co.id DESC LIMIT 300`, par);
  ok(res, {
    compras: r.rows.map((c) => ({
      ...compraFmt(c, (c.cartelas || [])), sorteio: c.titulo, obs: c.obs,
      jogador: { id: c.jogador_id, nome: c.nome, cpf: c.cpf, telefone: c.telefone, email: c.email, cidade: c.cidade },
    })),
  });
}));

async function compraDaConta(id, contaId) {
  return (await q(`SELECT co.*, s.status AS s_status FROM compras co JOIN sorteios s ON s.id=co.sorteio_id WHERE co.id=$1 AND co.conta_id=$2`, [parseInt(id) || 0, contaId])).rows[0];
}
app.post('/api/adm/compras/:id/aprovar', adm, wrap(async (req, res) => {
  const c = await compraDaConta(req.params.id, req.conta.id);
  if (!c) return erro(res, 'Compra não encontrada', 404);
  if (c.status !== 'pendente') return erro(res, `Compra está "${c.status}", não dá pra aprovar`);
  if (!['aberto', 'encerrado'].includes(c.s_status)) return erro(res, 'O sorteio já começou ou terminou');
  await confirmarPagamento(c.id, 'ADM');
  ok(res);
}));

app.post('/api/adm/compras/:id/rejeitar', adm, wrap(async (req, res) => {
  const c0 = await compraDaConta(req.params.id, req.conta.id);
  if (!c0) return erro(res, 'Compra não encontrada', 404);
  const c = (await q(`UPDATE compras SET status='cancelado', obs=COALESCE(obs,'')||$2 WHERE id=$1 AND status='pendente' RETURNING *`, [c0.id, '[rejeitada pelo ADM' + (req.body?.motivo ? ': ' + req.body.motivo : '') + ']'])).rows[0];
  if (!c) return erro(res, 'Compra não está pendente');
  await liberarNumeros([c.id]);
  io.to('jogador:' + c.jogador_id).emit('compra_expirada', { id: c.id, motivo: req.body?.motivo || 'Pagamento não identificado' });
  io.to('adm:' + req.conta.id).emit('adm_atualizar', {});
  ok(res);
}));

app.post('/api/adm/compras/:id/devolvido', adm, wrap(async (req, res) => {
  const c0 = await compraDaConta(req.params.id, req.conta.id);
  if (!c0) return erro(res, 'Compra não encontrada', 404);
  const c = (await q(`UPDATE compras SET status='cancelado', obs=COALESCE(obs,'')||'[valor devolvido]' WHERE id=$1 AND status='pago_atrasado' RETURNING id`, [c0.id])).rows[0];
  if (!c) return erro(res, 'Compra não está como paga atrasada');
  io.to('adm:' + req.conta.id).emit('adm_atualizar', {});
  ok(res);
}));

app.get('/api/adm/jogadores', adm, wrap(async (req, res) => {
  const b = String(req.query.busca || '').trim();
  const r = await q(`SELECT j.id, j.nome, j.cpf, j.telefone, j.email, j.cidade, j.criado_em, j.foto_id,
     (SELECT COUNT(*)::int FROM cartelas c JOIN compras co ON co.id=c.compra_id WHERE c.jogador_id=j.id AND co.status='pago') AS cartelas,
     (SELECT COALESCE(SUM(valor),0) FROM compras WHERE jogador_id=j.id AND status='pago') AS gasto
     FROM jogadores j WHERE j.conta_id=$3 AND ($1='' OR lower(j.nome) LIKE '%'||lower($1)||'%' OR j.cpf LIKE '%'||$2||'%' OR j.telefone LIKE '%'||$2||'%')
     ORDER BY j.id DESC LIMIT 300`, [b, so(b) || '-', req.conta.id]);
  ok(res, { jogadores: r.rows.map((j) => ({ ...j, foto: fotoUrl(j.foto_id), gasto: Number(j.gasto) })) });
}));
app.post('/api/adm/jogadores/:id/remover-foto', adm, wrap(async (req, res) => {
  const j = (await q(`SELECT id, foto_id FROM jogadores WHERE id=$1 AND conta_id=$2`, [parseInt(req.params.id) || 0, req.conta.id])).rows[0];
  if (!j) return erro(res, 'Jogador não encontrado', 404);
  if (j.foto_id) { await q(`UPDATE jogadores SET foto_id=NULL WHERE id=$1`, [j.id]); await q(`DELETE FROM midias WHERE id=$1`, [j.foto_id]); }
  ok(res);
}));

// sorteio ao vivo
app.post('/api/adm/sorteios/:id/numero', adm, wrap(async (req, res) => {
  const s0 = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s0) return erro(res, 'Sorteio não encontrado', 404);
  const id = s0.id, cfg = req.cfg;
  let numero;
  if (req.body?.auto) {
    // sorteio automático: número aleatório de 0000 a 9999 que ainda não saiu neste sorteio
    const saiu = new Set((await q(`SELECT numero FROM sorteados WHERE sorteio_id=$1`, [id])).rows.map((r) => r.numero));
    if (saiu.size >= 10000) return erro(res, 'Todos os números já saíram');
    if (req.body.auto === 'vendidos') {
      // só entre os números de cartelas pagas que ainda não ganharam (sempre sai ganhador)
      const cand = (await q(`SELECT cn.numero FROM cartela_numeros cn JOIN cartelas c ON c.id=cn.cartela_id JOIN compras co ON co.id=c.compra_id
        WHERE cn.sorteio_id=$1 AND co.status='pago' AND ($2 OR NOT EXISTS (SELECT 1 FROM premios p WHERE p.ganhador_cartela_id=c.id))`, [id, !!cfg.permitirMultiplosPremios])).rows.map((r) => r.numero).filter((n) => !saiu.has(n));
      if (!cand.length) return erro(res, 'Não há mais cartelas pagas sem prêmio pra sortear');
      numero = cand[require('crypto').randomInt(0, cand.length)];
    } else {
      do { numero = String(require('crypto').randomInt(0, 10000)).padStart(4, '0'); } while (saiu.has(numero));
    }
  } else {
    numero = num4(req.body?.numero);
    if (!numero || so(req.body?.numero).length !== 4) return erro(res, 'Digite os 4 dígitos do número');
  }
  const client = await pool.connect();
  let resultado;
  try {
    await client.query('BEGIN');
    const s = (await client.query(`SELECT * FROM sorteios WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (s.status !== 'ao_vivo') throw new Error('O sorteio não está ao vivo. Toque em "Iniciar sorteio" primeiro.');
    const ja = (await client.query(`SELECT 1 FROM sorteados WHERE sorteio_id=$1 AND numero=$2`, [id, numero])).rows[0];
    if (ja) throw new Error(`O número ${numero} já foi sorteado`);
    const premio = (await client.query(`SELECT * FROM premios WHERE sorteio_id=$1 AND ganhador_cartela_id IS NULL AND NOT acumulado ORDER BY ordem, id LIMIT 1`, [id])).rows[0];
    if (!premio) throw new Error('Todos os prêmios já têm ganhador');
    const cart = (await client.query(`SELECT c.*, j.nome, j.cidade, j.telefone FROM cartela_numeros cn
      JOIN cartelas c ON c.id=cn.cartela_id JOIN compras co ON co.id=c.compra_id JOIN jogadores j ON j.id=c.jogador_id
      WHERE cn.sorteio_id=$1 AND cn.numero=$2 AND co.status='pago'`, [id, numero])).rows[0];
    let tipo = 'nao_vendido';
    if (cart) {
      const jaGanhou = (await client.query(`SELECT 1 FROM premios WHERE ganhador_cartela_id=$1`, [cart.id])).rows[0];
      tipo = jaGanhou && !cfg.permitirMultiplosPremios ? 'ja_premiada' : 'ganhou';
    }
    if (tipo === 'ganhou') await client.query(`UPDATE premios SET ganhador_cartela_id=$1, numero_sorteado=$2, ganho_em=now() WHERE id=$3`, [cart.id, numero, premio.id]);
    await client.query(`INSERT INTO sorteados(sorteio_id, numero, resultado, cartela_id, premio_id) VALUES($1,$2,$3,$4,$5)`,
      [id, numero, tipo, cart?.id || null, tipo === 'ganhou' ? premio.id : null]);
    const resta = (await client.query(`SELECT COUNT(*)::int n FROM premios WHERE sorteio_id=$1 AND ganhador_cartela_id IS NULL AND NOT acumulado`, [id])).rows[0].n;
    if (resta === 0) await client.query(`UPDATE sorteios SET status='finalizado', finalizado_em=now() WHERE id=$1`, [id]);
    await client.query('COMMIT');
    resultado = {
      numero, tipo, finalizado: resta === 0,
      premio: { id: premio.id, ordem: premio.ordem, descricao: descPremio(premio), valor: premio.valor != null ? Number(premio.valor) : null },
      ganhador: cart && tipo === 'ganhou' ? { nome: cart.nome, cidade: cart.cidade, telefone: cart.telefone, cartela: nCartela(cart.id), numeros: cart.numeros, jogadorId: cart.jogador_id } : null,
      cartela: cart ? nCartela(cart.id) : null,
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    return erro(res, e.message);
  }
  client.release();
  io.to('sorteio:' + id).emit('numero_sorteado', {
    ...resultado,
    ganhador: resultado.ganhador ? { nome: nomePublico(resultado.ganhador.nome, cfg), cidade: resultado.ganhador.cidade, cartela: resultado.ganhador.cartela, numeros: resultado.ganhador.numeros } : null,
  });
  if (resultado.ganhador) io.to('jogador:' + resultado.ganhador.jogadorId).emit('voce_ganhou', { numero, cartela: resultado.ganhador.cartela, premio: resultado.premio });
  emitirSorteio(id);
  ok(res, { resultado });
}));

app.post('/api/adm/sorteios/:id/acumular', adm, wrap(async (req, res) => {
  const s0 = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s0) return erro(res, 'Sorteio não encontrado', 404);
  const client = await pool.connect();
  let premio, resta;
  try {
    await client.query('BEGIN');
    const s = (await client.query(`SELECT * FROM sorteios WHERE id=$1 FOR UPDATE`, [s0.id])).rows[0];
    if (s.status !== 'ao_vivo') throw new Error('O sorteio não está ao vivo');
    premio = (await client.query(`SELECT * FROM premios WHERE sorteio_id=$1 AND ganhador_cartela_id IS NULL AND NOT acumulado ORDER BY ordem, id LIMIT 1`, [s.id])).rows[0];
    if (!premio) throw new Error('Não há prêmio para acumular');
    await acumularPremio(client, premio, s);
    resta = (await client.query(`SELECT COUNT(*)::int n FROM premios WHERE sorteio_id=$1 AND ganhador_cartela_id IS NULL AND NOT acumulado`, [s.id])).rows[0].n;
    if (resta === 0) await client.query(`UPDATE sorteios SET status='finalizado', finalizado_em=now() WHERE id=$1`, [s.id]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); client.release(); return erro(res, e.message); }
  client.release();
  io.to('sorteio:' + s0.id).emit('premio_acumulado', { ordem: premio.ordem, descricao: descPremio(premio), valor: premio.valor != null ? Number(premio.valor) : null, finalizado: resta === 0 });
  emitirSorteio(s0.id);
  ok(res, { premio: { ordem: premio.ordem, descricao: descPremio(premio) }, finalizado: resta === 0 });
}));

app.get('/api/adm/acumulados', adm, wrap(async (req, res) => ok(res, await totalAcumuladoPendente(req.conta.id))));

app.post('/api/adm/sorteios/:id/desfazer', adm, wrap(async (req, res) => {
  const s = await sorteioDaConta(req.params.id, req.conta.id);
  if (!s) return erro(res, 'Sorteio não encontrado', 404);
  const u = (await q(`SELECT * FROM sorteados WHERE sorteio_id=$1 ORDER BY id DESC LIMIT 1`, [s.id])).rows[0];
  if (!u) return erro(res, 'Nenhum número para desfazer');
  if (u.resultado === 'acumulado') {
    const usado = (await q(`SELECT usado_em FROM acumulados WHERE premio_id=$1`, [u.premio_id])).rows[0];
    if (usado && usado.usado_em) return erro(res, 'Esse acumulado já foi para outro sorteio. Não dá pra desfazer.');
    await q(`DELETE FROM acumulados WHERE premio_id=$1`, [u.premio_id]);
    await q(`UPDATE premios SET acumulado=false WHERE id=$1`, [u.premio_id]);
  } else if (u.premio_id) await q(`UPDATE premios SET ganhador_cartela_id=NULL, numero_sorteado=NULL, ganho_em=NULL, entregue=false WHERE id=$1`, [u.premio_id]);
  await q(`DELETE FROM sorteados WHERE id=$1`, [u.id]);
  await q(`UPDATE sorteios SET status='ao_vivo', finalizado_em=NULL WHERE id=$1 AND status='finalizado'`, [s.id]);
  io.to('sorteio:' + s.id).emit('numero_desfeito', { numero: u.numero });
  emitirSorteio(s.id);
  ok(res, { numero: u.resultado === 'acumulado' ? 'o acúmulo' : u.numero });
}));

// ======================= PAINEL DO DONO (você) =======================
// login do dono: tela com senha, guarda um cookie por 30 dias
const tokenDono = () => crypto.createHmac('sha256', ADMIN_SENHA).update('dono-v1').digest('hex');
function cookies(req) {
  const o = {};
  String(req.headers.cookie || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return o;
}
const donoOk = (req) => !!ADMIN_SENHA && (cookies(req).cs_dono === tokenDono() || req.headers['x-senha'] === ADMIN_SENHA);
const dono = (req, res, next) => (donoOk(req) ? next() : res.status(401).json({ ok: false, erro: 'Entre de novo no painel' }));
// painel do dono (CaTs): página única, trava por senha, instalável
const DONO_HTML = require('fs').readFileSync(path.join(__dirname, 'dono.html'), 'utf8');
const cookieDono = (v, idade) => `cs_dono=${v}; Path=/admin; ${idade != null ? 'Max-Age=' + idade + '; ' : ''}HttpOnly; SameSite=Strict${DOMINIO ? '; Secure' : ''}`;
app.post('/admin/entrar', (req, res) => {
  if (!ADMIN_SENHA) return res.json({ ok: false, erro: 'Defina a variável ADMIN_SENHA no Railway.' });
  const ok = String(req.body?.senha || '') === ADMIN_SENHA;
  setTimeout(() => {
    if (!ok) return res.json({ ok: false, erro: 'Senha incorreta' });
    res.set('Set-Cookie', cookieDono(tokenDono(), 12 * 3600)); // no máximo 12h; o painel ainda trava ao fechar ou ficar 1 min em segundo plano
    res.json({ ok: true });
  }, ok ? 0 : 800);
});
const sairDono = (_, res) => { res.set('Set-Cookie', cookieDono('', 0)); res.json({ ok: true }); };
app.post('/admin/sair', sairDono);
app.get('/admin/sair', (_, res) => { res.set('Set-Cookie', cookieDono('', 0)); res.redirect('/admin/'); });
app.get('/admin/manifest.webmanifest', (_, res) => {
  res.type('application/manifest+json').send(JSON.stringify({
    name: 'CaTs — Painel do dono', short_name: 'CaTs', start_url: '/admin/', scope: '/admin/', display: 'standalone',
    background_color: '#1f4bd8', theme_color: '#1f4bd8',
    icons: [{ src: '/icones/dono-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icones/dono-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icones/dono-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
  }));
});
app.get('/admin/sw.js', (_, res) => {
  res.set('Service-Worker-Allowed', '/admin/').type('application/javascript')
    .send("self.addEventListener('install',e=>self.skipWaiting());self.addEventListener('activate',e=>self.clients.claim());self.addEventListener('fetch',()=>{});");
});
app.get('/admin/dados', dono, wrap(async (req, res) => {
  const r = await q(`SELECT c.*, (SELECT COUNT(*)::int FROM sorteios WHERE conta_id=c.id) AS n_sorteios,
    (SELECT COALESCE(SUM(valor),0) FROM compras WHERE conta_id=c.id AND status='pago') AS vendido,
    (SELECT COUNT(*)::int FROM jogadores WHERE conta_id=c.id) AS n_jogadores
    FROM contas c ORDER BY c.criado_em DESC LIMIT 1000`);
  const mes = (await q(`SELECT COALESCE(SUM(valor),0) v FROM pagamentos_licenca WHERE status='pago' AND date_trunc('month', criado_em) = date_trunc('month', now())`).catch(() => ({ rows: [{ v: 0 }] }))).rows[0].v;
  const f = (d) => (d ? new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '-');
  const contas = r.rows.map((c) => {
    const s = statusLicenca(c);
    const situacao = c.bloqueado ? 'bloq' : s.assinaturaAtiva ? 'ok' : s.emTrial ? 'teste' : 'venc';
    const situacaoTexto = { bloq: '⛔ Bloqueada', ok: '✅ Pago até ' + f(c.pago_ate), teste: '⏳ Teste (' + Math.ceil(s.minutosTrialRestantes / 1440) + 'd)', venc: '🔒 Vencida' }[situacao];
    return { id: c.id, usuario: c.usuario, nome: c.config?.nome || '', situacao, situacaoTexto, bloqueado: c.bloqueado,
      sorteios: c.n_sorteios, jogadores: c.n_jogadores, vendido: Number(c.vendido), criadoEm: c.criado_em, vistoEm: c.visto_em };
  });
  res.json({ ok: true, contas, recebidoMes: Number(mes), dono: { valorAssinatura: DONO.valorAssinatura, trialDias: DONO.trialDias, diasAssinatura: DONO.diasAssinatura, chavePix: DONO.chavePix, whatsapp: DONO.whatsapp, mpToken: DONO.mpToken } });
}));
app.get('/admin', (req, res) => res.set('Cache-Control', 'no-store').type('html').send(DONO_HTML));
app.post('/admin/config', dono, wrap(async (req, res) => {
  const b = req.body || {};
  const v = parseFloat(String(b.valorAssinatura).replace(',', '.'));
  const t = parseFloat(b.trialDias), d = parseFloat(b.diasAssinatura);
  if (!(v > 0)) return res.json({ ok: false, erro: 'Mensalidade inválida' });
  if (!(t >= 0)) return res.json({ ok: false, erro: 'Dias de teste inválido' });
  if (!(d > 0)) return res.json({ ok: false, erro: 'Dias da assinatura inválido' });
  DONO = { ...DONO, valorAssinatura: v, trialDias: t, diasAssinatura: d,
    chavePix: String(b.chavePix || '').trim(), whatsapp: String(b.whatsapp || '').replace(/\D/g, ''), mpToken: String(b.mpToken || '').trim() };
  await salvarDono();
  io.emit('licenca_mudou');
  res.json({ ok: true });
}));
app.post('/admin/contas/:id/:acao', dono, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const c = await contaPorId(id);
  if (!c) return res.json({ ok: false, erro: 'Conta não encontrada' });
  const a = req.params.acao;
  if (a === 'liberar') return res.json({ ok: true, pagoAte: await liberarConta(id, Number(req.body?.dias) || 30) });
  if (a === 'bloquear' || a === 'desbloquear') { await q(`UPDATE contas SET bloqueado=$1 WHERE id=$2`, [a === 'bloquear', id]); io.to('adm:' + id).emit('licenca_mudou'); return res.json({ ok: true }); }
  if (a === 'senha') {
    const s = String(req.body?.senha || '');
    if (s.length < 6) return res.json({ ok: false, erro: 'Mínimo 6 caracteres' });
    await q(`UPDATE contas SET senha_hash=$1, token=$2 WHERE id=$3`, [hashSenha(s), crypto.randomBytes(32).toString('hex'), id]);
    return res.json({ ok: true });
  }
  res.json({ ok: false, erro: 'Ação inválida' });
}));

// ======================= SOCKET =======================
io.on('connection', (socket) => {
  socket.on('entrar_conta', async (usuario) => {
    try {
      const c = (await q(`SELECT id FROM contas WHERE usuario=$1`, [String(usuario || '').toLowerCase()])).rows[0];
      if (c) { socket.join('publico:' + c.id); socket.data.contaId = c.id; }
    } catch {}
  });
  socket.on('entrar_sorteio', async (id) => {
    for (const r of socket.rooms) if (r.startsWith('sorteio:')) socket.leave(r);
    if (!id) return;
    const s = (await q(`SELECT conta_id FROM sorteios WHERE id=$1`, [parseInt(id) || 0]).catch(() => ({ rows: [] }))).rows[0];
    if (s) socket.join('sorteio:' + parseInt(id));
  });
  socket.on('jogador', async (token) => {
    try {
      const r = await q(`SELECT id FROM jogadores WHERE token=$1`, [String(token || '')]);
      if (r.rows[0]) socket.join('jogador:' + r.rows[0].id);
    } catch {}
  });
  socket.on('adm', async (token, cb) => {
    let okk = false;
    try {
      const c = (await q(`SELECT id FROM contas WHERE token=$1`, [String(token || '')])).rows[0];
      if (c) { socket.join('adm:' + c.id); okk = true; }
    } catch {}
    if (typeof cb === 'function') cb({ ok: okk });
  });
});

// ======================= PÁGINAS =======================
app.get('/', (_, res) => res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Cartela da Sorte</title>
<body style="background:#060b2e;color:#fff;font-family:sans-serif;text-align:center;padding:60px 20px"><h1>🍀 Cartela da Sorte</h1><p>Use o link do jogo que você recebeu.</p></body>`));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
// app instalável (PWA): cada jogo tem seu próprio manifesto, com o nome e o link do ADM
app.get('/sw.js', (_, res) => res.set('Service-Worker-Allowed', '/').set('Cache-Control', 'no-cache').sendFile(path.join(__dirname, 'public', 'sw.js')));
app.get('/manifest/:usuario.webmanifest', wrap(async (req, res) => {
  const c = (await q(`SELECT * FROM contas WHERE usuario=$1`, [String(req.params.usuario).toLowerCase()])).rows[0];
  if (!c) return res.sendStatus(404);
  const cfg = cfgDe(c);
  res.type('application/manifest+json').json({
    name: cfg.nome, short_name: String(cfg.nome).slice(0, 24), description: cfg.subtitulo,
    start_url: '/' + c.usuario, scope: '/' + c.usuario, id: '/' + c.usuario,
    display: 'standalone', orientation: 'portrait', background_color: '#060b2e', theme_color: '#060b2e',
    icons: [
      { src: '/icones/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icones/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icones/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
}));
// ===== QR Code e cartaz para imprimir =====
const linkAbsoluto = (req, usuario) => `https://${DOMINIO || req.get('host')}/${usuario}`;
app.get('/qr/:usuario.png', wrap(async (req, res) => {
  const c = (await q(`SELECT usuario FROM contas WHERE usuario=$1`, [String(req.params.usuario).toLowerCase()])).rows[0];
  if (!c) return res.sendStatus(404);
  const t = Math.min(Math.max(parseInt(req.query.t) || 600, 200), 1500);
  const png = await QRCode.toBuffer(linkAbsoluto(req, c.usuario), { width: t, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#060b2e', light: '#ffffff' } });
  res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=3600');
  if (req.query.baixar) res.set('Content-Disposition', `attachment; filename="qrcode-${c.usuario}.png"`);
  res.send(png);
}));
app.get('/cartaz/:usuario', wrap(async (req, res) => {
  const c = (await q(`SELECT * FROM contas WHERE usuario=$1`, [String(req.params.usuario).toLowerCase()])).rows[0];
  if (!c) return res.status(404).send('Jogo não encontrado');
  const cfg = cfgDe(c);
  const s = (await q(`SELECT * FROM sorteios WHERE conta_id=$1 AND status IN ('aberto','encerrado') ORDER BY data_hora LIMIT 1`, [c.id])).rows[0];
  const premios = s ? (await q(`SELECT ordem, descricao, valor, tipo FROM premios WHERE sorteio_id=$1 ORDER BY ordem`, [s.id])).rows.map((p) => ({ ...p, descricao: descPremio(p) })) : [];
  const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (k) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[k]));
  const brl = (v) => 'R$ ' + Number(v).toFixed(2).replace('.', ',');
  const quando = s ? new Date(s.data_hora).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', ' às') : '';
  const link = linkAbsoluto(req, c.usuario);
  res.send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cartaz - ${esc(cfg.nome)}</title>
<style>
@page{size:A4;margin:10mm}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:Arial,Helvetica,sans-serif;background:#ddd;color:#111}
.folha{width:190mm;min-height:277mm;margin:10px auto;background:#fff;border:6px solid #e11d2e;border-radius:18px;padding:12mm 10mm;text-align:center;display:flex;flex-direction:column;align-items:center;gap:6mm}
.logo{max-width:150mm;max-height:55mm;object-fit:contain}
h1{font-size:34pt;color:#c3101f;font-style:italic;line-height:1}
.chamada{font-size:22pt;font-weight:900;color:#060b2e}
.qr{width:105mm;height:105mm;border:4mm solid #ffc928;border-radius:8mm;padding:2mm;background:#fff}
.passos{font-size:15pt;font-weight:700;line-height:1.5}
.sorteio{background:#060b2e;color:#fff;border-radius:6mm;padding:5mm 8mm;width:100%}
.sorteio b{color:#ffc928}
.premios{font-size:14pt;margin-top:2mm}
.link{font-size:12pt;color:#444;word-break:break-all}
.botoes{text-align:center;margin:14px}
.botoes button{font-size:18px;font-weight:bold;padding:12px 22px;border:0;border-radius:10px;background:#16a34a;color:#fff;margin:4px}
@media print{body{background:#fff}.folha{margin:0;border-width:4px}.botoes{display:none}}
</style></head><body>
<div class="botoes"><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
<div class="folha">
${cfg.logoId ? `<img class="logo" src="/midia/${cfg.logoId}">` : `<h1>🍀 ${esc(cfg.nome)}</h1>`}
<div class="chamada">COMPRE SUA CARTELA PELO CELULAR</div>
<img class="qr" src="/qr/${c.usuario}.png?t=900">
<div class="passos">📷 Aponte a câmera do celular para o QR Code<br>🎟️ Escolha seus 4 números ou use a surpresinha<br>💠 Pague com Pix e pronto!</div>
${s ? `<div class="sorteio"><div style="font-size:18pt">📅 Sorteio: <b>${esc(quando)}</b></div><div style="font-size:18pt;margin-top:2mm">🎟️ Cartela: <b>${brl(s.valor_cartela)}</b></div>
${premios.length ? `<div class="premios">🏆 ${premios.map((p) => `${p.ordem}º ${esc(p.descricao)}`).join(' &nbsp;•&nbsp; ')}</div>` : ''}</div>` : ''}
${cfg.whatsapp ? `<div style="font-size:14pt;font-weight:700">💬 Dúvidas: WhatsApp ${esc(cfg.whatsapp)}</div>` : ''}
<div class="link">${esc(link)}</div>
</div></body></html>`);
}));
let HTML_JOGADOR = null;
app.get('/:usuario', (req, res, next) => {
  if (RESERVADOS.includes(req.params.usuario)) return next();
  if (!HTML_JOGADOR) HTML_JOGADOR = require('fs').readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const u = String(req.params.usuario).toLowerCase().replace(/[^a-z0-9._-]/g, '');
  res.type('html').send(HTML_JOGADOR.replace('%%MANIFEST%%', '/manifest/' + u + '.webmanifest'));
});

// ======================= INICIAR =======================
(async () => {
  await initDb();
  // prêmios antigos digitados como texto ("1000 REAIS") passam a ser dinheiro, pra somar quando acumular
  for (const p of (await q(`SELECT p.id, p.descricao, p.valor FROM premios p JOIN sorteios s ON s.id=p.sorteio_id WHERE p.tipo='objeto' AND s.status<>'finalizado' AND p.ganhador_cartela_id IS NULL`)).rows) {
    const v = lerDinheiro(p.descricao); if (v && !(Number(p.valor) > 0)) await q(`UPDATE premios SET tipo='dinheiro', valor=$1, descricao='Dinheiro' WHERE id=$2`, [v, p.id]);
  }
  for (const a of (await q(`SELECT id, descricao, valor FROM acumulados WHERE COALESCE(tipo,'objeto')='objeto'`)).rows) {
    const v = Number(a.valor) > 0 ? null : lerDinheiro(a.descricao); if (v) await q(`UPDATE acumulados SET tipo='dinheiro', valor=$1, descricao='Dinheiro' WHERE id=$2`, [v, a.id]);
  }
  await carregarDono();
  if (!ADMIN_SENHA) console.log('⚠️  ADMIN_SENHA não definida: o painel /admin fica desligado.');
  setInterval(ciclo, 20000);
  server.listen(PORT, () => console.log(`Cartela da Sorte rodando na porta ${PORT}`));
})().catch((e) => { console.error('Falha ao iniciar:', e); process.exit(1); });
