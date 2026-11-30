/**
 * lib/nfse/nfse-sync.ts — Sincronização incremental com o ADN (serverless)
 *
 * Port de _executar_sincronizacao (app/main.py) + Storage.salvar_* (app/storage.py).
 *
 * MODELO SERVERLESS: o Python rodava uma thread até o fim do feed; aqui cada
 * chamada ao endpoint processa N lotes dentro de um ORÇAMENTO de tempo e
 * devolve { continuar, job_id, pausa_ms } — o frontend encadeia a próxima
 * chamada com o mesmo job_id até continuar=false.
 *
 * REGRAS DE INTEGRIDADE (manual do ADN + Python):
 *   1. XML gravado no bucket ANTES de avançar o cursor. Falhou qualquer upload
 *      ou gravação do lote → o cursor NÃO anda; a próxima chamada refaz o lote
 *      (tudo é upsert, então refazer é inofensivo).
 *   2. NSU é exclusivo: a próxima página parte do MAIOR NSU recebido (nunca +1).
 *   3. Fim da fila = HTTP 404 ou NENHUM_DOCUMENTO_LOCALIZADO (não é erro).
 *   4. REJEICAO nunca vira "0 notas": vira ERRO com a lista Erros do ADN.
 *   5. Um job por empresa: trava no banco (nfse_adquirir_lock_sync) — duas abas
 *      ou dois usuários não sincronizam a mesma empresa ao mesmo tempo.
 *   6. Cancelamento nos dois sentidos: evento depois da nota (marca a nota já
 *      gravada) e nota depois do evento (já nasce cancelada).
 *
 * Versão: 1.1 — 30/11/2026 — Messias + Claude DEV
 *   v1.1: em REJEICAO, a lista Erros do ADN entra na mensagem (aba Sincronizações).
 *   v1.0: versão inicial
 */

import crypto from 'crypto';
import { AdnError, AdnPrazoError, decodificarArquivoXml } from './nfse-adn-client.js';
import {
  competenciaDe, dataOuNull, digitos, papelDe, parseEvento, parseNfse,
} from './nfse-parser.js';
import { sb } from './nfse-persistencia.js';

export const BUCKET_XML = 'nfse-xml';

/** Não inicia lote novo depois disto (cada lote: 1 GET + até 50 uploads). */
export const ORCAMENTO_MS = 40_000;
/** Nenhuma chamada/espera do ADN passa deste ponto. Folga para maxDuration=120. */
export const PRAZO_REDE_MS = 75_000;
const LOCK_TTL_S = 150;
const CONCORRENCIA_UPLOAD = 6;
const PAUSA_MIN_MS = 1_000;
const PAUSA_MAX_MS = 10_000;

// ─── Contratos ───────────────────────────────────────────────────────────────

/** O que a sincronização precisa do AdnClient (permite teste sem mTLS). */
export interface ClienteLotes {
  pausaMs: number;
  buscarLote(nsu: number, prazo?: number): Promise<{ status: number; corpo: any; bruto: string }>;
}

export interface EmpresaSync { id: string; cnpj: string; nome: string }

export interface LinhaNota {
  empresa_id: string; chave_acesso: string; nsu: number; tipo: 'NFSE'; papel: string;
  numero: string | null; dh_emissao: string | null; dh_processamento: string | null; competencia: string;
  prestador_doc: string | null; prestador_nome: string | null; tomador_doc: string | null; tomador_nome: string | null;
  municipio: string | null; codigo_servico: string | null; descricao: string | null;
  valor_servico: number; valor_liquido: number; valor_iss: number; iss_retido: boolean;
  ret_irrf: number; ret_inss: number; ret_csll: number; ret_pis: number; ret_cofins: number; total_retido: number;
  cancelada: boolean; padrao_nacional: boolean; xml_path: string;
}

export interface LinhaEvento {
  empresa_id: string; chave_nfse: string; nsu: number; tipo_evento: string | null;
  descricao: string | null; dh_evento: string | null; cancelamento: boolean; xml_path: string;
}

/** Acesso a banco + bucket. Produção: storeSupabase(). Testes: implementação em memória. */
export interface SyncStore {
  adquirirLock(empresaId: string, jobId: string, ttlS: number, zerar: boolean): Promise<{ ok: boolean; ultimo_nsu?: number; job_atual?: string | null }>;
  avancarCursor(empresaId: string, jobId: string, nsu: number, ttlS: number): Promise<boolean>;
  liberarLock(empresaId: string, jobId: string): Promise<boolean>;
  logInicio(linha: { job_id: string; empresa_id: string; user_id: number; nsu_inicial: number }): Promise<number | null>;
  logFim(id: number | null, patch: { nsu_final: number; novos_docs: number; status: string; mensagem: string }): Promise<void>;
  salvarXml(caminho: string, xml: string): Promise<void>;
  competenciasDasNotas(empresaId: string, chaves: string[]): Promise<Map<string, string>>;
  chavesComCancelamento(empresaId: string, chaves: string[]): Promise<Set<string>>;
  gravarEventos(linhas: LinhaEvento[]): Promise<void>;
  gravarNotas(linhas: LinhaNota[]): Promise<void>;
  marcarCanceladas(empresaId: string, chaves: string[]): Promise<void>;
}

export interface EntradaSync {
  empresa: EmpresaSync;
  userId: number;
  client: ClienteLotes;
  jobId?: string | null;       // ausente = primeira chamada do job
  doZero?: boolean;            // só vale na primeira chamada
  pausaMs?: number | null;     // devolvido pela chamada anterior
  store?: SyncStore;
  relogio?: () => number;
  dormir?: (ms: number) => Promise<void>;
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
}

// ─── Lote ────────────────────────────────────────────────────────────────────

interface ItemLote { nsu: number; chave: string; tipo: string; tipoEvento: string; xml: string }

const seguro = (s: string, max = 60) => (s || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, max);

function normalizarLote(lote: any[]): ItemLote[] {
  const out: ItemLote[] = [];
  for (const item of lote) {
    const nsu = Number.parseInt(String(item?.NSU ?? ''), 10);
    if (!Number.isFinite(nsu)) continue; // igual ao Python: item sem NSU é ignorado
    let xml: string;
    try {
      xml = decodificarArquivoXml(String(item?.ArquivoXml || ''));
    } catch (e: any) {
      // documento fiscal ilegível NÃO é pulado em silêncio: o lote falha e o cursor fica
      throw new AdnError(`NSU ${nsu}: ArquivoXml ilegível (${e?.message || e}).`);
    }
    out.push({
      nsu,
      chave: digitos(String(item?.ChaveAcesso || '')),
      tipo: String(item?.TipoDocumento || '').toUpperCase(),
      tipoEvento: String(item?.TipoEvento || ''),
      xml,
    });
  }
  return out;
}

async function emParalelo<T>(itens: T[], limite: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  const trabalhadores = Array.from({ length: Math.min(limite, itens.length) }, async () => {
    while (i < itens.length) {
      const atual = itens[i++];
      await fn(atual);
    }
  });
  await Promise.all(trabalhadores);
}

export interface ResultadoLote { maior: number; notas: number; eventos: number; cancelamentos: number }

/** Grava um lote inteiro (bucket + tabelas). Lança erro se qualquer parte falhar. */
export async function processarLote(empresa: EmpresaSync, lote: any[], store: SyncStore): Promise<ResultadoLote> {
  const itens = normalizarLote(lote);
  const cnpj = digitos(empresa.cnpj);
  let maior = 0;

  const notas: LinhaNota[] = [];
  const pendEventos: Array<{ item: ItemLote; ev: ReturnType<typeof parseEvento>; chave: string }> = [];
  const arquivos: Array<{ caminho: string; xml: string }> = [];

  for (const it of itens) {
    maior = Math.max(maior, it.nsu);
    if (it.tipo === 'NFSE') {
      const meta = parseNfse(it.xml, it.chave);
      const comp = competenciaDe(meta);
      const chave = digitos(meta.chave_acesso) || it.chave || `nsu-${it.nsu}`;
      const caminho = `${cnpj}/${comp}/${chave}.xml`;
      arquivos.push({ caminho, xml: it.xml });
      notas.push({
        empresa_id: empresa.id, chave_acesso: chave, nsu: it.nsu, tipo: 'NFSE',
        papel: papelDe(meta, cnpj),
        numero: meta.numero || null,
        dh_emissao: dataOuNull(meta.dh_emissao), dh_processamento: dataOuNull(meta.dh_processamento),
        competencia: comp,
        prestador_doc: meta.prestador_doc || null, prestador_nome: meta.prestador_nome || null,
        tomador_doc: meta.tomador_doc || null, tomador_nome: meta.tomador_nome || null,
        municipio: meta.municipio_prestacao || null, codigo_servico: meta.codigo_servico || null,
        descricao: meta.descricao || null,
        valor_servico: meta.valor_servico, valor_liquido: meta.valor_liquido, valor_iss: meta.valor_iss,
        iss_retido: meta.iss_retido,
        ret_irrf: meta.ret_irrf, ret_inss: meta.ret_inss, ret_csll: meta.ret_csll,
        ret_pis: meta.ret_pis, ret_cofins: meta.ret_cofins, total_retido: meta.total_retido,
        cancelada: false, // definido abaixo, depois de gravar os eventos
        padrao_nacional: meta.xml_padrao_nacional,
        xml_path: caminho,
      });
    } else {
      // EVENTO — e qualquer tipo desconhecido (ex.: DPS) é guardado como evento para não perder
      const ev = parseEvento(it.xml, it.tipoEvento || (it.tipo === 'EVENTO' ? '' : it.tipo));
      pendEventos.push({ item: it, ev, chave: ev.chave_nfse || it.chave || `nsu-${it.nsu}` });
    }
  }

  // Evento vai para a pasta da competência da nota (do lote ou já gravada)
  const compDoLote = new Map(notas.map(n => [n.chave_acesso, n.competencia]));
  const semComp = [...new Set(pendEventos.map(p => p.chave).filter(c => !compDoLote.has(c)))];
  const compDoBanco = semComp.length ? await store.competenciasDasNotas(empresa.id, semComp) : new Map<string, string>();

  const eventos: LinhaEvento[] = pendEventos.map(({ item, ev, chave }) => {
    const comp = compDoLote.get(chave) || compDoBanco.get(chave) || (/^\d{4}-\d{2}/.test(ev.dh_evento) ? ev.dh_evento.slice(0, 7) : 'sem-data');
    const caminho = `${cnpj}/${comp}/eventos/${seguro(chave)}_${seguro(ev.tipo_evento || 'evento', 40)}_${item.nsu}.xml`;
    arquivos.push({ caminho, xml: item.xml });
    return {
      empresa_id: empresa.id, chave_nfse: chave, nsu: item.nsu,
      tipo_evento: ev.tipo_evento || null, descricao: ev.descricao_evento || null,
      dh_evento: dataOuNull(ev.dh_evento), cancelamento: ev.cancelamento, xml_path: caminho,
    };
  });

  // 1) XMLs no bucket ANTES de qualquer índice/cursor
  await emParalelo(arquivos, CONCORRENCIA_UPLOAD, a => store.salvarXml(a.caminho, a.xml));

  // 2) eventos
  if (eventos.length) await store.gravarEventos(dedup(eventos, e => `${e.chave_nfse}|${e.nsu}`));

  // 3) notas — já nascem canceladas se houver evento de cancelamento (deste lote ou anterior)
  const canceladasLote = new Set(eventos.filter(e => e.cancelamento).map(e => e.chave_nfse));
  if (notas.length) {
    const canceladasBanco = await store.chavesComCancelamento(empresa.id, notas.map(n => n.chave_acesso));
    for (const n of notas) n.cancelada = canceladasLote.has(n.chave_acesso) || canceladasBanco.has(n.chave_acesso);
    await store.gravarNotas(dedup(notas, n => `${n.chave_acesso}|${n.nsu}`));
  }

  // 4) evento chegou depois da nota (lotes anteriores) → marca a nota já gravada
  if (canceladasLote.size) await store.marcarCanceladas(empresa.id, [...canceladasLote]);

  return { maior, notas: notas.length, eventos: eventos.length, cancelamentos: canceladasLote.size };
}

function dedup<T>(linhas: T[], chave: (t: T) => string): T[] {
  const m = new Map<string, T>();
  for (const l of linhas) m.set(chave(l), l);
  return [...m.values()];
}

// ─── Invocação ───────────────────────────────────────────────────────────────

export function novoJobId(): string {
  return crypto.randomBytes(6).toString('hex');
}

const limitarPausa = (ms: number | null | undefined) =>
  Math.min(PAUSA_MAX_MS, Math.max(PAUSA_MIN_MS, Number.isFinite(Number(ms)) ? Number(ms) : PAUSA_MIN_MS));

/**
 * Executa UMA invocação do job de sincronização (até ORCAMENTO_MS).
 * Nunca lança: erros viram { success:false, status:'ERRO' } com o detalhe do ADN.
 */
export async function sincronizarInvocacao(e: EntradaSync): Promise<ResultadoSync> {
  const store = e.store ?? storeSupabase();
  const agora = e.relogio ?? Date.now;
  const dormir = e.dormir ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const t0 = agora();
  const primeira = !e.jobId;
  const jobId = e.jobId || novoJobId();
  e.client.pausaMs = limitarPausa(e.pausaMs);

  const base = (): ResultadoSync => ({
    success: true, job_id: jobId, status: 'CONCLUIDO', continuar: false,
    nsu_inicial: 0, nsu_atual: 0, lotes: 0, notas: 0, eventos: 0, cancelamentos: 0,
    pausa_ms: e.client.pausaMs, mensagem: '',
  });

  const lock = await store.adquirirLock(e.empresa.id, jobId, LOCK_TTL_S, primeira && !!e.doZero);
  if (!lock.ok) {
    return {
      ...base(), success: false, status: 'EM_ANDAMENTO',
      mensagem: 'Já existe uma sincronização em andamento para esta empresa (outra aba ou outro usuário). '
        + 'Aguarde terminar ou tente de novo em até 3 minutos.',
    };
  }

  const r = base();
  r.nsu_inicial = r.nsu_atual = Number(lock.ultimo_nsu || 0);
  const logId = await store.logInicio({ job_id: jobId, empresa_id: e.empresa.id, user_id: e.userId, nsu_inicial: r.nsu_inicial });

  try {
    for (;;) {
      if (agora() - t0 > ORCAMENTO_MS) { r.continuar = true; break; }

      const resp = await e.client.buscarLote(r.nsu_atual, t0 + PRAZO_REDE_MS);
      if (resp.status === 404) break;

      const status = resp.corpo?.StatusProcessamento;
      if (status === 'REJEICAO') {
        r.erros_adn = Array.isArray(resp.corpo?.Erros) ? resp.corpo.Erros : [];
        throw new AdnError(`O ADN rejeitou a consulta no NSU ${r.nsu_atual} (REJEICAO).`, resp.status, resp.bruto.slice(0, 2000));
      }
      if (status === 'NENHUM_DOCUMENTO_LOCALIZADO') break;

      const lote: any[] = Array.isArray(resp.corpo?.LoteDFe) ? resp.corpo.LoteDFe : [];
      if (!lote.length) break;

      const res = await processarLote(e.empresa, lote, store);
      r.lotes++; r.notas += res.notas; r.eventos += res.eventos; r.cancelamentos += res.cancelamentos;

      if (res.maior <= r.nsu_atual) break; // feed não avançou: evita loop

      const ok = await store.avancarCursor(e.empresa.id, jobId, res.maior, LOCK_TTL_S);
      if (!ok) throw new Error('Sincronização interrompida (cancelada pelo usuário ou assumida por outro processo) — o cursor não avançou neste lote.');
      r.nsu_atual = res.maior;

      if (agora() - t0 + e.client.pausaMs > ORCAMENTO_MS) { r.continuar = true; break; }
      await dormir(e.client.pausaMs);
    }
    r.status = r.continuar ? 'PARCIAL' : 'CONCLUIDO';
    r.mensagem = r.continuar
      ? `Lote(s) gravado(s) até o NSU ${r.nsu_atual}; continuando…`
      : `Sincronização concluída no NSU ${r.nsu_atual}.`;
  } catch (err: any) {
    if (err instanceof AdnPrazoError) {
      // ADN lento ou limitando (429): o que foi gravado está salvo; retoma na próxima chamada
      r.continuar = true;
      r.status = 'PARCIAL';
      e.client.pausaMs = Math.min(PAUSA_MAX_MS, e.client.pausaMs * 2);
      r.mensagem = `ADN lento ou limitando requisições — retomando a partir do NSU ${r.nsu_atual}.`;
    } else {
      r.success = false;
      r.continuar = false;
      r.status = 'ERRO';
      r.mensagem = err?.message || String(err);
      if (err instanceof AdnError) {
        r.status_adn = err.status ?? null;
        r.corpo_adn = (err.corpo || '').slice(0, 2000);
      }
      // v1.1: a lista Erros do ADN também vai para o histórico (nfse_sync_log.mensagem)
      if (r.erros_adn?.length) {
        r.mensagem += ` Erros do ADN: ${r.erros_adn.map(resumirErroAdn).join(' | ')}`;
      }
    }
  } finally {
    r.pausa_ms = e.client.pausaMs;
    const novos = r.notas + r.eventos;
    await store.logFim(logId, { nsu_final: r.nsu_atual, novos_docs: novos, status: r.status, mensagem: r.mensagem });
    if (!r.continuar) await store.liberarLock(e.empresa.id, jobId);
  }
  return r;
}

/** v1.1: "E2220 — descrição" a partir de um item de Erros (nomes de campo tolerantes). */
function resumirErroAdn(e: unknown): string {
  if (!e || typeof e !== 'object') return String(e);
  const o = e as Record<string, unknown>;
  const cod = o.Codigo ?? o.codigo ?? o.Code ?? '';
  const desc = o.Descricao ?? o.descricao ?? o.Mensagem ?? o.mensagem ?? '';
  const txt = [cod, desc].filter(Boolean).join(' — ');
  return (txt || JSON.stringify(o)).slice(0, 200);
}

// ─── Implementação Supabase ──────────────────────────────────────────────────

function erroSb(contexto: string, error: { message: string } | null): void {
  if (error) throw new Error(`${contexto}: ${error.message}`);
}

export function storeSupabase(): SyncStore {
  const db = sb();
  return {
    async adquirirLock(empresaId, jobId, ttlS, zerar) {
      const { data, error } = await db.rpc('nfse_adquirir_lock_sync', {
        p_empresa_id: empresaId, p_job_id: jobId, p_ttl_segundos: ttlS, p_zerar_cursor: zerar,
      });
      erroSb('Trava de sincronização', error);
      return { ok: !!data?.ok, ultimo_nsu: Number(data?.ultimo_nsu ?? 0), job_atual: data?.job_atual ?? null };
    },

    async avancarCursor(empresaId, jobId, nsu, ttlS) {
      const { data, error } = await db.rpc('nfse_avancar_cursor', {
        p_empresa_id: empresaId, p_job_id: jobId, p_nsu: nsu, p_ttl_segundos: ttlS,
      });
      erroSb('Avançar cursor NSU', error);
      return data === true;
    },

    async liberarLock(empresaId, jobId) {
      const { data, error } = await db.rpc('nfse_liberar_lock_sync', { p_empresa_id: empresaId, p_job_id: jobId });
      if (error) { console.error('[nfse-sync] liberar trava falhou:', error.message); return false; }
      return data === true;
    },

    async logInicio(linha) {
      const { data, error } = await db.from('nfse_sync_log')
        .insert({ ...linha, status: 'EXECUTANDO' })
        .select('id')
        .single();
      if (error) { console.error('[nfse-sync] log início falhou:', error.message); return null; }
      return data.id as number;
    },

    async logFim(id, patch) {
      if (id === null) return;
      const { error } = await db.from('nfse_sync_log')
        .update({ ...patch, mensagem: patch.mensagem.slice(0, 1000), fim: new Date().toISOString() })
        .eq('id', id);
      if (error) console.error('[nfse-sync] log fim falhou:', error.message);
    },

    async salvarXml(caminho, xml) {
      const { error } = await db.storage.from(BUCKET_XML).upload(caminho, Buffer.from(xml, 'utf8'), {
        contentType: 'application/xml; charset=utf-8',
        upsert: true,
      });
      erroSb(`Upload do XML ${caminho}`, error);
    },

    async competenciasDasNotas(empresaId, chaves) {
      const { data, error } = await db.from('nfse_documentos')
        .select('chave_acesso, competencia')
        .eq('empresa_id', empresaId).eq('tipo', 'NFSE')
        .in('chave_acesso', chaves);
      erroSb('Competência das notas', error);
      return new Map((data || []).map((d: any) => [d.chave_acesso as string, d.competencia as string]));
    },

    async chavesComCancelamento(empresaId, chaves) {
      const { data, error } = await db.from('nfse_eventos')
        .select('chave_nfse')
        .eq('empresa_id', empresaId).eq('cancelamento', true)
        .in('chave_nfse', chaves);
      erroSb('Eventos de cancelamento', error);
      return new Set((data || []).map((d: any) => d.chave_nfse as string));
    },

    async gravarEventos(linhas) {
      const { error } = await db.from('nfse_eventos').upsert(linhas, { onConflict: 'empresa_id,chave_nfse,nsu' });
      erroSb('Gravar eventos', error);
    },

    async gravarNotas(linhas) {
      const { error } = await db.from('nfse_documentos').upsert(linhas, { onConflict: 'empresa_id,chave_acesso,tipo,nsu' });
      erroSb('Gravar notas', error);
    },

    async marcarCanceladas(empresaId, chaves) {
      const { error } = await db.from('nfse_documentos')
        .update({ cancelada: true })
        .eq('empresa_id', empresaId).eq('tipo', 'NFSE').eq('cancelada', false)
        .in('chave_acesso', chaves);
      erroSb('Marcar canceladas', error);
    },
  };
}
