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
 * Versão: 1.2 — 30/11/2026 — Messias + Claude DEV
 *   v1.2: listarEmpresas devolve ultima_execucao (status/NSU/usuário da última
 *         sincronização terminada) para o card da NfsePage v2.
 *   v1.1: v2 do módulo — listarDocumentos (RPC nfse_listar_documentos),
 *         documentoPorChave, eventosDaNota, historicoSync, cancelarJobSync;
 *         listarEmpresas devolve sync_em_andamento. REQUER a migration
 *         sql/2026-11-30_nfse_03_sync_e_listagem.sql (colunas sync_* + RPCs).
 *   v1.0: versão inicial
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
  /** v1.1: há trava de sincronização válida (outra aba/usuário sincronizando) */
  sync_em_andamento: boolean;
  /** v1.2: última execução TERMINADA (CONCLUIDO | ERRO | CANCELADO) — linha do card */
  ultima_execucao: {
    status: string; fim: string | null; nsu_final: number | null; mensagem: string | null; usuario: string | null;
  } | null;
}

export async function listarEmpresas(): Promise<EmpresaResumo[]> {
  const { data, error } = await sb()
    .from('nfse_empresas')
    .select('id, nome, cnpj, ambiente, ativo, pfx_cifrado, cert_subject, cert_cnpj, cert_valido_ate, cert_cadastrado_em, ultimo_nsu, ultima_sincronizacao, ultimo_teste_em, ultimo_teste_ok, sync_lock_ate')
    .order('nome');
  if (error) throw new Error(`Erro ao listar empresas: ${error.message}`);

  const out: EmpresaResumo[] = [];
  for (const e of data || []) {
    const { count } = await sb()
      .from('nfse_documentos')
      .select('id', { count: 'exact', head: true })
      .eq('empresa_id', e.id)
      .eq('tipo', 'NFSE');
    // v1.2: última execução terminada (o histórico completo fica na aba Sincronizações)
    const { data: ult } = await sb()
      .from('nfse_sync_log')
      .select('status, fim, nsu_final, mensagem, usuario:app_users(nome_usuario)')
      .eq('empresa_id', e.id)
      .in('status', ['CONCLUIDO', 'ERRO', 'CANCELADO'])
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle();
    const u = (ult as any)?.usuario;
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
      sync_em_andamento: !!e.sync_lock_ate && new Date(e.sync_lock_ate) > new Date(),
      ultima_execucao: ult ? {
        status: (ult as any).status, fim: (ult as any).fim,
        nsu_final: (ult as any).nsu_final ?? null, mensagem: (ult as any).mensagem ?? null,
        usuario: (Array.isArray(u) ? u[0]?.nome_usuario : u?.nome_usuario) ?? null,
      } : null,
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

// ─── DOCUMENTOS (v1.1) ───────────────────────────────────────────────────────

export const PAPEIS = ['EMITIDA', 'TOMADA', 'INTERMEDIARIA', 'OUTRO'] as const;

export interface FiltrosDocumentos {
  papel?: string | null;      // EMITIDA | TOMADA | INTERMEDIARIA | OUTRO
  status?: string | null;     // ativa | cancelada
  comp_de?: string | null;    // AAAA-MM (competência fiscal)
  comp_ate?: string | null;
  q?: string | null;          // busca livre
}

/** Normaliza filtros vindos da query/body; valores inválidos são descartados (nunca viram SQL). */
export function filtrosValidos(f: Record<string, unknown>): FiltrosDocumentos {
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const papel = s(f.papel).toUpperCase();
  const status = s(f.status).toLowerCase();
  const comp = (v: unknown) => (/^\d{4}-\d{2}$/.test(s(v)) ? s(v) : null);
  const q = s(f.q).slice(0, 100);
  return {
    papel: (PAPEIS as readonly string[]).includes(papel) ? papel : null,
    status: status === 'ativa' || status === 'cancelada' ? status : null,
    comp_de: comp(f.comp_de),
    comp_ate: comp(f.comp_ate),
    q: q || null,
  };
}

export interface ResumoDocumentos {
  emitidas: number; valor_emitidas: number;
  tomadas: number; valor_tomadas: number;
  canceladas: number;
  com_retencao: number; total_retido: number;
  primeira_competencia: string | null; ultima_competencia: string | null;
}

export interface PaginaDocumentos {
  total: number;
  resumo: ResumoDocumentos;
  itens: Array<Record<string, any>>;
}

/** Lista via RPC (RETURNS jsonb → sem o limite silencioso de 1000 linhas). */
export async function listarDocumentos(
  empresaId: string, f: FiltrosDocumentos, limite = 50, offset = 0,
): Promise<PaginaDocumentos> {
  const { data, error } = await sb().rpc('nfse_listar_documentos', {
    p_empresa_id: empresaId,
    p_papel: f.papel ?? null,
    p_status: f.status ?? null,
    p_comp_de: f.comp_de ?? null,
    p_comp_ate: f.comp_ate ?? null,
    p_busca: f.q ?? null,
    p_limite: limite,
    p_offset: offset,
  });
  if (error) throw new Error(`Erro ao listar notas: ${error.message}`);
  const d = (data || {}) as any;
  return { total: Number(d.total || 0), resumo: d.resumo || {}, itens: Array.isArray(d.itens) ? d.itens : [] };
}

export interface DocXml { chave_acesso: string; numero: string | null; competencia: string | null; xml_path: string }

export async function documentoPorChave(empresaId: string, chave: string): Promise<DocXml | null> {
  const { data, error } = await sb()
    .from('nfse_documentos')
    .select('chave_acesso, numero, competencia, xml_path')
    .eq('empresa_id', empresaId).eq('tipo', 'NFSE').eq('chave_acesso', chave)
    .order('nsu', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar a nota: ${error.message}`);
  return (data as DocXml) || null;
}

export async function eventosDaNota(empresaId: string, chave: string): Promise<any[]> {
  const { data, error } = await sb()
    .from('nfse_eventos')
    .select('nsu, tipo_evento, descricao, dh_evento, cancelamento, recebido_em')
    .eq('empresa_id', empresaId).eq('chave_nfse', chave)
    .order('nsu');
  if (error) throw new Error(`Erro ao listar eventos: ${error.message}`);
  return data || [];
}

export async function historicoSync(empresaId: string, limite = 30): Promise<any[]> {
  const { data, error } = await sb()
    .from('nfse_sync_log')
    .select('id, job_id, user_id, inicio, fim, nsu_inicial, nsu_final, novos_docs, status, mensagem, usuario:app_users(nome_usuario)')
    .eq('empresa_id', empresaId)
    .order('inicio', { ascending: false })
    .limit(Math.min(Math.max(limite, 1), 100));
  if (error) throw new Error(`Erro ao ler histórico: ${error.message}`);
  return data || [];
}

/**
 * Cancelamento pelo usuário: solta a trava e REGISTRA uma linha CANCELADO no log
 * (as linhas PARCIAL anteriores do job ficam como estão — foram invocações bem-sucedidas).
 * Uma invocação que esteja rodando neste instante perde a trava e para sem avançar o cursor.
 */
export async function cancelarJobSync(empresaId: string, jobId: string, u: UsuarioAtual): Promise<boolean> {
  const { data, error } = await sb().rpc('nfse_liberar_lock_sync', { p_empresa_id: empresaId, p_job_id: jobId });
  if (error) throw new Error(`Erro ao cancelar sincronização: ${error.message}`);
  const { data: emp } = await sb().from('nfse_empresas').select('ultimo_nsu').eq('id', empresaId).maybeSingle();
  const nsu = Number(emp?.ultimo_nsu ?? 0);
  const agora = new Date().toISOString();
  const { error: e2 } = await sb().from('nfse_sync_log').insert({
    job_id: jobId, empresa_id: empresaId, user_id: u.id, inicio: agora, fim: agora,
    nsu_inicial: nsu, nsu_final: nsu, novos_docs: 0, status: 'CANCELADO',
    mensagem: `Cancelado por ${u.nome_usuario}.`,
  });
  if (e2) console.error('[nfse] registrar cancelamento falhou:', e2.message);
  return data === true;
}
