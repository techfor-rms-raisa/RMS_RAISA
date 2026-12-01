/**
 * NfseShared.ts — Tipos e helpers compartilhados do módulo FINANCEIRO › NFS-e Nacional
 *
 * Caminho: src/components/nfse/NfseShared.ts
 * Versão: 1.0 — 30/11/2026 — Messias + Claude DEV
 *
 * Tipos espelham o contrato de api/nfse.ts v2.1 (lib/nfse/nfse-persistencia.ts v1.2,
 * nfse-sync.ts v1.1). Nome sem sufixo comum com arquivos de api/ e lib/ (regra do
 * bundler da Vercel).
 */

// ════════════════════════════════════════════════════════════
// TIPOS (espelho do backend)
// ════════════════════════════════════════════════════════════

export interface UltimaExecucao {
  status: string;
  fim: string | null;
  nsu_final: number | null;
  mensagem: string | null;
  usuario: string | null;
}

export interface EmpresaResumo {
  id: string;
  nome: string;
  cnpj: string;
  ambiente: 'producao' | 'producao_restrita';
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
  sync_em_andamento: boolean;
  ultima_execucao: UltimaExecucao | null;
}

export interface InfoCertificado {
  subject: string;
  cnpj: string;
  valido_ate: string;
  valido_desde: string;
  emissor: string;
  expirado: boolean;
}

export interface ResultadoTeste {
  ok: true;
  status_http: number;
  status_processamento: string | null;
  documentos_no_primeiro_lote: number;
  ambiente: string;
  amostra_bruta: string;
}

export type StatusSync = 'CONCLUIDO' | 'PARCIAL' | 'ERRO' | 'EM_ANDAMENTO';

export interface ResultadoSync {
  success: boolean;
  job_id: string;
  status: StatusSync;
  continuar: boolean;
  nsu_inicial: number;
  nsu_atual: number;
  lotes: number;
  notas: number;
  eventos: number;
  cancelamentos: number;
  pausa_ms: number;
  mensagem: string;
  erros_adn?: unknown[];
  status_adn?: number | null;
  corpo_adn?: string;
  error?: string;
}

export interface ResumoDocumentos {
  emitidas: number;
  valor_emitidas: number;
  tomadas: number;
  valor_tomadas: number;
  canceladas: number;
  com_retencao: number;
  total_retido: number;
  primeira_competencia: string | null;
  ultima_competencia: string | null;
}

export interface NotaItem {
  id: number;
  chave_acesso: string;
  nsu: number;
  papel: 'EMITIDA' | 'TOMADA' | 'INTERMEDIARIA' | 'OUTRO' | null;
  numero: string | null;
  dh_emissao: string | null;
  dh_processamento: string | null;
  competencia: string | null;
  prestador_doc: string | null;
  prestador_nome: string | null;
  tomador_doc: string | null;
  tomador_nome: string | null;
  municipio: string | null;
  codigo_servico: string | null;
  descricao: string | null;
  valor_servico: number | null;
  valor_liquido: number | null;
  valor_iss: number | null;
  iss_retido: boolean;
  total_retido: number | null;
  cancelada: boolean;
}

export interface EventoNota {
  nsu: number;
  tipo_evento: string | null;
  descricao: string | null;
  dh_evento: string | null;
  cancelamento: boolean;
}

export interface LinhaHistorico {
  id: number;
  job_id: string;
  user_id: number | null;
  inicio: string;
  fim: string | null;
  nsu_inicial: number | null;
  nsu_final: number | null;
  novos_docs: number;
  status: 'EXECUTANDO' | 'PARCIAL' | 'CONCLUIDO' | 'ERRO' | 'CANCELADO' | string;
  mensagem: string | null;
  usuario: { nome_usuario: string } | Array<{ nome_usuario: string }> | null;
}

export interface FiltrosNotas {
  papel: string;
  status: string;
  comp_de: string;
  comp_ate: string;
  q: string;
}

export const FILTROS_VAZIOS: FiltrosNotas = { papel: '', status: '', comp_de: '', comp_ate: '', q: '' };

// ════════════════════════════════════════════════════════════
// FORMATAÇÃO (sempre no horário de Brasília)
// ════════════════════════════════════════════════════════════

const FUSO = 'America/Sao_Paulo';

export const fmtCnpj = (d: string | null | undefined): string => {
  if (!d) return '—';
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return d;
};

export const fmtData = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleDateString('pt-BR', { timeZone: FUSO });
};

export const fmtHora = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime()) ? '' : dt.toLocaleTimeString('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
};

export const fmtDataHora = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime())
    ? iso
    : dt.toLocaleString('pt-BR', { timeZone: FUSO, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const moeda = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
export const fmtMoeda = (v: number | null | undefined): string => moeda.format(Number(v || 0));

/** '2026-08' → '08/2026' */
export const fmtCompetencia = (c: string | null | undefined): string =>
  c && /^\d{4}-\d{2}$/.test(c) ? `${c.slice(5, 7)}/${c.slice(0, 4)}` : (c || '—');

export const fmtInt = (n: number | null | undefined): string => Number(n || 0).toLocaleString('pt-BR');

/**
 * Nome do titular a partir do subject do certificado.
 * O leitor OpenSSL devolve "C=BR, O=ICP-Brasil, ..., CN=EMPRESA LTDA:47463379000130";
 * a v1.1 mostrava só o 1º pedaço ("C=BR"). Aqui: valor do CN, sem o ":CNPJ".
 */
export function titularDoSubject(subject: string | null | undefined): string {
  if (!subject) return '—';
  const m = subject.match(/(?:^|,\s*)CN=([^,]+)/);
  const cn = (m ? m[1] : subject.split(',')[0]).trim();
  return cn.replace(/:\d{11,14}$/, '') || cn;
}

export const nomeUsuario = (u: LinhaHistorico['usuario']): string =>
  (Array.isArray(u) ? u[0]?.nome_usuario : u?.nome_usuario) || '—';

// ════════════════════════════════════════════════════════════
// UTILITÁRIOS
// ════════════════════════════════════════════════════════════

export const dormir = (ms: number) => new Promise<void>(r => window.setTimeout(r, ms));

/**
 * Dispara o download de uma URL assinada do Supabase Storage. A URL já vem com
 * Content-Disposition: attachment (parâmetro download), então o navegador baixa
 * sem sair da página.
 */
export function baixarUrl(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** "E2220 — descrição" a partir de um item de Erros do ADN (nomes de campo tolerantes). */
export function resumirErroAdn(e: unknown): string {
  if (!e || typeof e !== 'object') return String(e);
  const o = e as Record<string, unknown>;
  const cod = o.Codigo ?? o.codigo ?? o.Code ?? '';
  const desc = o.Descricao ?? o.descricao ?? o.Mensagem ?? o.mensagem ?? '';
  const txt = [cod, desc].filter(Boolean).join(' — ');
  return txt || JSON.stringify(o);
}
