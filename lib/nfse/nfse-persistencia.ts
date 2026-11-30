/**
 * lib/nfse/nfse-persistencia.ts — Supabase, RBAC e auditoria do módulo NFS-e
 *
 * Padrão do projeto: lógica em lib/, endpoint api/nfse.ts é casca fina.
 * Backend usa SERVICE_ROLE_KEY (bypassa RLS) → RBAC é validado AQUI, por
 * user_id em app_users, em toda ação.
 *
 * Perfis: Administrador | Financeiro (decisão Messias 30/11/2026).
 * Cadastro/remoção de certificado: somente Administrador.
 *
 * Versão: 1.0 — 30/11/2026 — Messias + Claude DEV
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { cifrar, decifrar } from './nfse-crypto.js';

let _sb: SupabaseClient | null = null;
export function sb(): SupabaseClient {
  if (!_sb) {
    _sb = createClient(
      (process.env.SUPABASE_URL || '').trim(),
      (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
    );
  }
  return _sb;
}

// ─── RBAC ────────────────────────────────────────────────────────────────────

export interface UsuarioAtual {
  id: number;
  nome_usuario: string;
  tipo_usuario: string;
}

export const PERFIS_PERMITIDOS = ['Administrador', 'Financeiro'];
export const isAdmin = (u: UsuarioAtual) => u.tipo_usuario === 'Administrador';

export async function carregarUsuario(userId: number): Promise<UsuarioAtual | null> {
  const { data, error } = await sb()
    .from('app_users')
    .select('id, nome_usuario, tipo_usuario, ativo_usuario')
    .eq('id', userId)
    .maybeSingle();
  if (error || !data || data.ativo_usuario === false) return null;
  return { id: data.id, nome_usuario: data.nome_usuario, tipo_usuario: data.tipo_usuario };
}

// ─── AUDITORIA ───────────────────────────────────────────────────────────────

export async function auditar(
  u: UsuarioAtual | null,
  acao: string,
  empresaId: string | null,
  detalhes: Record<string, unknown> = {},
  ip: string | null = null,
): Promise<void> {
  const { error } = await sb().from('nfse_auditoria').insert({
    user_id: u?.id ?? null, empresa_id: empresaId, acao, detalhes, ip,
  });
  if (error) console.error('[nfse] auditoria falhou:', error.message);
}

// ─── EMPRESAS ────────────────────────────────────────────────────────────────

export interface EmpresaResumo {
  id: string;
  nome: string;
  cnpj: string;
  ambiente: string;
  ativo: boolean;
  certificado_cadastrado: boolean;
  cert_subject: string | null;
  cert_cnpj: string | null;
  cert_valido_ate: string | null;
  cert_expirado: boolean;
  cert_cadastrado_em: string | null;
  ultimo_nsu: number;
  ultima_sincronizacao: string | null;
  ultimo_teste_em: string | null;
  ultimo_teste_ok: boolean | null;
  total_documentos: number;
}

export async function listarEmpresas(): Promise<EmpresaResumo[]> {
  const { data, error } = await sb()
    .from('nfse_empresas')
    .select('id, nome, cnpj, ambiente, ativo, pfx_cifrado, cert_subject, cert_cnpj, cert_valido_ate, cert_cadastrado_em, ultimo_nsu, ultima_sincronizacao, ultimo_teste_em, ultimo_teste_ok')
    .order('nome');
  if (error) throw new Error(`Erro ao listar empresas: ${error.message}`);

  const out: EmpresaResumo[] = [];
  for (const e of data || []) {
    const { count } = await sb()
      .from('nfse_documentos')
      .select('id', { count: 'exact', head: true })
      .eq('empresa_id', e.id)
      .eq('tipo', 'NFSE');
    out.push({
      id: e.id, nome: e.nome, cnpj: e.cnpj, ambiente: e.ambiente, ativo: e.ativo,
      certificado_cadastrado: !!e.pfx_cifrado,
      cert_subject: e.cert_subject, cert_cnpj: e.cert_cnpj, cert_valido_ate: e.cert_valido_ate,
      cert_expirado: !!e.cert_valido_ate && new Date(e.cert_valido_ate) < new Date(),
      cert_cadastrado_em: e.cert_cadastrado_em,
      ultimo_nsu: Number(e.ultimo_nsu || 0),
      ultima_sincronizacao: e.ultima_sincronizacao,
      ultimo_teste_em: e.ultimo_teste_em, ultimo_teste_ok: e.ultimo_teste_ok,
      total_documentos: count || 0,
    });
  }
  return out;
}

export interface EmpresaCfg { id: string; nome: string; cnpj: string; ambiente: string; ativo: boolean }

export async function carregarEmpresa(empresaId: string): Promise<EmpresaCfg | null> {
  const { data, error } = await sb()
    .from('nfse_empresas')
    .select('id, nome, cnpj, ambiente, ativo')
    .eq('id', empresaId)
    .maybeSingle();
  if (error || !data) return null;
  return data as EmpresaCfg;
}

/** Devolve o .pfx decifrado (Buffer) — só para uso em memória na invocação. */
export async function carregarPfx(empresaId: string): Promise<Buffer | null> {
  const { data, error } = await sb()
    .from('nfse_empresas')
    .select('pfx_cifrado, pfx_iv, pfx_tag')
    .eq('id', empresaId)
    .maybeSingle();
  if (error || !data || !data.pfx_cifrado) return null;
  return decifrar({ cifrado: data.pfx_cifrado, iv: data.pfx_iv, tag: data.pfx_tag });
}

export async function salvarCertificado(
  empresaId: string,
  pfx: Buffer,
  info: { subject: string; emissor: string; cnpj: string; valido_ate: string },
  u: UsuarioAtual,
): Promise<void> {
  const env = cifrar(pfx);
  const { error } = await sb()
    .from('nfse_empresas')
    .update({
      pfx_cifrado: env.cifrado, pfx_iv: env.iv, pfx_tag: env.tag,
      cert_subject: info.subject, cert_emissor: info.emissor, cert_cnpj: info.cnpj,
      cert_valido_ate: info.valido_ate,
      cert_cadastrado_em: new Date().toISOString(), cert_cadastrado_por: u.id,
      ultimo_teste_em: null, ultimo_teste_ok: null,
      atualizado_em: new Date().toISOString(),
    })
    .eq('id', empresaId);
  if (error) throw new Error(`Erro ao salvar certificado: ${error.message}`);
}

export async function removerCertificado(empresaId: string): Promise<void> {
  const { error } = await sb()
    .from('nfse_empresas')
    .update({
      pfx_cifrado: null, pfx_iv: null, pfx_tag: null,
      cert_subject: null, cert_emissor: null, cert_cnpj: null, cert_valido_ate: null,
      cert_cadastrado_em: null, cert_cadastrado_por: null,
      ultimo_teste_em: null, ultimo_teste_ok: null,
      atualizado_em: new Date().toISOString(),
    })
    .eq('id', empresaId);
  if (error) throw new Error(`Erro ao remover certificado: ${error.message}`);
}

export async function registrarTeste(empresaId: string, ok: boolean): Promise<void> {
  await sb()
    .from('nfse_empresas')
    .update({ ultimo_teste_em: new Date().toISOString(), ultimo_teste_ok: ok })
    .eq('id', empresaId);
}

export async function atualizarEmpresa(
  empresaId: string,
  campos: Partial<Pick<EmpresaCfg, 'nome' | 'cnpj' | 'ambiente' | 'ativo'>>,
): Promise<void> {
  const { error } = await sb()
    .from('nfse_empresas')
    .update({ ...campos, atualizado_em: new Date().toISOString() })
    .eq('id', empresaId);
  if (error) throw new Error(`Erro ao atualizar empresa: ${error.message}`);
}
