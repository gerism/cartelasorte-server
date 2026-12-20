// pagamentos.js - Pix automático: Mercado Pago, Efí, Asaas e PagBank
// Cada gateway tem: criar({valor, descricao, jogador, referencia, expiraSeg}) -> {pagamentoId, copiaCola, qr}
//                   consultar(pagamentoId) -> 'pago' | 'pendente' | 'cancelado'
const https = require('https');

const so = (s) => String(s || '').replace(/\D/g, '');
const nomes = (nome) => {
  const p = String(nome || 'Jogador').trim().split(/\s+/);
  return { first: p[0], last: p.slice(1).join(' ') || p[0] };
};

async function json(r) {
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { _texto: t }; }
}
function erroDe(d, padrao) {
  return d?.message || d?.errors?.[0]?.description || d?.error_messages?.[0]?.description ||
    d?.mensagem || d?.error_description || d?._texto?.slice(0, 200) || padrao;
}

// ================= MERCADO PAGO =================
const mercadopago = {
  async criar(cfg, { valor, descricao, jogador, referencia, expiraSeg, notificacao }) {
    const n = nomes(jogador.nome);
    const exp = new Date(Date.now() + expiraSeg * 1000).toISOString().replace('Z', '-00:00');
    const r = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.mpToken}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `${referencia}-${Date.now()}`,
      },
      body: JSON.stringify({
        transaction_amount: Number(valor),
        description: descricao,
        payment_method_id: 'pix',
        date_of_expiration: exp,
        external_reference: referencia,
        notification_url: notificacao,
        payer: {
          email: jogador.email,
          first_name: n.first,
          last_name: n.last,
          identification: { type: 'CPF', number: so(jogador.cpf) },
        },
      }),
    });
    const d = await json(r);
    if (!d.id) throw new Error('Mercado Pago: ' + erroDe(d, 'erro ao gerar Pix'));
    const t = d.point_of_interaction?.transaction_data || {};
    return { pagamentoId: String(d.id), copiaCola: t.qr_code, qr: t.qr_code_base64 ? 'data:image/png;base64,' + t.qr_code_base64 : null };
  },
  async consultar(cfg, id) {
    const r = await fetch(`https://api.mercadopago.com/v1/payments/${id}`, { headers: { Authorization: `Bearer ${cfg.mpToken}` } });
    const d = await json(r);
    if (d.status === 'approved') return 'pago';
    if (['cancelled', 'rejected', 'refunded', 'charged_back'].includes(d.status)) return 'cancelado';
    return 'pendente';
  },
};

// ================= ASAAS =================
const asaasBase = (cfg) => (cfg.asaasSandbox ? 'https://api-sandbox.asaas.com/v3' : 'https://api.asaas.com/v3');
const asaasHead = (cfg) => ({ access_token: cfg.asaasToken, 'Content-Type': 'application/json', 'User-Agent': 'CartelaSorte' });
const asaas = {
  async criar(cfg, { valor, descricao, jogador, referencia }) {
    const base = asaasBase(cfg);
    // procura cliente pelo CPF, senão cria
    let r = await fetch(`${base}/customers?cpfCnpj=${so(jogador.cpf)}`, { headers: asaasHead(cfg) });
    let d = await json(r);
    let clienteId = d?.data?.[0]?.id;
    if (!clienteId) {
      r = await fetch(`${base}/customers`, {
        method: 'POST', headers: asaasHead(cfg),
        body: JSON.stringify({ name: jogador.nome, cpfCnpj: so(jogador.cpf), email: jogador.email, mobilePhone: so(jogador.telefone) }),
      });
      d = await json(r);
      if (!d.id) throw new Error('Asaas: ' + erroDe(d, 'erro ao cadastrar cliente'));
      clienteId = d.id;
    }
    const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
    r = await fetch(`${base}/payments`, {
      method: 'POST', headers: asaasHead(cfg),
      body: JSON.stringify({ customer: clienteId, billingType: 'PIX', value: Number(valor), dueDate: hoje, description: descricao, externalReference: referencia }),
    });
    d = await json(r);
    if (!d.id) throw new Error('Asaas: ' + erroDe(d, 'erro ao gerar cobrança'));
    const pagamentoId = d.id;
    r = await fetch(`${base}/payments/${pagamentoId}/pixQrCode`, { headers: asaasHead(cfg) });
    d = await json(r);
    if (!d.payload) throw new Error('Asaas: ' + erroDe(d, 'erro ao gerar QR Code'));
    return { pagamentoId, copiaCola: d.payload, qr: d.encodedImage ? 'data:image/png;base64,' + d.encodedImage : null };
  },
  async consultar(cfg, id) {
    const r = await fetch(`${asaasBase(cfg)}/payments/${id}`, { headers: asaasHead(cfg) });
    const d = await json(r);
    if (['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(d.status)) return 'pago';
    if (['REFUNDED', 'DELETED', 'OVERDUE'].includes(d.status) || d.deleted) return 'cancelado';
    return 'pendente';
  },
};

// ================= PAGBANK =================
const pbBase = (cfg) => (cfg.pagbankSandbox ? 'https://sandbox.api.pagseguro.com' : 'https://api.pagseguro.com');
const pagbank = {
  async criar(cfg, { valor, descricao, jogador, referencia, expiraSeg, notificacao }) {
    const tel = so(jogador.telefone);
    const centavos = Math.round(Number(valor) * 100);
    const exp = new Date(Date.now() + expiraSeg * 1000 - 3 * 3600e3).toISOString().slice(0, 19) + '-03:00';
    const r = await fetch(`${pbBase(cfg)}/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.pagbankToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reference_id: referencia,
        customer: {
          name: jogador.nome, email: jogador.email, tax_id: so(jogador.cpf),
          phones: tel.length >= 10 ? [{ country: '55', area: tel.slice(0, 2), number: tel.slice(2), type: 'MOBILE' }] : undefined,
        },
        items: [{ name: descricao.slice(0, 60), quantity: 1, unit_amount: centavos }],
        qr_codes: [{ amount: { value: centavos }, expiration_date: exp }],
        notification_urls: notificacao ? [notificacao] : undefined,
      }),
    });
    const d = await json(r);
    const qr = d?.qr_codes?.[0];
    if (!d.id || !qr) throw new Error('PagBank: ' + erroDe(d, 'erro ao gerar Pix'));
    const png = (qr.links || []).find((l) => /PNG/i.test(l.rel))?.href || null;
    return { pagamentoId: d.id, copiaCola: qr.text, qr: png };
  },
  async consultar(cfg, id) {
    const r = await fetch(`${pbBase(cfg)}/orders/${id}`, { headers: { Authorization: `Bearer ${cfg.pagbankToken}` } });
    const d = await json(r);
    if ((d.charges || []).some((c) => c.status === 'PAID')) return 'pago';
    return 'pendente';
  },
};

// ================= EFÍ (Gerencianet) =================
// Precisa do certificado .p12 (enviado em base64 nas configurações), client_id, client_secret e a chave Pix.
const efiBase = (cfg) => (cfg.efiSandbox ? 'pix-h.api.efipay.com.br' : 'pix.api.efipay.com.br');
let efiTokenCache = { token: null, exp: 0, chave: '' };

function efiReq(cfg, method, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const auth = token ? `Bearer ${token}` : 'Basic ' + Buffer.from(`${cfg.efiClientId}:${cfg.efiClientSecret}`).toString('base64');
    const req = https.request({
      host: efiBase(cfg), path, method,
      pfx: Buffer.from(cfg.efiCertBase64 || '', 'base64'), passphrase: cfg.efiCertSenha || '',
      headers: { Authorization: auth, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => { try { resolve(JSON.parse(t)); } catch { resolve({ _texto: t }); } });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
async function efiToken(cfg) {
  const chave = cfg.efiClientId + (cfg.efiSandbox ? 'h' : 'p');
  if (efiTokenCache.token && efiTokenCache.chave === chave && Date.now() < efiTokenCache.exp) return efiTokenCache.token;
  const d = await efiReq(cfg, 'POST', '/oauth/token', { grant_type: 'client_credentials' });
  if (!d.access_token) throw new Error('Efí: ' + erroDe(d, 'erro de autenticação (confira certificado e credenciais)'));
  efiTokenCache = { token: d.access_token, exp: Date.now() + (d.expires_in - 60) * 1000, chave };
  return d.access_token;
}
const efi = {
  async criar(cfg, { valor, jogador, referencia, expiraSeg }) {
    const token = await efiToken(cfg);
    const txid = (referencia.replace(/[^a-zA-Z0-9]/g, '') + Date.now().toString(36) + 'cartelasorte').slice(0, 35).padEnd(26, '0');
    const cob = await efiReq(cfg, 'PUT', `/v2/cob/${txid}`, {
      calendario: { expiracao: expiraSeg },
      devedor: { cpf: so(jogador.cpf), nome: jogador.nome },
      valor: { original: Number(valor).toFixed(2) },
      chave: cfg.efiChavePix,
      solicitacaoPagador: 'Cartela ' + referencia,
    }, token);
    if (!cob.txid) throw new Error('Efí: ' + erroDe(cob, 'erro ao gerar cobrança'));
    const qr = await efiReq(cfg, 'GET', `/v2/loc/${cob.loc.id}/qrcode`, null, token);
    return { pagamentoId: cob.txid, copiaCola: qr.qrcode || cob.pixCopiaECola, qr: qr.imagemQrcode || null };
  },
  async consultar(cfg, id) {
    const token = await efiToken(cfg);
    const d = await efiReq(cfg, 'GET', `/v2/cob/${id}`, null, token);
    if (d.status === 'CONCLUIDA') return 'pago';
    if (String(d.status || '').startsWith('REMOVIDA')) return 'cancelado';
    return 'pendente';
  },
};

const gateways = { mercadopago, asaas, pagbank, efi };

function gatewayConfigurado(cfg) {
  switch (cfg.gateway) {
    case 'mercadopago': return !!cfg.mpToken;
    case 'asaas': return !!cfg.asaasToken;
    case 'pagbank': return !!cfg.pagbankToken;
    case 'efi': return !!(cfg.efiClientId && cfg.efiClientSecret && cfg.efiCertBase64 && cfg.efiChavePix);
    default: return false;
  }
}

module.exports = { gateways, gatewayConfigurado };
