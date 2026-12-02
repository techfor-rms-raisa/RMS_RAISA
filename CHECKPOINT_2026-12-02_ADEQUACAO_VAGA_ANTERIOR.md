# CHECKPOINT 02/12/2026 — Análise de Adequação exibindo resultado da vaga anterior

**Sessão:** 02/12/2026, 09:29–09:46 (quarta-feira)
**Participantes:** Messias (PO) + Claude (DEV / Riscos)
**Branches:** `preview` (`7a52f86`, 09:41) → `main` (merge `db2e095`, 09:45). **Promovido para Produção.**
**Tema de origem:** suspeita de que, ao pedir uma Análise de CV contra uma Vaga, o app estivesse lendo o perfil da **vaga anterior**.
**Status final:** Messias confirmou "resolvido" às 09:46.

---

## 1. Diagnóstico

Fontes verificadas: repositório `techfor-rms-raisa/RMS_RAISA` (commit `d07a96a`, 02/12) e os 2 arquivos da pasta local, idênticos ao repositório exceto pelo CRLF.

### O que estava correto (hipótese descartada)

A IA **nunca recebeu a vaga errada**:

| Ponto verificado | Resultado |
|---|---|
| Payload: `AnaliseRisco.tsx` → `montarVagaAnalise(vagaSelecionada)`; `DetalhesCandidaturaModal.tsx` → `montarVagaAnalise(vaga)` | Lido no momento do clique, sem closure obsoleto |
| Backend `api/analise-adequacao-perfil.ts` | Sem estado entre requisições. O único estado de módulo é o client Gemini (`_aiInstance`) |
| `analiseAdequacaoService.ts` | Sem cache em memória |
| Cache no banco (`analise_adequacao`) | Todas as leituras filtram por `vaga_id` ou por `candidatura_id` |
| Modal de Candidaturas | `Candidaturas.tsx` zera `candidaturaSelecionada` ao fechar, o modal desmonta e o estado é descartado |

### Onde o sintoma nascia

| # | Local | Problema | Efeito |
|---|---|---|---|
| 1 | `AnaliseRisco.tsx`, `onChange` do select de Vaga e de Cliente | Só trocava `vagaSelecionada`; `analiseAdequacao`, `analiseDoCache`, `salvouBanco` e `dadosParaSalvarManual` permaneciam | **Causa principal.** O card mostrava "Vaga selecionada: B" e o painel exibia score, gaps e perguntas da vaga A. O resultado não trazia a vaga, então não havia como perceber |
| 2 | `AnaliseRisco.tsx`, selects habilitados durante a análise | Condição de corrida | Ao trocar a vaga durante os 20 a 40 s de análise, a resposta da vaga A aparecia sob o rótulo B |
| 3 | `AnaliseRisco.tsx`, `handleSalvarManual` ("Salvar mesmo assim", score < 40%) | Gravava em `analise_adequacao` com o `vagaSelecionada.id` **do momento do clique** | **Risco de dado contaminado.** Com a sequência analisar A → trocar para B → "Salvar mesmo assim", a análise de A era gravada com `vaga_id` de B (chave `pessoa_id + vaga_id`). Ver P1 |
| 4 | `useAnaliseAdequacao.ts`, `carregarAnalise` | Retornava `null` sem `setAnalise(null)` | Latente: o estado ficava retido se o hook fosse reaproveitado com o componente montado |

---

## 2. Entrega

**Commit `7a52f86`:** `fix(adequacao): resultado sempre coerente com a vaga selecionada - limpa ao trocar vaga, bloqueia troca durante analise, exibe vaga no cabecalho; hook zera estado quando nao ha analise`. Merge em `main`: **`db2e095`**.

2 arquivos, +52 / −2. Backend não alterado. Sem migration SQL.

| Arquivo | Versão | Mudança |
|---|---|---|
| `src/components/raisa/AnaliseRisco.tsx` | 5.2 → **5.3** | Novo helper `limparResultadoAdequacao()` (zera o resultado e mantém o CV). Chamado ao trocar Cliente e ao trocar Vaga (neste caso só se o id mudou). Os dois selects ficam `disabled` durante `isAnalisandoAdequacao \|\| isAnalisando`. `AnaliseAdequacaoResultado` ganha `vaga_id` e `vaga_titulo`, preenchidos no caminho do cache e no da IA. Corrige os itens 1, 2 e 3 |
| `src/hooks/supabase/useAnaliseAdequacao.ts` | 1.1 → **1.2** | `carregarAnalise` faz `setAnalise(null)` quando não encontra linha, quando o CONF-01 descarta a linha e em erro. Corrige o item 4 |

**Única mudança visual (Regra 9, aprovada na sessão):** linha "Análise para: *título da vaga*" com ícone Briefcase no topo do card de score.

### Verificação técnica
- `vite build` OK.
- `tsc --noEmit`, antes × depois normalizado: nenhum erro novo. A única diferença foram +4 ocorrências de TS7026, ruído pré-existente de JSX nos 4 elementos adicionados.
- Gravação direta na pasta local, com trava de `mtime` e CRLF preservado.

### Promoção
`checkout preview → pull → fetch → log origin/main..preview → checkout main → pull → merge preview --no-edit → Select-String → push → checkout preview`. O merge `db2e095` levou somente o `7a52f86`.

---

## 3. Decisões (Messias)

| # | Decisão | Hora |
|---|---|---|
| D1 | Aprovado o diagnóstico e a correção proposta, incluindo a linha "Análise para:" no cabeçalho | 09:34 |
| D2 | Claude autorizado a ler e gravar direto na pasta local (`...\PROJETO RMS_RAISA\RMS_RAISA`) | 09:34 |
| D3 | Promover para Produção no mesmo dia | 09:42 |

---

## 4. Comportamento esperado a partir de agora

- Trocar a vaga ou o cliente limpa o painel de resultado. O CV carregado permanece.
- Durante a análise, Cliente e Vaga ficam bloqueados.
- Todo resultado de adequação mostra para qual vaga foi gerado, inclusive quando vem do cache.
- "Salvar mesmo assim" só fica disponível para a vaga efetivamente analisada.

---

## 5. Pendências priorizadas

| Prior. | Item | Resp. | Quando |
|---|---|---|---|
| **P1** | **Verificar contaminação histórica** (item 3): linhas de `analise_adequacao` gravadas com a vaga errada antes da v5.3. Rodar o SQL abaixo em Produção e em Preview. Se houver linhas, decidir com Claude entre apagar e deixar reanalisar. O DELETE só será escrito depois do diagnóstico | Messias roda / decisão conjunta | próxima sessão |
| **P2** | `EntrevistaTecnicaInteligente.tsx` usa `.limit(1).single()` em `analise_adequacao`; o hook já trocou esse padrão por `limit(1)` + `[0]` (fix 25/02). Alinhar | Claude | oportunidade |
| — | Pendências de checkpoints anteriores seguem nos respectivos documentos | — | — |

### SQL de diagnóstico (P1): somente leitura
```sql
-- Análises cuja vaga gravada difere da vaga para a qual a IA respondeu.
-- (resultado_completo.vaga_titulo vem do backend = vaga.titulo enviada no prompt)
SELECT aa.id,
       aa.created_at,
       aa.pessoa_id,
       aa.candidatura_id,
       aa.vaga_id,
       v.titulo                               AS vaga_gravada,
       aa.resultado_completo->>'vaga_titulo'  AS vaga_analisada,
       aa.score_geral
FROM analise_adequacao aa
JOIN vagas v ON v.id = aa.vaga_id
WHERE aa.resultado_completo->>'vaga_titulo' IS NOT NULL   -- funciona para json e jsonb
  AND lower(trim(aa.resultado_completo->>'vaga_titulo')) <> lower(trim(v.titulo))
ORDER BY aa.created_at DESC;
```
*Ressalva:* se o título de uma vaga foi editado depois da análise, ela também aparece nesta lista. Nesse caso é falso positivo e precisa ser conferido caso a caso.

---

## 6. Lições da sessão

- **Sintoma de "IA leu o dado errado" pode ser apenas de exibição.** Antes de mexer em prompt ou backend, confirme o que foi efetivamente enviado (payload e log `🔍 [Gemini] Iniciando análise...: <nome> × <vaga>`) e o que foi gravado (`vaga_id` × `resultado_completo->>'vaga_titulo'`).
- **Todo resultado derivado de uma seleção deve ser invalidado quando a seleção muda.** A troca de arquivo já limpava o resultado; a troca de vaga não. Toda entrada da análise precisa da mesma regra.
- **Resultado na tela deve dizer a que se refere.** Guardar a chave (`vaga_id`/`vaga_titulo`) junto do resultado torna o erro visível e protege as ações seguintes, como o salvamento manual.
- **Bug de estado na tela pode virar bug de dado.** O salvamento manual transformava a inconsistência visual em linha gravada com a vaga errada, daí a P1.

---

## 7. Frase de retomada

> "Claude, retomar a partir do CHECKPOINT_2026-12-02_ADEQUACAO_VAGA_ANTERIOR: rodei o SQL de contaminação em `analise_adequacao` (P1). Produção: [colar resultado]. Preview: [colar resultado]."
