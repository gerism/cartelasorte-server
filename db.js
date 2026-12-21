// db.js - conexão e criação das tabelas (um servidor para todos os ADMs)
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
const pool = new Pool({
  connectionString: url,
  ssl: url && !/localhost|127\.0\.0\.1|\/tmp|railway\.internal/.test(url) ? { rejectUnauthorized: false } : false,
});

const q = (text, params) => pool.query(text, params);

async function initDb() {
  await q(`
    -- cada ADM (comprador) é uma conta
    CREATE TABLE IF NOT EXISTS contas (
      id SERIAL PRIMARY KEY,
      usuario TEXT NOT NULL UNIQUE,      -- também é o link do jogo: /usuario
      senha_hash TEXT NOT NULL,
      token TEXT UNIQUE,
      config JSONB DEFAULT '{}'::jsonb,
      criado_em TIMESTAMPTZ DEFAULT now(),
      pago_ate TIMESTAMPTZ,
      bloqueado BOOLEAN DEFAULT false,
      visto_em TIMESTAMPTZ DEFAULT now()
    );

    -- valores do dono do sistema (mensalidade, dias de teste...)
    CREATE TABLE IF NOT EXISTS sistema (chave TEXT PRIMARY KEY, valor JSONB);

    CREATE TABLE IF NOT EXISTS pagamentos_licenca (
      id TEXT PRIMARY KEY,
      conta_id INT NOT NULL REFERENCES contas(id) ON DELETE CASCADE,
      valor NUMERIC(10,2),
      status TEXT DEFAULT 'pendente',
      criado_em TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS midias (
      id SERIAL PRIMARY KEY,
      conta_id INT,
      mime TEXT NOT NULL,
      dados BYTEA NOT NULL,
      criado_em TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS jogadores (
      id SERIAL PRIMARY KEY,
      conta_id INT,
      nome TEXT NOT NULL,
      cpf TEXT NOT NULL,
      telefone TEXT NOT NULL,
      email TEXT NOT NULL,
      cidade TEXT,
      token TEXT UNIQUE,
      criado_em TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS sorteios (
      id SERIAL PRIMARY KEY,
      conta_id INT,
      titulo TEXT NOT NULL,
      data_hora TIMESTAMPTZ NOT NULL,
      valor_cartela NUMERIC(10,2) NOT NULL,
      youtube_link TEXT DEFAULT '',
      -- rascunho | aberto | encerrado | ao_vivo | finalizado | cancelado
      status TEXT NOT NULL DEFAULT 'rascunho',
      criado_em TIMESTAMPTZ DEFAULT now(),
      finalizado_em TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS premios (
      id SERIAL PRIMARY KEY,
      sorteio_id INT NOT NULL REFERENCES sorteios(id) ON DELETE CASCADE,
      ordem INT NOT NULL,
      descricao TEXT NOT NULL,
      valor NUMERIC(10,2),
      imagem_id INT,
      ganhador_cartela_id INT,
      numero_sorteado TEXT,
      ganho_em TIMESTAMPTZ,
      entregue BOOLEAN DEFAULT false,
      entregue_em TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS compras (
      id SERIAL PRIMARY KEY,
      conta_id INT,
      sorteio_id INT NOT NULL REFERENCES sorteios(id) ON DELETE CASCADE,
      jogador_id INT NOT NULL REFERENCES jogadores(id),
      qtd INT NOT NULL,
      valor NUMERIC(10,2) NOT NULL,
      -- pendente | pago | expirado | cancelado | pago_atrasado
      status TEXT NOT NULL DEFAULT 'pendente',
      modo TEXT NOT NULL,
      gateway TEXT,
      pagamento_id TEXT,
      pix_copia_cola TEXT,
      pix_qr TEXT,
      avisou_pago BOOLEAN DEFAULT false,
      expira_em TIMESTAMPTZ NOT NULL,
      criado_em TIMESTAMPTZ DEFAULT now(),
      pago_em TIMESTAMPTZ,
      obs TEXT
    );

    CREATE TABLE IF NOT EXISTS cartelas (
      id SERIAL PRIMARY KEY,
      compra_id INT NOT NULL REFERENCES compras(id) ON DELETE CASCADE,
      sorteio_id INT NOT NULL REFERENCES sorteios(id) ON DELETE CASCADE,
      jogador_id INT NOT NULL REFERENCES jogadores(id),
      numeros TEXT[] NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cartela_numeros (
      sorteio_id INT NOT NULL,
      numero CHAR(4) NOT NULL,
      cartela_id INT NOT NULL REFERENCES cartelas(id) ON DELETE CASCADE,
      PRIMARY KEY (sorteio_id, numero)
    );

    CREATE TABLE IF NOT EXISTS sorteados (
      id SERIAL PRIMARY KEY,
      sorteio_id INT NOT NULL REFERENCES sorteios(id) ON DELETE CASCADE,
      numero CHAR(4) NOT NULL,
      resultado TEXT NOT NULL,
      cartela_id INT,
      premio_id INT,
      criado_em TIMESTAMPTZ DEFAULT now()
    );

    -- bancos criados pela versão anterior (um servidor por comprador)
    ALTER TABLE midias ADD COLUMN IF NOT EXISTS conta_id INT;
    ALTER TABLE jogadores ADD COLUMN IF NOT EXISTS conta_id INT;
    ALTER TABLE sorteios ADD COLUMN IF NOT EXISTS conta_id INT;
    ALTER TABLE compras ADD COLUMN IF NOT EXISTS conta_id INT;
    ALTER TABLE jogadores DROP CONSTRAINT IF EXISTS jogadores_cpf_key;
    ALTER TABLE sorteios ADD COLUMN IF NOT EXISTS video_link TEXT DEFAULT '';
    ALTER TABLE jogadores ADD COLUMN IF NOT EXISTS foto_id INT;
    -- prêmios acumulados (sorteio sem ganhador passa para o próximo)
    ALTER TABLE premios ADD COLUMN IF NOT EXISTS acumulado BOOLEAN DEFAULT false;        -- não saiu: foi para o próximo jogo
    ALTER TABLE premios ADD COLUMN IF NOT EXISTS valor_acumulado NUMERIC(10,2) DEFAULT 0;  -- parte do valor que veio acumulada
    ALTER TABLE premios ADD COLUMN IF NOT EXISTS veio_acumulado BOOLEAN DEFAULT false;   -- prêmio extra que veio de outro jogo
    ALTER TABLE premios ADD COLUMN IF NOT EXISTS tipo TEXT;   -- dinheiro | objeto
    UPDATE premios SET tipo = CASE WHEN valor IS NOT NULL AND (descricao ILIKE '%reais%' OR descricao ILIKE '%r$%' OR descricao ILIKE '%dinheiro%') THEN 'dinheiro' ELSE 'objeto' END WHERE tipo IS NULL;
    CREATE TABLE IF NOT EXISTS acumulados (
      id SERIAL PRIMARY KEY,
      conta_id INT NOT NULL,
      premio_id INT,                 -- prêmio que não saiu
      sorteio_origem INT,
      descricao TEXT NOT NULL,
      valor NUMERIC(10,2),
      tipo TEXT DEFAULT 'objeto',
      usado_em INT,                  -- sorteio que recebeu o acumulado
      criado_em TIMESTAMPTZ DEFAULT now()
    );

    ALTER TABLE acumulados ADD COLUMN IF NOT EXISTS tipo TEXT DEFAULT 'objeto';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_jogador_conta_cpf ON jogadores(conta_id, cpf);
    CREATE INDEX IF NOT EXISTS idx_sorteios_conta ON sorteios(conta_id);
    CREATE INDEX IF NOT EXISTS idx_compras_status ON compras(status);
    CREATE INDEX IF NOT EXISTS idx_compras_jogador ON compras(jogador_id);
    CREATE INDEX IF NOT EXISTS idx_compras_conta ON compras(conta_id);
    CREATE INDEX IF NOT EXISTS idx_cartelas_compra ON cartelas(compra_id);
    CREATE INDEX IF NOT EXISTS idx_sorteados_sorteio ON sorteados(sorteio_id);
  `);
}

module.exports = { pool, q, initDb };
