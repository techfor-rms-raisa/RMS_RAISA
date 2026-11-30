# CHECKPOINT 2026-11-30 — Módulo FINANCEIRO › NFS-e Nacional v2

**Sessão:** 30/11/2026, 15:16–16:30 (America/Sao_Paulo) — continuação do `CHECKPOINT_2026-11-30_NFSE_SPIKE_ADN.md`
**Branch:** `preview` — 2 commits: `c0379737` (backend v2) e `cfb5c959` (tela v2). **Não promovido para `main`.**
**Resultado:** v2 completa e **validada com dados reais no Preview** (perfil Administrador): conectar → sincronizar → listar → XML → ZIP → XLSX.

---

## 1. Decisões de Messias (30/11/2026)

- Mockup `mockup_nfse_v2.html` **aprovado**, com o acréscimo: **marcar as NFs para download** (caixa por nota, cabeçalho marca a página, "marcar todas do filtro", marcações persistem entre páginas, ZIP só das marcadas).
- Migration 03 roda em Produção **só na promoção** (não antes).
- **Antes de promover:** criar/testar o perfil **Financeiro** no Preview (Administrador já validado).

## 2. Decisões técnicas (Claude — revisáveis)

| # | Decisão | Motivo |
|---|---|---|
| 1 | Cancelamento só pelos eventos oficiais **101101, 105102, 105104, 305101** | O Python marcava cancelada com 101103 (solicitação de análise) e 105105 (cancelamento **indeferido**) e não via 305101. Fonte: Anexo II — Eventos (gov.br/nfse). |
| 2 | **Competência = `dCompet`** (mês fiscal da DPS), fallback dhEmi → dhProc | O Python usava dhProc (mês de chegada no ADN). |
| 3 | Papel EMITIDA/TOMADA pelo **CNPJ raiz** (8 dígitos) | Consulta do ADN é `CnpjBase`; notas de filial viravam "intermediária". |
| 4 | ZIP/XLSX gravados no bucket `nfse-xml/_exports/<user>/` + **URL assinada de 10 min**; limpeza > 24 h | Vercel corta resposta > 4,5 MB. |
| 5 | XLSX com SheetJS Community (sem cores) → colunas "Status" e "Com retenção?" | Estilos são recurso Pro. Alternativa: exceljs (+1 dependência). |
| 6 | Limites: ZIP 3.000 notas, XLSX 20.000 | Tempo da função / tamanho. |
| 7 | Sincronização serverless: cada chamada processa lotes por até **40 s**; frontend encadeia com o mesmo `job_id` enquanto `continuar=true` | maxDuration 120 s; progresso visível. |
| 8 | Trava por empresa no banco (`sync_job_id`/`sync_lock_ate`, TTL 150 s) | Duas abas/usuários não sincronizam a mesma empresa. |
| 9 | Frontend desiste após **5 chamadas seguidas sem lote novo** (ADN instável); "Conectar" desiste em **20 s** | ECONNRESET intermitente do ADN observado às 15:53. |

## 3. Entregas (todas no `preview`)

**Backend**
| Arquivo | Versão | Função |
|---|---|---|
| `lib/nfse/nfse-parser.ts` | 1.0 (novo) | Port do `nfse_parser.py` com fast-xml-parser (`parseTagValue:false` — chave/CNPJ como string) |
| `lib/nfse/nfse-sync.ts` | 1.1 (novo) | Invocação de sincronização: XML no bucket **antes** do cursor, eventos/cancelamentos nos dois sentidos, `nfse_sync_log`, erros do ADN na mensagem |
| `lib/nfse/nfse-export.ts` | 1.0 (novo) | XLSX (datas reais em horário de Brasília, moeda, autofiltro, aba Resumo), ZIP por competência, URLs assinadas |
| `lib/nfse/nfse-adn-client.ts` | 1.4 | v1.3 prazo por invocação (`AdnPrazoError`); v1.4 `testarConexao(prazo)` |
| `lib/nfse/nfse-persistencia.ts` | 1.2 | listarDocumentos (RPC), documentoPorChave, eventosDaNota, historicoSync, cancelarJobSync; card com `sync_em_andamento` e `ultima_execucao` |
| `api/nfse.ts` | 2.1 | + `listar_documentos`, `historico_sincronizacao`, `eventos_nota`, `sincronizar`, `cancelar_sincronizacao`, `baixar_xml`, `exportar_zip`, `exportar_xlsx`; maxDuration 120 |
| `sql/2026-11-30_nfse_03_sync_e_listagem.sql` | — | colunas `sync_job_id`/`sync_lock_ate`; RPCs `nfse_adquirir_lock_sync`, `nfse_avancar_cursor`, `nfse_liberar_lock_sync`, `nfse_listar_documentos` (jsonb); só `service_role` executa; guarda aborta se faltar coluna |

**Frontend** (`src/components/nfse/`)
| Arquivo | Versão |
|---|---|
| `NfsePage.tsx` | 2.0 — abas Empresas / Notas fiscais / Sincronizações; sincronização encadeada com progresso e Cancelar; titular pelo CN; erro ≠ lista vazia; rodapé do spike removido |
| `NfseNotasTab.tsx` | 1.0 — filtros, totais do filtro, marcação para download, XML/ZIP/XLSX, eventos por nota |
| `NfseSincronizacoesTab.tsx` | 1.0 — histórico agrupado por job |
| `NfseShared.ts` | 1.0 — tipos e formatação |

**Dependências:** `fast-xml-parser ^5.12.1`, `jszip ^3.10.2` (package.json + lock no mesmo commit).
**Mockup:** `mockup_nfse_v2.html` (raiz do repo).

## 4. Infra executada hoje
- Migration 03 aplicada no **Preview** (`smuikbkjfuggtcmkurqh`) — "Guarda OK". **Produção: pendente** (fazer na promoção).

## 5. Verificação
- 19 testes automatizados (parser com fixtures do `test_offline.py`; sincronização ponta a ponta com banco simulado; cliente ADN contra servidor HTTPS local com mTLS; XLSX e ZIP reabertos) + typecheck estrito front e back.
- Migration 03 executada em Postgres 16 local (idempotente; guarda testada).
- Tela montada em Chrome headless com backend simulado: 18 passos de clique OK.
- **Dados reais (Preview, 16:20–16:26):** sincronização NSU 0 → 9, 9 documentos (8 emitidas = R$ 111.412,77; 1 tomada = R$ 274,90 com R$ 10,04 retidos). XML da nº 3 conferido campo a campo com o parser; ZIP de 2 marcadas íntegro; XLSX conferido (datas, valores, CNPJ como texto, Resumo).

## 6. Erros e lições (registro honesto)
1. **Downloads caíram em pastas inesperadas** (novos em `Claude outputs\` solto; existentes ao lado do original com `-1`) → 2 tentativas de commit falharam (`pathspec did not match`). **Solução adotada:** bloco PowerShell que procura cada arquivo nos locais possíveis e só aceita o que tiver o **SHA256** da versão testada. Usar esse padrão nas próximas entregas.
2. **Deploy antes da migration 03** → `column nfse_empresas.sync_lock_ate does not exist` na tela. Reforço: SQL **sempre** antes do push; o Supabase SQL Editor não abre arquivo do repo — copiar o conteúdo no VS Code (Ctrl+A/Ctrl+C) e colar.
3. **ECONNRESET do ADN** (15:53, ~1 min) — transitório; 15:58 voltou. Gerou os prazos de 20 s (Conectar) e o limite de 5 chamadas sem progresso.
4. **Alarme falso do Claude sobre a numeração:** concluí que "Número" estava errado olhando só 6 de 9 linhas. O XML real provou o parser correto. **Lição de negócio:** a numeração **recomeçou em novembro** — set/out pelo sistema da Prefeitura (`ambGer=1`), nov pelo Emissor Nacional (`ambGer=2`). **O número da NFS-e não é único no tempo; o identificador é a chave de 50 dígitos.**
5. Teste de tela achou (antes da entrega) marcação agindo sobre a página anterior durante a carga → corrigido (rótulo usa a página que chegou; caixas desabilitadas durante a carga).
6. Paste multilinha no PowerShell embaralha a saída na tela (linhas "somem") — conferir pelo `git status`/hash, não pelo eco.

## 7. Fatos confirmados com dados reais
- `07.986.975/0001-80` = **TECH FOR PARTICIPAÇÕES & SISTEMAS EM TECNOLOGIA DA INFORMAÇÃO** (XML do governo) → pareamento TECHFOR confirmado; TECHCOB = `17.093.711/0001-50` (pela lista informada).
- Chave de acesso (50): cMun(7) + ambGer(1) + tpInsc(1) + inscrição(14) + **nNFSe(13)** + AAMM(4) + cNum(9) + DV(1).
- Itens NFSE do lote não trazem `TipoEvento`; `DataHoraGeracao` presente.

## 8. Pendências — próxima sessão (ordem)
1. **Perfil Financeiro (Preview):** criar usuário com `tipo_usuario = 'Financeiro'` e testar: seção FINANCEIRO no menu; acesso às 3 abas; Conectar/Sincronizar; XML/ZIP/XLSX; **sem** Cadastrar/Substituir/Remover certificado (só Admin); outros perfis recebem 403.
2. **Ajuste cosmético:** nome dos arquivos no ZIP — "&" vira duplo espaço ("PARTICIPACOES  SISTEMAS"); trocar por "E" e colapsar espaços (`nfse-export.ts` v1.1).
3. **Promoção para Produção:** (a) migration 03 no banco de Produção (`wuejqxijjjdvwighjiiaj`) — bloco 0, depois Ctrl+A; (b) `NFSE_MASTER_KEY` no ambiente production da Vercel (CLI interativo, nunca `echo |`); (c) `git merge preview -X theirs --no-edit` com `--no-rebase`; (d) cadastrar `.pfx` da TECHFOR e da TECHCOB (Admin); (e) criar usuário Financeiro em Produção; (f) primeiro Conectar/Sincronizar em Produção.
4. **Backlog:** endurecer cadastro quando o CN não traz `:CNPJ` (SAN OID 2.16.76.1.3.3); alerta de vencimento do certificado (`cert_valido_ate`); apagar fantasma `api/prospect-vagas-1.ts`; 35 vulnerabilidades npm (sessão própria, nunca `--force` no meio de feature); cores na planilha via exceljs se o Financeiro pedir.

## 9. Frase de retomada
> "NFS-e v2 — perfil Financeiro e promoção para Produção (checkpoint 30/11)."
