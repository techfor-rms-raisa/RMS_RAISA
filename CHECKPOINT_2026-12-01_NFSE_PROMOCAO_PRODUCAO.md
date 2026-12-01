# CHECKPOINT 2026-12-01 — Módulo FINANCEIRO › NFS-e Nacional — Promoção para Produção

**Sessão:** 01/12/2026, 09:05–09:56 (America/Sao_Paulo) — continuação do `CHECKPOINT_2026-11-30_NFSE_V2.md`
**Branch:** `preview` → `main` promovido (merge `0ff46d95..54297861` + 2 hotfixes em seguida). **Produção no ar.**
**Resultado:** módulo NFS-e Nacional v2 em Produção; perfil Financeiro criado e entrando direto na tela certa. Certificados ainda não cadastrados (tarde).

---

## 1. Decisões de Messias (01/12/2026)

- Promover para Produção **antes** de testar o perfil Financeiro no Preview (o modal de usuários não oferecia "Financeiro" e ele só queria cadastrar o usuário real em Produção). Decisão consciente; o teste do perfil aconteceu direto em Produção e passou.
- `NFSE_MASTER_KEY` de Produção é **nova** (a do Preview, *sensitive*, não é recuperável) — não há problema porque nenhum certificado existia em Produção. **A chave foi gerada hoje e deve estar guardada no gerenciador de senhas** (se perder depois de cadastrar os `.pfx`, só recadastrando).
- Usuário Financeiro em Produção: **Michele dos Santos** (`app_users` id 19, `tributario@techforti.com.br`).
- Cadastro dos `.pfx` (TECHFOR e TECHCOB) será feito à tarde, como Administrador, na máquina onde o certificado está instalado — mesmo roteiro de exportação do `certmgr.msc` usado ontem no Preview.

## 2. Passos executados (ordem real)

| # | Passo | Resultado |
|---|---|---|
| 1 | `vercel env add NFSE_MASTER_KEY production` (CLI interativo, sensitive) | OK — chave de 44 chars gerada com `RandomNumberGenerator` no PowerShell |
| 2 | Migration 03 no banco de Produção `wuejqxijjjdvwighjiiaj` (bloco 0 → Ctrl+A) | OK — colunas `sync_job_id`/`sync_lock_ate` + 4 RPCs `nfse_*` confirmadas por `information_schema` |
| 3 | `git merge preview -X theirs --no-edit` → `push origin main` | 23 arquivos, +4801/−7; deploy Ready; seção FINANCEIRO apareceu |
| 4 | Hotfix `ManageUsers.tsx` v59.0 (ver §3) | "Financeiro" no select; usuário criado pela tela |
| 5 | Hotfix `App.tsx` v66.1 (ver §3) | Financeiro entra direto em NFS-e Nacional |

## 3. Entregas (ambas já em `preview` e `main`)

| Arquivo | Versão | Mudança |
|---|---|---|
| `src/components/ManageUsers.tsx` | 59.0 | `'Financeiro'` em `allUserRoles` + badge `emerald`. **Causa raiz:** lista de perfis fixa no componente; a liberação de 30/11 estava só em `permissions.ts`. Mesmo padrão do SDR (v58.4). |
| `src/App.tsx` | 66.1 | `handleLogin`: Financeiro → `'nfse'`; `case 'dashboard'/default`: Financeiro renderiza `NfsePage` (fecha também o caminho por URL/view inválida). Antes o perfil via o Dashboard de Acompanhamento com dados de consultores — **exposição indevida, corrigida**. |

Arquivos gravados em `PROJETO RMS_RAISA\Claude outputs\NFSE_V2_2026-12-01\src\...` e copiados para o repo com conferência de SHA256 (`02c7944a…` e `369fd0cb…`).

## 4. Verificação em Produção (como Michele / Financeiro)
- Menu mostra **só** a seção FINANCEIRO › NFS-e Nacional.
- Primeira tela após login = NFS-e Nacional, aba Empresas, cards TECHCOB BPO (17.093.711/0001-50) e TECHFOR TI (07.986.975/0001-80), ambos "Sem certificado", ambiente `producao`.
- Abas Notas fiscais (0) e Sincronizações visíveis.

## 5. Erros e lições
1. **Lista de perfis duplicada** (`permissions.ts` × `ManageUsers.allUserRoles` × `getRoleColor`): todo perfil novo exige os 3 pontos + `handleLogin`/`default` do `App.tsx` + `Sidebar`. Candidato a refatoração: derivar `allUserRoles` de uma constante única (`UserRole` já é union type; `Record<UserRole,string>` no badge deveria ter acusado o buraco — o build da Vite não roda typecheck).
2. Rodei um `UPDATE app_users` com placeholder `'<email-do-usuario>'` literal → "No rows returned", sem dano. Não foi necessário: o modal corrigido resolveu.
3. Pedido de acesso à pasta foi negado na 1ª tentativa pelo classificador; na 2ª, com autorização explícita de Messias na conversa, foi concedido. Leitura direta do disco + gravação em `Claude outputs` + `Get-FileHash` funcionou bem (sem downloads perdidos).

## 6. Pendências — próxima etapa (ordem)
1. **Certificados (tarde, Admin):** exportar `.pfx` com chave privada (PKCS#12, "privacidade de certificados" desmarcada) para TECHFOR e TECHCOB → Cadastrar certificado em cada card → conferir "Titular" = CN com o CNPJ do card. Se vier sem `:CNPJ`, parar e avisar (backlog SAN OID 2.16.76.1.3.3). Apagar os `.pfx` da pasta Downloads depois.
2. **Primeiro Conectar → Sincronizar** em Produção (como Michele) → conferir Notas fiscais, Sincronizações, 1 XML, 1 ZIP, 1 XLSX.
3. **Cosmético:** `nfse-export.ts` v1.1 — "&" → "E" e colapsar espaços no nome dos arquivos do ZIP.
4. **Backlog:** endurecer cadastro quando o CN não traz `:CNPJ`; alerta de vencimento (`cert_valido_ate`); refatorar lista única de perfis; fantasma `api/prospect-vagas-1.ts`; 35 vulnerabilidades npm (sessão própria); cores no XLSX via exceljs se o Financeiro pedir.

## 7. Frase de retomada
> "NFS-e em Produção — cadastrar certificados TECHFOR/TECHCOB e primeiro Sincronizar (checkpoint 01/12 manhã)."
