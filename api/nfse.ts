/**
 * api/nfse.ts — Endpoint HTTP do módulo FINANCEIRO › NFS-e Nacional
 *
 * CASCA FINA: lógica em lib/nfse/* (padrão do projeto — evita fetch
 * cross-function bloqueado pelo Deployment Protection em Preview).
 *
 * SPIKE (30/11/2026): cadastro do certificado + teste REAL de conexão no ADN.
 * Sincronização, listagem e exports entram na sessão seguinte, depois de
 * confirmado o contrato da API com a resposta bruta deste teste.
 *
 * AÇÕES
 *   GET  ?action=listar_empresas&user_id=
 *        → { success, empresas: EmpresaResumo[], chave_mestra_ok }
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
 * Pré-requisitos: sql/2026-11-30_nfse_01_schema.sql; env NFSE_MASTER_KEY;
 *                 npm i node-forge + @types/node-forge
 *
 * Versão: 1.2 — 30/11/2026 — Messias + Claude DEV
 *   v1.2: AdnClient recebe o CNPJ da empresa (cnpjConsulta obrigatório no ADN).
 *   v1.1: FIX "action desconhecida: undefined" — useCrmApi envia a action na QUERY
 *         (?action=...) também no POST; agora o roteador lê query OU body.
 *         FIX "user_id obrigatório" — autenticar() aceita user_id na query ou no
 *         body e faz parse do body quando chega como string.
 *   v1.0: versão inicial
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { AdnClient, AdnError, lerCertificado } from '../lib/nfse/nfse-adn-client.js';
import { chaveMestraOk } from '../lib/nfse/nfse-crypto.js';
import {
  PERFIS_PERMITIDOS, auditar, atualizarEmpresa, carregarEmpresa, carregarPfx, carregarUsuario,
  isAdmin, listarEmpresas, registrarTeste, removerCertificado, salvarCertificado,
  type UsuarioAtual,
} from '../lib/nfse/nfse-persistencia.js';

export const config = { maxDuration: 60 };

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
          const teste = await client.testarConexao();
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
            error: `Certificado aberto, mas o ADN recusou a conexão: ${e?.message || e}`,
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

      return res.status(400).json({ success: false, error: `action desconhecida: ${action}` });
    }

    return res.status(405).json({ success: false, error: 'Método não permitido' });
  } catch (e: any) {
    console.error('[api/nfse]', e);
    return res.status(500).json({ success: false, error: e?.message || 'Erro interno' });
  }
}
