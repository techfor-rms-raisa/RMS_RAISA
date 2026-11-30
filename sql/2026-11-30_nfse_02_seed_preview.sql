-- ═══════════════════════════════════════════════════════════════════════════
-- MÓDULO FINANCEIRO › NFS-e Nacional — Seed 02 — AMBIENTE PREVIEW
-- Banco: Supabase Preview (smuikbkjfuggtcmkurqh)
-- Data: 30/11/2026 — Messias + Claude DBA
--
-- Pré-requisito: sql/2026-11-30_nfse_01_schema.sql já executado neste banco.
-- Idempotente: pode rodar mais de uma vez (ON CONFLICT atualiza nome/cnpj/ambiente,
-- preserva certificado e cursor NSU).
--
-- ⚠ No Preview há UM CNPJ de testes. O cadastro do certificado (api/nfse.ts)
--   confere a RAIZ do CNPJ do e-CNPJ com a raiz abaixo (47463379): o .pfx
--   cadastrado aqui precisa ser o desse CNPJ.
-- ═══════════════════════════════════════════════════════════════════════════

INSERT INTO public.nfse_empresas (id, nome, cnpj, ambiente, ativo) VALUES
  ('teste', 'EMPRESA DE TESTES (Preview)', '47463379000130', 'producao', true)
ON CONFLICT (id) DO UPDATE
  SET nome = EXCLUDED.nome,
      cnpj = EXCLUDED.cnpj,
      ambiente = EXCLUDED.ambiente,
      ativo = EXCLUDED.ativo,
      atualizado_em = now();

-- Conferência
SELECT id, nome, cnpj, ambiente, ativo, pfx_cifrado IS NOT NULL AS tem_cert, ultimo_nsu
FROM public.nfse_empresas
ORDER BY nome;
