/**
 * api/nfse.ts — Endpoint HTTP do módulo FINANCEIRO › NFS-e Nacional
 *
 * CASCA FINA: lógica em lib/nfse/* (padrão do projeto — evita fetch
 * cross-function bloqueado pelo Deployment Protection em Preview).
 *
 * SPIKE (30/11/2026): cadastro do certificado + teste REAL de conexão no ADN.
 * v2.0 (30/11/2026): sincronização incremental, listagem, XML, ZIP e XLSX.
 *
 * AÇÕES
 *   GET  ?action=listar_empresas&user_id=
 *        → { success, empresas: EmpresaResumo[], chave_mestra_ok }
 *
 *   GET  ?action=listar_documentos&user_id=&empresa_id=&papel=&status=&comp_de=&comp_ate=&q=&limite=&offset=
 *        → { success, total, resumo, itens[] }        (v2.0 — RPC nfse_listar_documentos)
 *   GET  ?action=historico_sincronizacao&user_id=&empresa_id=   → { success, historico[] }   (v2.0)
 *   GET  ?action=eventos_nota&user_id=&empresa_id=&chave=        → { success, eventos[] }     (v2.0)
 *
 *   POST { action:'sincronizar', user_id, empresa_id, senha, job_id?, do_zero?, pausa_ms? }   (v2.0)
 *        UMA invocação (≤ ~40 s de lotes). Devolve SEMPRE HTTP 200 com
 *        { success, job_id, status: CONCLUIDO|PARCIAL|ERRO|EM_ANDAMENTO, continuar,
 *          nsu_inicial, nsu_atual, lotes, notas, eventos, cancelamentos, pausa_ms, mensagem,
 *          erros_adn?, status_adn?, corpo_adn? }.
 *        O frontend repete com o mesmo job_id e pausa_ms enquanto continuar=true.
 *   POST { action:'cancelar_sincronizacao', user_id, empresa_id, job_id }                    (v2.0)
 *   POST { action:'baixar_xml', user_id, empresa_id, chave }       → { success, url, nome }  (v2.0)
 *   POST { action:'exportar_zip', user_id, empresa_id, chaves?[] | filtros?, incluir_eventos? }
 *        → { success, url, nome, total, faltando }   (v2.0 — URL assinada de 10 min)
 *   POST { action:'exportar_xlsx', user_id, empresa_id, filtros } → { success, url, nome, total } (v2.0)
 *
 *   POST { action:'cadastrar_certificado', user_id, empresa_id, pfx_base64, senha }
 *        (Admin) valida o .pfx com a senha, confere CNPJ raiz × empresa, cifra e grava.
 *        A senha é usada só para validar — NUNCA é armazenada.
 *
 *   POST { action:'conectar', user_id, empresa_id, senha }
 *        decifra o .pfx, abre com a senha, chama GET /DFe/0?lote=true no ADN e
 *        devolve certificado + teste + amostra bruta da resposta.
 *
 *   POST { action:'remover_certificado', user_id, empresa_id }   (Admin)
 *   POST { action:'atualizar_empresa', user_id, empresa_id, nome?, cnpj?, ambiente?, ativo? } (Admin)
 *
 * RBAC: user_id obrigatório; perfil Administrador | Financeiro, validado
 *       server-side em app_users (lib/nfse/nfse-persistencia.ts).
 *
 * Pré-requisitos: sql/2026-11-30_nfse_01_schema.sql + 03_sync_e_listagem.sql;
 *                 env NFSE_MASTER_KEY; npm i node-forge fast-xml-parser jszip
 *
 * Versão: 2.1 — 30/11/2026 — Messias + Claude DEV
 *   v2.1: "conectar" com prazo de 20 s (AdnPrazoError → mensagem de instabilidade
 *         do ADN, em vez de ~50 s de retentativas).
 *   v2.0: ações de sincronização, listagem e exports (lib/nfse/nfse-sync.ts,
 *         nfse-export.ts, nfse-parser.ts). maxDuration 60 → 120 (orçamento de
 *         40 s de lotes + folga para retentativa/uploads; vercel.json permite 300).
 *   v1.2: AdnClient recebe o CNPJ da empresa (cnpjConsulta obrigatório no ADN).
 *   v1.1: FIX "action desconhecida: undefined" — useCrmApi envia a action na QUERY
 *         (?action=...) também no POST; agora o roteador lê query OU body.
 *         FIX "user_id obrigatório" — autenticar() aceita user_id na query ou no
 *         body e faz parse do body quando chega como string.
 *   v1.0: versão inicial
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { AdnClient, AdnError, AdnPrazoError, lerCertificado } from '../lib/nfse/nfse-adn-client.js';
import { chaveMestraOk } from '../lib/nfse/nfse-crypto.js';
import {
  PERFIS_PERMITIDOS, auditar, atualizarEmpresa, carregarEmpresa, carregarPfx, carregarUsuario,
  isAdmin, listarEmpresas, registrarTeste, removerCertificado, salvarCertificado,
  type UsuarioAtual,
  // v2.0
  cancelarJobSync, documentoPorChave, eventosDaNota, filtrosValidos, historicoSync, listarDocumentos,
} from '../lib/nfse/nfse-persistencia.js';
import { sincronizarInvocacao } from '../lib/nfse/nfse-sync.js';
import {
  MAX_LINHAS_XLSX, MAX_NOTAS_ZIP, docsParaZip, eventosParaZip, gerarXlsx, gerarZip,
  lerXmlDoBucket, publicarExport, urlXml,
} from '../lib/nfse/nfse-export.js';

export const config = { maxDuration: 120 };

/** v2.0: chave de acesso (50 dígitos) ou o fallback "nsu-<n>" do sincronizador. */
const RE_CHAVE = /^(\d{44,60}|nsu-\d{1,15})$/;
const RE_JOB = /^[a-f0-9]{12}$/;
/** v2.1: o "Conectar" desiste em 20 s quando o ADN derruba/segura a conexão */
const PRAZO_CONECTAR_MS = 20_000;
const fmtCnpj = (d: string) => d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');

function str(v: unknown): string | null {
  if (Array.isArray(v)) v = v[0];
  const s = typeof v === 'string' ? v.trim() : '';
  return s ? s : null;
}

function ipDe(req: VercelRequest): string | null {
  const xf = req.headers['x-forwarded-for'];
  const v = Array.isArray(xf) ? xf[0] : xf;
  return v ? v.split(',')[0].trim() : null;
}

/** Body JSON mesmo quando o runtime entrega string (content-type ausente/inesperado). */
function bodyDe(req: VercelRequest): any {
  const b = req.body;
  if (!b) return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch { return {}; } }
  return b;
}

async function autenticar(req: VercelRequest, res: VercelResponse): Promise<UsuarioAtual | null> {
  const valor = req.query.user_id ?? bodyDe(req).user_id;
  const raw = typeof valor === 'number' ? String(valor) : str(valor);
  const userId = Number(raw);
  if (!raw || !Number.isInteger(userId) || userId <= 0) {
    res.status(400).json({ success: false, error: 'user_id obrigatório' });
    return null;
  }
  const u = await carregarUsuario(userId);
  if (!u) { res.status(401).json({ success: false, error: 'Usuário não encontrado ou inativo' }); return null; }
  if (!PERFIS_PERMITIDOS.includes(u.tipo_usuario)) {
    res.status(403).json({ success: false, error: `Perfil ${u.tipo_usuario} sem acesso ao módulo NFS-e` });
    return null;
  }
  return u;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const ip = ipDe(req);

  try {
    // ─── GET ────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      const action = str(req.query.action) || 'listar_empresas';
      const u = await autenticar(req, res);
      if (!u) return;

      if (action === 'listar_empresas') {
        const empresas = await listarEmpresas();
        return res.status(200).json({ success: true, empresas, chave_mestra_ok: chaveMestraOk(), is_admin: isAdmin(u) });
      }

      // ── v2.0: leituras por empresa ──
      if (action === 'listar_documentos' || action === 'historico_sincronizacao' || action === 'eventos_nota') {
        const empresaId = str(req.query.empresa_id);
        if (!empresaId) return res.status(400).json({ success: false, error: 'empresa_id obrigatório' });
        const empresa = await carregarEmpresa(empresaId);
        if (!empresa) return res.status(404).json({ success: false, error: 'Empresa não encontrada' });

        if (action === 'listar_documentos') {
          const filtros = filtrosValidos(req.query as Record<string, unknown>);
          const limite = Math.min(Math.max(Number(str(req.query.limite)) || 50, 1), 200);
          const offset = Math.max(Number(str(req.query.offset)) || 0, 0);
          const pagina = await listarDocumentos(empresaId, filtros, limite, offset);
          return res.status(200).json({ success: true, ...pagina, limite, offset, filtros });
        }

        if (action === 'historico_sincronizacao') {
          // v2.1: 100 linhas — um job longo ocupa várias (1 por invocação) e a tela agrupa por job
          const historico = await historicoSync(empresaId, 100);
          return res.status(200).json({ success: true, historico });
        }

        const chave = str(req.query.chave);
        if (!chave || !RE_CHAVE.test(chave)) return res.status(400).json({ success: false, error: 'chave inválida' });
        const eventos = await eventosDaNota(empresaId, chave);
        return res.status(200).json({ success: true, eventos });
      }

      return res.status(400).json({ success: false, error: `action desconhecida: ${action}` });
    }

    // ─── POST ───────────────────────────────────────────────────────────
    if (req.method === 'POST') {
      const body = bodyDe(req);
      // v1.1: useCrmApi manda ?action= na query tambem no POST; o body e fallback
      const action = str(req.query.action) || str(body.action);
      const u = await autenticar(req, res);
      if (!u) return;

      const empresaId = str(body.empresa_id);
      if (!empresaId) return res.status(400).json({ success: false, error: 'empresa_id obrigatório' });
      const empresa = await carregarEmpresa(empresaId);
      if (!empresa) return res.status(404).json({ success: false, error: 'Empresa não encontrada' });

      // ── cadastrar_certificado (Admin) ──
      if (action === 'cadastrar_certificado') {
        if (!isAdmin(u)) return res.status(403).json({ success: false, error: 'Somente Administrador cadastra certificado' });
        if (!chaveMestraOk()) return res.status(500).json({ success: false, error: 'NFSE_MASTER_KEY não configurada no Vercel' });

        const pfxB64 = str(body.pfx_base64);
        const senha = typeof body.senha === 'string' ? body.senha : '';
        if (!pfxB64) return res.status(400).json({ success: false, error: 'pfx_base64 obrigatório' });
        if (!senha) return res.status(400).json({ success: false, error: 'senha do certificado obrigatória para validação' });

        const pfx = Buffer.from(pfxB64, 'base64');
        if (pfx.length < 100 || pfx.length > 64 * 1024) {
          return res.status(400).json({ success: false, error: `Tamanho inesperado para um .pfx (${pfx.length} bytes)` });
        }

        let info;
        try { info = lerCertificado(pfx, senha); }
        catch (e: any) {
          await auditar(u, 'CADASTRAR_CERT_FALHA', empresaId, { erro: e?.message }, ip);
          return res.status(400).json({ success: false, error: e?.message || 'Certificado inválido' });
        }
        if (info.expirado) {
          return res.status(400).json({ success: false, error: `Certificado expirado em ${info.valido_ate}` });
        }
        if (info.cnpj && info.cnpj.slice(0, 8) !== empresa.cnpj.slice(0, 8)) {
          return res.status(400).json({
            success: false,
            error: `O certificado é do CNPJ raiz ${info.cnpj.slice(0, 8)}, mas a empresa ${empresa.nome} tem raiz ${empresa.cnpj.slice(0, 8)}.`,
          });
        }

        await salvarCertificado(empresaId, pfx, info, u);
        await auditar(u, 'CADASTRAR_CERT', empresaId, { subject: info.subject, valido_ate: info.valido_ate, cnpj: info.cnpj }, ip);
        return res.status(200).json({ success: true, certificado: info });
      }

      // ── conectar (teste real no ADN) ──
      if (action === 'conectar') {
        const senha = typeof body.senha === 'string' ? body.senha : '';
        if (!senha) return res.status(400).json({ success: false, error: 'Informe a senha do certificado' });
        if (!empresa.ativo) return res.status(400).json({ success: false, error: 'Empresa inativa' });

        const pfx = await carregarPfx(empresaId);
        if (!pfx) return res.status(409).json({ success: false, error: 'Certificado não cadastrado para esta empresa' });

        let info;
        try { info = lerCertificado(pfx, senha); }
        catch (e: any) {
          await auditar(u, 'CONECTAR_FALHA', empresaId, { etapa: 'senha', erro: e?.message }, ip);
          return res.status(400).json({ success: false, error: e?.message || 'Senha incorreta' });
        }

        const client = new AdnClient(pfx, senha, empresa.ambiente, empresa.cnpj);
        try {
          const teste = await client.testarConexao(Date.now() + PRAZO_CONECTAR_MS);
          await registrarTeste(empresaId, true);
          await auditar(u, 'CONECTAR', empresaId, {
            ambiente: empresa.ambiente, status_http: teste.status_http,
            status_processamento: teste.status_processamento, docs: teste.documentos_no_primeiro_lote,
          }, ip);
          return res.status(200).json({ success: true, certificado: info, teste });
        } catch (e: any) {
          await registrarTeste(empresaId, false);
          const corpo = e instanceof AdnError ? (e.corpo || '') : '';
          await auditar(u, 'CONECTAR_FALHA', empresaId, { etapa: 'adn', erro: e?.message, status: e?.status, corpo: corpo.slice(0, 500) }, ip);
          // HTTP 200 + success:false de propósito: useCrmApi.parseResponse descarta o body
          // em não-OK e o corpo bruto do ADN é exatamente o que precisamos ver no spike.
          return res.status(200).json({
            success: false,
            error: e instanceof AdnPrazoError
              ? `Certificado aberto, mas o ADN não respondeu em ${PRAZO_CONECTAR_MS / 1000} s (instabilidade do ambiente nacional). Tente de novo em alguns minutos. Detalhe: ${e.message}`
              : `Certificado aberto, mas o ADN recusou a conexão: ${e?.message || e}`,
            status_adn: e?.status ?? null,
            corpo_adn: corpo.slice(0, 2000),
            certificado: info,
          });
        } finally {
          client.fechar();
        }
      }

      // ── remover_certificado (Admin) ──
      if (action === 'remover_certificado') {
        if (!isAdmin(u)) return res.status(403).json({ success: false, error: 'Somente Administrador remove certificado' });
        await removerCertificado(empresaId);
        await auditar(u, 'REMOVER_CERT', empresaId, {}, ip);
        return res.status(200).json({ success: true });
      }

      // ── atualizar_empresa (Admin) ──
      if (action === 'atualizar_empresa') {
        if (!isAdmin(u)) return res.status(403).json({ success: false, error: 'Somente Administrador edita empresa' });
        const campos: Record<string, unknown> = {};
        const nome = str(body.nome); if (nome) campos.nome = nome.slice(0, 120);
        const cnpj = str(body.cnpj); if (cnpj) {
          const d = cnpj.replace(/\D/g, '');
          if (d.length !== 14) return res.status(400).json({ success: false, error: 'CNPJ deve ter 14 dígitos' });
          campos.cnpj = d;
        }
        const amb = str(body.ambiente); if (amb) {
          if (!['producao', 'producao_restrita'].includes(amb)) return res.status(400).json({ success: false, error: 'ambiente inválido' });
          campos.ambiente = amb;
        }
        if (typeof body.ativo === 'boolean') campos.ativo = body.ativo;
        if (!Object.keys(campos).length) return res.status(400).json({ success: false, error: 'Nada para atualizar' });
        await atualizarEmpresa(empresaId, campos);
        await auditar(u, 'ATUALIZAR_EMPRESA', empresaId, campos, ip);
        return res.status(200).json({ success: true });
      }

      // ── sincronizar (v2.0) — UMA invocação; o frontend encadeia enquanto continuar=true ──
      if (action === 'sincronizar') {
        const senha = typeof body.senha === 'string' ? body.senha : '';
        if (!senha) return res.status(400).json({ success: false, error: 'Informe a senha do certificado' });
        if (!empresa.ativo) return res.status(400).json({ success: false, error: 'Empresa inativa' });
        const jobId = str(body.job_id);
        if (jobId && !RE_JOB.test(jobId)) return res.status(400).json({ success: false, error: 'job_id inválido' });

        const pfx = await carregarPfx(empresaId);
        if (!pfx) return res.status(409).json({ success: false, error: 'Certificado não cadastrado para esta empresa' });
        try { lerCertificado(pfx, senha); }
        catch (e: any) {
          await auditar(u, 'SINCRONIZAR_FALHA', empresaId, { etapa: 'senha', erro: e?.message }, ip);
          return res.status(400).json({ success: false, error: e?.message || 'Senha incorreta' });
        }

        const doZero = body.do_zero === true;
        const client = new AdnClient(pfx, senha, empresa.ambiente, empresa.cnpj);
        try {
          const r = await sincronizarInvocacao({
            empresa, userId: u.id, client, jobId, doZero,
            pausaMs: Number(body.pausa_ms) || null,
          });
          if (!jobId && r.status !== 'EM_ANDAMENTO') {
            await auditar(u, 'SINCRONIZAR', empresaId, { job_id: r.job_id, do_zero: doZero, nsu_inicial: r.nsu_inicial }, ip);
          }
          if (r.status === 'ERRO') {
            await auditar(u, 'SINCRONIZAR_FALHA', empresaId, {
              etapa: 'adn', job_id: r.job_id, erro: r.mensagem, status_adn: r.status_adn ?? null, nsu: r.nsu_atual,
            }, ip);
          }
          // HTTP 200 sempre: useCrmApi.parseResponse descarta o body em não-OK e o detalhe do ADN vai para a tela
          return res.status(200).json(r);
        } finally {
          client.fechar();
        }
      }

      // ── cancelar_sincronizacao (v2.0) ──
      if (action === 'cancelar_sincronizacao') {
        const jobId = str(body.job_id);
        if (!jobId || !RE_JOB.test(jobId)) return res.status(400).json({ success: false, error: 'job_id inválido' });
        const liberou = await cancelarJobSync(empresaId, jobId, u);
        await auditar(u, 'SINCRONIZAR_CANCELAR', empresaId, { job_id: jobId, liberou }, ip);
        return res.status(200).json({ success: true, liberou });
      }

      // ── baixar_xml (v2.0) — URL assinada de 2 min ──
      if (action === 'baixar_xml') {
        const chave = str(body.chave);
        if (!chave || !RE_CHAVE.test(chave)) return res.status(400).json({ success: false, error: 'chave inválida' });
        const doc = await documentoPorChave(empresaId, chave);
        if (!doc) return res.status(404).json({ success: false, error: 'Nota não encontrada' });
        const nome = `NFSe_${(doc.numero || doc.chave_acesso).replace(/[^\w-]/g, '_')}.xml`;
        const url = await urlXml(doc.xml_path, nome);
        await auditar(u, 'DOWNLOAD_XML', empresaId, { chave }, ip);
        return res.status(200).json({ success: true, url, nome });
      }

      // ── exportar_zip (v2.0) — por seleção (chaves) ou pelo filtro atual ──
      if (action === 'exportar_zip') {
        const incluirEventos = body.incluir_eventos !== false;
        let chaves: string[];
        if (Array.isArray(body.chaves) && body.chaves.length) {
          chaves = [...new Set<string>(body.chaves.map((c: unknown) => String(c).trim()).filter((c: string) => RE_CHAVE.test(c)))];
        } else {
          const filtros = filtrosValidos((body.filtros || {}) as Record<string, unknown>);
          const pag = await listarDocumentos(empresaId, filtros, MAX_NOTAS_ZIP + 1, 0);
          if (pag.total > MAX_NOTAS_ZIP) {
            return res.status(200).json({ success: false, error: `O ZIP aceita até ${MAX_NOTAS_ZIP} notas por vez e o filtro tem ${pag.total}. Reduza o período de competência.` });
          }
          chaves = pag.itens.map(i => String(i.chave_acesso));
        }
        if (!chaves.length) return res.status(200).json({ success: false, error: 'Nenhuma nota para exportar.' });
        if (chaves.length > MAX_NOTAS_ZIP) {
          return res.status(200).json({ success: false, error: `O ZIP aceita até ${MAX_NOTAS_ZIP} notas por vez (${chaves.length} selecionadas).` });
        }
        const docs = await docsParaZip(empresaId, chaves);
        const eventos = incluirEventos ? await eventosParaZip(empresaId, docs.map(d => d.chave_acesso)) : new Map();
        const { zip, faltando } = await gerarZip(docs, eventos, lerXmlDoBucket);
        const pub = await publicarExport(u.id, empresaId, 'zip', zip);
        await auditar(u, 'EXPORT_ZIP', empresaId, { notas: docs.length, incluir_eventos: incluirEventos, faltando: faltando.length }, ip);
        return res.status(200).json({ success: true, ...pub, total: docs.length, faltando: faltando.length });
      }

      // ── exportar_xlsx (v2.0) — sempre pelo filtro atual ──
      if (action === 'exportar_xlsx') {
        const filtros = filtrosValidos((body.filtros || {}) as Record<string, unknown>);
        const pag = await listarDocumentos(empresaId, filtros, MAX_LINHAS_XLSX, 0);
        if (pag.total > MAX_LINHAS_XLSX) {
          return res.status(200).json({ success: false, error: `A planilha aceita até ${MAX_LINHAS_XLSX} notas e o filtro tem ${pag.total}. Reduza o período de competência.` });
        }
        const periodo = `${filtros.comp_de || 'início'} a ${filtros.comp_ate || 'hoje'}`;
        const titulo = `NFS-e — ${empresa.nome} (CNPJ ${fmtCnpj(empresa.cnpj)}) — competências ${periodo}`;
        const pub = await publicarExport(u.id, empresaId, 'xlsx', gerarXlsx(pag.itens, titulo));
        await auditar(u, 'EXPORT_XLSX', empresaId, { notas: pag.total, filtros }, ip);
        return res.status(200).json({ success: true, ...pub, total: pag.total });
      }

      return res.status(400).json({ success: false, error: `action desconhecida: ${action}` });
    }

    return res.status(405).json({ success: false, error: 'Método não permitido' });
  } catch (e: any) {
    console.error('[api/nfse]', e);
    return res.status(500).json({ success: false, error: e?.message || 'Erro interno' });
  }
}
