// pixestatico.js - gera o "Pix Copia e Cola" (BR Code) a partir da chave Pix do ADM,
// já com o valor da compra. Serve para o modo manual: o jogador escaneia o QR ou cola o código.

function limpar(txt, max) {
  return String(txt || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 ]/g, '')
    .trim().toUpperCase().slice(0, max);
}

function cpfValido(c) {
  if (!/^\d{11}$/.test(c) || /^(\d)\1+$/.test(c)) return false;
  for (const t of [9, 10]) {
    let s = 0;
    for (let i = 0; i < t; i++) s += Number(c[i]) * (t + 1 - i);
    const d = ((s * 10) % 11) % 10;
    if (d !== Number(c[t])) return false;
  }
  return true;
}

// Deixa a chave no formato que o Pix exige
function normalizarChave(chave) {
  let k = String(chave || '').trim();
  if (!k) return '';
  if (k.includes('@')) return k.toLowerCase(); // e-mail
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(k)) return k.toLowerCase(); // aleatória
  const d = k.replace(/\D/g, '');
  if (k.startsWith('+')) return '+' + d; // telefone já com +55
  if (d.length === 14) return d; // CNPJ
  if (d.length === 11 && cpfValido(d)) return d; // CPF
  if (d.length === 10 || d.length === 11) return '+55' + d; // telefone com DDD
  if (d.length === 13 && d.startsWith('55')) return '+' + d; // 55 + DDD + número
  return k;
}

const campo = (id, valor) => id + String(valor.length).padStart(2, '0') + valor;

function crc16(txt) {
  let crc = 0xffff;
  for (let i = 0; i < txt.length; i++) {
    crc ^= txt.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function gerarCopiaCola({ chave, nome, cidade, valor, txid }) {
  const k = normalizarChave(chave);
  if (!k) return null;
  const conta = campo('00', 'br.gov.bcb.pix') + campo('01', k);
  let p = campo('00', '01') +
    campo('26', conta) +
    campo('52', '0000') +
    campo('53', '986') +
    (Number(valor) > 0 ? campo('54', Number(valor).toFixed(2)) : '') +
    campo('58', 'BR') +
    campo('59', limpar(nome, 25) || 'RECEBEDOR') +
    campo('60', limpar(cidade, 15) || 'BRASIL') +
    campo('62', campo('05', (limpar(txid, 25).replace(/ /g, '')) || '***')) +
    '6304';
  return p + crc16(p);
}

module.exports = { gerarCopiaCola, normalizarChave };
