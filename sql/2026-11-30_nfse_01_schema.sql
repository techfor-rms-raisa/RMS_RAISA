-- ═══════════════════════════════════════════════════════════════════════════
-- MÓDULO FINANCEIRO › NFS-e Nacional — Migration 01 (schema inicial / spike)
-- Data: 30/11/2026
-- Autor: Messias + Claude DBA
--
-- Tradução do SQLite do "NFS-e Downloader" (storage.py) para Postgres/Supabase,
-- acrescida de custódia de certificado A1 e trilha de auditoria.
--
-- COMO EXECUTAR (Supabase SQL Editor — Preview PRIMEIRO):
--   Ctrl+A antes de Run (o editor executa só o texto selecionado).
--   Rodar o bloco de DIAGNÓSTICO antes e ler o NOTICE sobre app_users.
--   Depois rodar o SEED do ambiente (02_seed_preview ou 02_seed_producao).
--
-- MODELO DE SEGURANÇA (decisão Messias 30/11/2026):
--   • .pfx armazenado CIFRADO (AES-256-GCM, chave mestra NFSE_MASTER_KEY no Vercel).
--   • A SENHA do certificado NÃO é armazenada: digitada por sessão no frontend.
--   • RLS ativo; nenhuma policy para anon → só o backend (service role) lê.
--   • Sem token de sessão nesta fase (Admins = sócios; 1 usuário Financeiro).
-- ═══════════════════════════════════════════════════════════════════════════

-- ───────────────────────────────────────────────────────────────────────────
-- 0. DIAGNÓSTICO — existe CHECK constraint em app_users.tipo_usuario?
--    Se o NOTICE mostrar uma constraint listando os perfis, ela precisa ser
--    recriada incluindo 'Financeiro' (bloco 1). Se não mostrar nada, o bloco 1
--    não faz nada e segue.
-- ───────────────────────────────────────────────────────────────────────────
DO $$
DECLARE c record; achou boolean := false;
BEGIN
  FOR c IN
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'public.app_users'::regclass AND contype = 'c'
  LOOP
    achou := true;
    RAISE NOTICE 'CHECK em app_users: % → %', c.conname, c.def;
  END LOOP;
  IF NOT achou THEN
    RAISE NOTICE 'app_users: nenhuma CHECK constraint — perfil Financeiro pode ser usado sem alteração.';
  END IF;
END $$;

-- ───────────────────────────────────────────────────────────────────────────
-- 1. PERFIL 'Financeiro' — recria a CHECK de tipo_usuario (se existir) com o
--    novo valor. Detecta a constraint pelo texto (contém 'tipo_usuario').
-- ───────────────────────────────────────────────────────────────────────────
DO $$
DECLARE c record; nova_def text;
BEGIN
  FOR c IN
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'public.app_users'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%tipo_usuario%'
      AND pg_get_constraintdef(oid) NOT ILIKE '%Financeiro%'
  LOOP
    -- insere 'Financeiro' logo após o primeiro "ARRAY[" da definição
    nova_def := regexp_replace(c.def, 'ARRAY\[', 'ARRAY[''Financeiro''::text, ', 1);
    EXECUTE format('ALTER TABLE public.app_users DROP CONSTRAINT %I', c.conname);
    EXECUTE format('ALTER TABLE public.app_users ADD CONSTRAINT %I %s', c.conname, nova_def);
    RAISE NOTICE 'Constraint % recriada com Financeiro: %', c.conname, nova_def;
  END LOOP;
END $$;

-- ───────────────────────────────────────────────────────────────────────────
-- 2. EMPRESAS + CERTIFICADO (custódia cifrada)
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.nfse_empresas (
  id                   text PRIMARY KEY,                       -- 'techfor', 'techcob'
  nome                 text NOT NULL,
  cnpj                 text NOT NULL,                          -- 14 dígitos, sem máscara
  ambiente             text NOT NULL DEFAULT 'producao'
                       CHECK (ambiente IN ('producao', 'producao_restrita')),
  ativo                boolean NOT NULL DEFAULT true,

  -- Certificado A1 cifrado (AES-256-GCM). NULL = não cadastrado.
  pfx_cifrado          text,                                   -- base64 do ciphertext
  pfx_iv               text,                                   -- base64 (12 bytes)
  pfx_tag              text,                                   -- base64 (16 bytes)
  cert_subject         text,
  cert_emissor         text,
  cert_cnpj            text,                                   -- extraído do CN do e-CNPJ
  cert_valido_ate      timestamptz,
  cert_cadastrado_em   timestamptz,
  cert_cadastrado_por  integer REFERENCES public.app_users(id),

  -- Cursor de sincronização (regra: XML gravado ANTES de avançar o NSU)
  ultimo_nsu           bigint NOT NULL DEFAULT 0,
  ultima_sincronizacao timestamptz,
  ultimo_teste_em      timestamptz,
  ultimo_teste_ok      boolean,

  criado_em            timestamptz NOT NULL DEFAULT now(),
  atualizado_em        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.nfse_empresas IS
  'Empresas do grupo com certificado A1 para o ADN (NFS-e Nacional). pfx cifrado; senha nunca armazenada.';

-- ───────────────────────────────────────────────────────────────────────────
-- 3. DOCUMENTOS (NFS-e) — espelho de storage.py › documentos
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.nfse_documentos (
  id                 bigserial PRIMARY KEY,
  empresa_id         text NOT NULL REFERENCES public.nfse_empresas(id),
  chave_acesso       text NOT NULL,
  nsu                bigint NOT NULL,
  tipo               text NOT NULL,                            -- NFSE | EVENTO | OUTRO
  papel              text,                                     -- EMITIDA | TOMADA | INTERMEDIARIA | OUTRO
  numero             text,
  dh_emissao         timestamptz,
  dh_processamento   timestamptz,
  competencia        text,                                     -- AAAA-MM
  prestador_doc      text,  prestador_nome text,
  tomador_doc        text,  tomador_nome   text,
  municipio          text,  codigo_servico text,  descricao text,
  valor_servico      numeric(15,2), valor_liquido numeric(15,2), valor_iss numeric(15,2),
  iss_retido         boolean NOT NULL DEFAULT false,
  ret_irrf           numeric(15,2), ret_inss numeric(15,2), ret_csll numeric(15,2),
  ret_pis            numeric(15,2), ret_cofins numeric(15,2), total_retido numeric(15,2),
  cancelada          boolean NOT NULL DEFAULT false,
  padrao_nacional    boolean NOT NULL DEFAULT true,
  xml_path           text NOT NULL,                            -- caminho no bucket 'nfse-xml'
  recebido_em        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (empresa_id, chave_acesso, tipo, nsu)
);
CREATE INDEX IF NOT EXISTS ix_nfse_docs_emp_comp ON public.nfse_documentos (empresa_id, competencia);
CREATE INDEX IF NOT EXISTS ix_nfse_docs_emp_papel ON public.nfse_documentos (empresa_id, papel);

-- ───────────────────────────────────────────────────────────────────────────
-- 4. EVENTOS — espelho de storage.py › eventos
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.nfse_eventos (
  id           bigserial PRIMARY KEY,
  empresa_id   text NOT NULL REFERENCES public.nfse_empresas(id),
  chave_nfse   text NOT NULL,
  nsu          bigint NOT NULL,
  tipo_evento  text, descricao text, dh_evento timestamptz,
  cancelamento boolean NOT NULL DEFAULT false,
  xml_path     text NOT NULL,
  recebido_em  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (empresa_id, chave_nfse, nsu)
);
CREATE INDEX IF NOT EXISTS ix_nfse_eventos_chave ON public.nfse_eventos (empresa_id, chave_nfse);

-- ───────────────────────────────────────────────────────────────────────────
-- 5. LOG DE SINCRONIZAÇÃO — espelho de storage.py › log_sincronizacao
--    (serverless: um job pode ter N invocações; cada uma é uma linha-filha
--    via job_id para a barra de progresso)
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.nfse_sync_log (
  id           bigserial PRIMARY KEY,
  job_id       text NOT NULL,
  empresa_id   text NOT NULL REFERENCES public.nfse_empresas(id),
  user_id      integer REFERENCES public.app_users(id),
  inicio       timestamptz NOT NULL DEFAULT now(),
  fim          timestamptz,
  nsu_inicial  bigint, nsu_final bigint,
  novos_docs   integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'EXECUTANDO',             -- EXECUTANDO | CONCLUIDO | PARCIAL | CANCELADO | ERRO
  mensagem     text
);
CREATE INDEX IF NOT EXISTS ix_nfse_sync_job ON public.nfse_sync_log (job_id);

-- ───────────────────────────────────────────────────────────────────────────
-- 6. AUDITORIA — quem fez o quê (LGPD / desligamento de usuário)
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.nfse_auditoria (
  id          bigserial PRIMARY KEY,
  user_id     integer REFERENCES public.app_users(id),
  empresa_id  text,
  acao        text NOT NULL,   -- CADASTRAR_CERT | REMOVER_CERT | CONECTAR | CONECTAR_FALHA | SINCRONIZAR | DOWNLOAD_XML | EXPORT_ZIP | EXPORT_XLSX
  detalhes    jsonb,
  ip          text,
  criado_em   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_nfse_audit_user ON public.nfse_auditoria (user_id, criado_em DESC);

-- ───────────────────────────────────────────────────────────────────────────
-- 7. RLS — ativo em tudo, sem policy para anon/authenticated.
--    O backend usa SERVICE_ROLE_KEY (bypassa RLS). Resultado: o frontend
--    NÃO consegue ler nfse_* direto pelo supabase-js (nem o pfx).
-- ───────────────────────────────────────────────────────────────────────────
ALTER TABLE public.nfse_empresas   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nfse_documentos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nfse_eventos    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nfse_sync_log   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nfse_auditoria  ENABLE ROW LEVEL SECURITY;

-- ───────────────────────────────────────────────────────────────────────────
-- 8. SEED das empresas — NÃO está neste arquivo (separado por ambiente):
--    Preview  → sql/2026-11-30_nfse_02_seed_preview.sql   (CNPJ de testes)
--    Produção → sql/2026-11-30_nfse_02_seed_producao.sql  (TECHFOR + TECHCOB)
--    Rodar o seed logo DEPOIS deste schema, no banco correspondente.
-- ───────────────────────────────────────────────────────────────────────────

-- ───────────────────────────────────────────────────────────────────────────
-- 9. BUCKET para os XMLs (privado). Pode ser criado também pelo painel:
--    Storage › New bucket › nome 'nfse-xml' › Public: OFF
-- ───────────────────────────────────────────────────────────────────────────
INSERT INTO storage.buckets (id, name, public)
VALUES ('nfse-xml', 'nfse-xml', false)
ON CONFLICT (id) DO NOTHING;

NOTIFY pgrst, 'reload schema';

-- ───────────────────────────────────────────────────────────────────────────
-- CONFERÊNCIA
-- ───────────────────────────────────────────────────────────────────────────
-- SELECT id, nome, cnpj, ambiente, pfx_cifrado IS NOT NULL AS tem_cert FROM public.nfse_empresas;
-- SELECT tablename, rowsecurity FROM pg_tables WHERE tablename LIKE 'nfse_%';
