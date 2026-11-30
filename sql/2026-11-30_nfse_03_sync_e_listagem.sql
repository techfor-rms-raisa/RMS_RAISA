-- ═══════════════════════════════════════════════════════════════════════════
-- MÓDULO FINANCEIRO › NFS-e Nacional — Migration 03 (v2: sincronização + listagem)
-- Data: 30/11/2026
-- Autor: Messias + Claude DBA
--
-- O QUE FAZ
--   1. nfse_empresas ganha sync_job_id + sync_lock_ate (trava de sincronização:
--      no serverless cada lote roda numa invocação diferente, então o "já existe
--      uma sincronização em andamento" do Python vira uma trava no banco).
--   2. RPCs atômicas da sincronização:
--        nfse_adquirir_lock_sync  — pega/renova a trava (e zera o cursor se pedido)
--        nfse_avancar_cursor      — GREATEST(ultimo_nsu, nsu) só se o job for o dono
--        nfse_liberar_lock_sync   — solta a trava ao concluir/cancelar
--   3. RPC nfse_listar_documentos — filtros + total + resumo + página em UM jsonb
--      (regra permanente: RETURNS jsonb fura o limite silencioso de 1000 linhas
--      do PostgREST; somatórios no Postgres, nunca pull-and-aggregate no Node).
--
-- PRÉ-REQUISITO: 2026-11-30_nfse_01_schema.sql já aplicado (está, nos 2 bancos).
--
-- COMO EXECUTAR (Supabase SQL Editor — Preview PRIMEIRO, depois Produção):
--   PASSO A: selecione SÓ o bloco 0 (SELECT) e rode → confira as colunas.
--   PASSO B: Ctrl+A e Run → o bloco 0-bis aborta tudo se faltar alguma coluna.
-- ═══════════════════════════════════════════════════════════════════════════

-- ───────────────────────────────────────────────────────────────────────────
-- 0. DIAGNÓSTICO (rodar sozinho primeiro) — colunas reais das tabelas nfse_*
-- ───────────────────────────────────────────────────────────────────────────
SELECT table_name, ordinal_position, column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('nfse_empresas', 'nfse_documentos', 'nfse_eventos', 'nfse_sync_log')
ORDER BY table_name, ordinal_position;

-- ───────────────────────────────────────────────────────────────────────────
-- 0-bis. GUARDA — aborta a migration se o schema 01 não estiver como esperado
-- ───────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  esperado text[] := ARRAY[
    'nfse_empresas.id', 'nfse_empresas.ultimo_nsu', 'nfse_empresas.ultima_sincronizacao', 'nfse_empresas.atualizado_em',
    'nfse_documentos.empresa_id', 'nfse_documentos.chave_acesso', 'nfse_documentos.nsu', 'nfse_documentos.tipo',
    'nfse_documentos.papel', 'nfse_documentos.numero', 'nfse_documentos.dh_emissao', 'nfse_documentos.dh_processamento',
    'nfse_documentos.competencia', 'nfse_documentos.prestador_doc', 'nfse_documentos.prestador_nome',
    'nfse_documentos.tomador_doc', 'nfse_documentos.tomador_nome', 'nfse_documentos.municipio',
    'nfse_documentos.codigo_servico', 'nfse_documentos.descricao', 'nfse_documentos.valor_servico',
    'nfse_documentos.valor_liquido', 'nfse_documentos.valor_iss', 'nfse_documentos.iss_retido',
    'nfse_documentos.ret_irrf', 'nfse_documentos.ret_inss', 'nfse_documentos.ret_csll', 'nfse_documentos.ret_pis',
    'nfse_documentos.ret_cofins', 'nfse_documentos.total_retido', 'nfse_documentos.cancelada',
    'nfse_documentos.padrao_nacional', 'nfse_documentos.xml_path', 'nfse_documentos.recebido_em',
    'nfse_eventos.chave_nfse', 'nfse_eventos.cancelamento', 'nfse_sync_log.job_id', 'nfse_sync_log.status'
  ];
  faltando text[];
BEGIN
  SELECT array_agg(e) INTO faltando
  FROM unnest(esperado) e
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.table_name || '.' || c.column_name = e
  );
  IF faltando IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 03 abortada — colunas ausentes: %', faltando;
  END IF;
  RAISE NOTICE 'Guarda OK: schema nfse 01 confere.';
END $$;

-- ───────────────────────────────────────────────────────────────────────────
-- 1. TRAVA DE SINCRONIZAÇÃO em nfse_empresas
-- ───────────────────────────────────────────────────────────────────────────
ALTER TABLE public.nfse_empresas
  ADD COLUMN IF NOT EXISTS sync_job_id   text,
  ADD COLUMN IF NOT EXISTS sync_lock_ate timestamptz;

COMMENT ON COLUMN public.nfse_empresas.sync_job_id IS
  'Job de sincronização dono da trava (NULL = livre). Renovado a cada lote.';
COMMENT ON COLUMN public.nfse_empresas.sync_lock_ate IS
  'Validade da trava. Expirada = livre (aba fechada no meio do job não trava para sempre).';

CREATE INDEX IF NOT EXISTS ix_nfse_sync_emp_inicio ON public.nfse_sync_log (empresa_id, inicio DESC);

-- ───────────────────────────────────────────────────────────────────────────
-- 2. RPC — adquirir/renovar a trava
-- ───────────────────────────────────────────────────────────────────────────
DROP FUNCTION IF EXISTS public.nfse_adquirir_lock_sync(text, text, integer, boolean);
CREATE OR REPLACE FUNCTION public.nfse_adquirir_lock_sync(
  p_empresa_id   text,
  p_job_id       text,
  p_ttl_segundos integer DEFAULT 150,
  p_zerar_cursor boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_nsu bigint;
  v_job text;
  v_ate timestamptz;
BEGIN
  UPDATE nfse_empresas
     SET sync_job_id   = p_job_id,
         sync_lock_ate = now() + make_interval(secs => GREATEST(30, LEAST(COALESCE(p_ttl_segundos, 150), 600))),
         ultimo_nsu    = CASE WHEN p_zerar_cursor THEN 0 ELSE ultimo_nsu END,
         atualizado_em = now()
   WHERE id = p_empresa_id
     AND (sync_lock_ate IS NULL OR sync_lock_ate < now() OR sync_job_id = p_job_id)
  RETURNING ultimo_nsu INTO v_nsu;

  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'ultimo_nsu', v_nsu);
  END IF;

  SELECT sync_job_id, sync_lock_ate INTO v_job, v_ate FROM nfse_empresas WHERE id = p_empresa_id;
  RETURN jsonb_build_object('ok', false, 'job_atual', v_job, 'lock_ate', v_ate);
END $$;

-- ───────────────────────────────────────────────────────────────────────────
-- 3. RPC — avançar o cursor (só o job dono da trava; nunca retrocede)
-- ───────────────────────────────────────────────────────────────────────────
DROP FUNCTION IF EXISTS public.nfse_avancar_cursor(text, text, bigint, integer);
CREATE OR REPLACE FUNCTION public.nfse_avancar_cursor(
  p_empresa_id   text,
  p_job_id       text,
  p_nsu          bigint,
  p_ttl_segundos integer DEFAULT 150
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  UPDATE nfse_empresas
     SET ultimo_nsu           = GREATEST(ultimo_nsu, p_nsu),
         ultima_sincronizacao = now(),
         sync_lock_ate        = now() + make_interval(secs => GREATEST(30, LEAST(COALESCE(p_ttl_segundos, 150), 600))),
         atualizado_em        = now()
   WHERE id = p_empresa_id
     AND sync_job_id = p_job_id;
  RETURN FOUND;
END $$;

-- ───────────────────────────────────────────────────────────────────────────
-- 4. RPC — liberar a trava (conclusão, erro ou cancelamento pelo usuário)
-- ───────────────────────────────────────────────────────────────────────────
DROP FUNCTION IF EXISTS public.nfse_liberar_lock_sync(text, text);
CREATE OR REPLACE FUNCTION public.nfse_liberar_lock_sync(
  p_empresa_id text,
  p_job_id     text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  UPDATE nfse_empresas
     SET sync_job_id = NULL,
         sync_lock_ate = NULL,
         ultima_sincronizacao = now(),
         atualizado_em = now()
   WHERE id = p_empresa_id
     AND sync_job_id = p_job_id;
  RETURN FOUND;
END $$;

-- ───────────────────────────────────────────────────────────────────────────
-- 5. RPC — listagem com filtros, total, resumo e página (um único jsonb)
--    p_papel:  EMITIDA | TOMADA | INTERMEDIARIA | OUTRO | NULL (todos)
--    p_status: ativa | cancelada | NULL (todas)
--    p_comp_de / p_comp_ate: 'AAAA-MM' (competência fiscal = dCompet)
--    p_busca: número, nomes, descrição, chave; dígitos também casam CNPJ/CPF
--    p_limite: 1..20000 (a tela usa 50; o export XLSX usa até 20000)
-- ───────────────────────────────────────────────────────────────────────────
DROP FUNCTION IF EXISTS public.nfse_listar_documentos(text, text, text, text, text, text, integer, integer);
CREATE OR REPLACE FUNCTION public.nfse_listar_documentos(
  p_empresa_id text,
  p_papel      text    DEFAULT NULL,
  p_status     text    DEFAULT NULL,
  p_comp_de    text    DEFAULT NULL,
  p_comp_ate   text    DEFAULT NULL,
  p_busca      text    DEFAULT NULL,
  p_limite     integer DEFAULT 50,
  p_offset     integer DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_busca  text := NULLIF(btrim(COALESCE(p_busca, '')), '');
  v_like   text;
  v_dig    text;
  v_limite integer := LEAST(GREATEST(COALESCE(p_limite, 50), 1), 20000);
  v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
  v_out    jsonb;
BEGIN
  IF v_busca IS NOT NULL THEN
    v_like := '%' || replace(replace(replace(v_busca, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    v_dig  := regexp_replace(v_busca, '\D', '', 'g');
  END IF;

  WITH base AS (
    SELECT d.*
    FROM nfse_documentos d
    WHERE d.empresa_id = p_empresa_id
      AND d.tipo = 'NFSE'
      AND (p_papel IS NULL OR d.papel = p_papel)
      AND (p_status IS NULL
           OR (p_status = 'cancelada' AND d.cancelada)
           OR (p_status = 'ativa' AND NOT d.cancelada))
      AND (p_comp_de  IS NULL OR d.competencia >= p_comp_de)
      AND (p_comp_ate IS NULL OR d.competencia <= p_comp_ate)
      AND (v_busca IS NULL
           OR d.numero ILIKE v_like
           OR d.prestador_nome ILIKE v_like
           OR d.tomador_nome ILIKE v_like
           OR d.descricao ILIKE v_like
           OR d.chave_acesso ILIKE v_like
           OR (length(v_dig) >= 3 AND (d.prestador_doc LIKE '%' || v_dig || '%'
                                    OR d.tomador_doc   LIKE '%' || v_dig || '%')))
  ),
  pagina AS (
    SELECT b.id, b.chave_acesso, b.nsu, b.papel, b.numero, b.dh_emissao, b.dh_processamento,
           b.competencia, b.prestador_doc, b.prestador_nome, b.tomador_doc, b.tomador_nome,
           b.municipio, b.codigo_servico, b.descricao, b.valor_servico, b.valor_liquido, b.valor_iss,
           b.iss_retido, b.ret_irrf, b.ret_inss, b.ret_csll, b.ret_pis, b.ret_cofins, b.total_retido,
           b.cancelada, b.padrao_nacional, b.recebido_em,
           COALESCE(b.dh_emissao, b.dh_processamento) AS _ord
    FROM base b
    ORDER BY COALESCE(b.dh_emissao, b.dh_processamento) DESC NULLS LAST, b.nsu DESC
    LIMIT v_limite OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM base),
    'resumo', (
      SELECT jsonb_build_object(
        'emitidas',       count(*) FILTER (WHERE papel = 'EMITIDA' AND NOT cancelada),
        'valor_emitidas', COALESCE(sum(valor_servico) FILTER (WHERE papel = 'EMITIDA' AND NOT cancelada), 0),
        'tomadas',        count(*) FILTER (WHERE papel = 'TOMADA' AND NOT cancelada),
        'valor_tomadas',  COALESCE(sum(valor_servico) FILTER (WHERE papel = 'TOMADA' AND NOT cancelada), 0),
        'canceladas',     count(*) FILTER (WHERE cancelada),
        'com_retencao',   count(*) FILTER (WHERE NOT cancelada AND COALESCE(total_retido, 0) > 0),
        'total_retido',   COALESCE(sum(total_retido) FILTER (WHERE NOT cancelada), 0),
        'primeira_competencia', min(competencia),
        'ultima_competencia',   max(competencia)
      ) FROM base
    ),
    'itens', COALESCE(
      (SELECT jsonb_agg(to_jsonb(p) - '_ord' ORDER BY p._ord DESC NULLS LAST, p.nsu DESC) FROM pagina p),
      '[]'::jsonb
    )
  ) INTO v_out;

  RETURN v_out;
END $$;

-- ───────────────────────────────────────────────────────────────────────────
-- 6. PERMISSÕES — só o backend (service_role) executa. O Supabase concede
--    EXECUTE a anon/authenticated por padrão em funções novas do schema public.
-- ───────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.nfse_adquirir_lock_sync(text, text, integer, boolean)               FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nfse_avancar_cursor(text, text, bigint, integer)                    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nfse_liberar_lock_sync(text, text)                                  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nfse_listar_documentos(text, text, text, text, text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_adquirir_lock_sync(text, text, integer, boolean)               TO service_role;
GRANT EXECUTE ON FUNCTION public.nfse_avancar_cursor(text, text, bigint, integer)                    TO service_role;
GRANT EXECUTE ON FUNCTION public.nfse_liberar_lock_sync(text, text)                                  TO service_role;
GRANT EXECUTE ON FUNCTION public.nfse_listar_documentos(text, text, text, text, text, text, integer, integer) TO service_role;

NOTIFY pgrst, 'reload schema';

-- ───────────────────────────────────────────────────────────────────────────
-- CONFERÊNCIA (rodar depois, selecionando cada linha)
-- ───────────────────────────────────────────────────────────────────────────
-- SELECT id, ultimo_nsu, sync_job_id, sync_lock_ate FROM public.nfse_empresas;
-- SELECT public.nfse_listar_documentos('teste');            -- Preview: {"total":0,...} antes da 1ª sincronização
-- SELECT proname, proacl FROM pg_proc WHERE proname LIKE 'nfse_%';
