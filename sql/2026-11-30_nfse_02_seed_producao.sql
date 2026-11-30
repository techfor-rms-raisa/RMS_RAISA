-- ═══════════════════════════════════════════════════════════════════════════
-- MÓDULO FINANCEIRO › NFS-e Nacional — Seed 02 — AMBIENTE PRODUÇÃO
-- Banco: Supabase Produção (wuejqxijjjdvwighjiiaj)
-- Data: 30/11/2026 — Messias + Claude DBA
--
-- Pré-requisito: sql/2026-11-30_nfse_01_schema.sql já executado neste banco.
-- Idempotente: pode rodar mais de uma vez (ON CONFLICT atualiza nome/cnpj/ambiente,
-- preserva certificado e cursor NSU).
--
-- ⚠ CONFIRMAR O PAREAMENTO nome × CNPJ antes de rodar. Os dois CNPJs foram
--   informados por Messias em 30/11/2026 sem indicar qual é de qual empresa;
--   a ordem abaixo é a ordem em que foram informados. Se estiver invertido,
--   troque os dois valores de cnpj. O cadastro do certificado valida a raiz
--   do CNPJ do e-CNPJ contra esta tabela, então um pareamento errado é
--   recusado na tela (não grava nada errado), mas evita retrabalho acertar aqui.
-- ═══════════════════════════════════════════════════════════════════════════

INSERT INTO public.nfse_empresas (id, nome, cnpj, ambiente, ativo) VALUES
  ('techfor', 'TECHFOR TI',  '07986975000180', 'producao', true),
  ('techcob', 'TECHCOB BPO', '17093711000150', 'producao', true)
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
