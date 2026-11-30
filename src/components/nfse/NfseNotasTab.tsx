/**
 * NfseNotasTab.tsx — Aba "Notas fiscais" do módulo FINANCEIRO › NFS-e Nacional
 *
 * Caminho: src/components/nfse/NfseNotasTab.tsx
 * Versão: 1.0 — 30/11/2026 — Messias + Claude DEV (mockup aprovado em 30/11/2026)
 *
 * • Filtros: empresa, papel, status, competência (de/até) e busca livre.
 * • Totais do filtro (RPC nfse_listar_documentos — somatórios no Postgres).
 * • MARCAÇÃO PARA DOWNLOAD (pedido do Messias na aprovação do mockup):
 *     - caixa por nota; caixa do cabeçalho marca/desmarca a página;
 *     - as marcações persistem ao trocar de página;
 *     - com a página inteira marcada, oferece "marcar todas as N do filtro";
 *     - "Baixar marcadas (ZIP)" leva só as marcadas (com os eventos, opcional).
 *   Trocar de empresa ou de filtro limpa as marcações (evita baixar nota que
 *   não está mais visível).
 * • XML individual, ZIP do filtro e planilha XLSX do filtro — todos via URL
 *   assinada do bucket (limite de 4,5 MB de resposta da Vercel).
 *
 * Regra #12: toda chamada via backend (/api/nfse).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { User } from '@/types';
import { useCrmApi } from '../crm/shared/hooks/useCrmApi';
import {
  FILTROS_VAZIOS, baixarUrl, fmtCnpj, fmtCompetencia, fmtData, fmtHora, fmtInt, fmtMoeda,
  type EmpresaResumo, type EventoNota, type FiltrosNotas, type NotaItem, type ResumoDocumentos,
} from './NfseShared';

const POR_PAGINA = 50;
const MAX_ZIP = 3000;

interface Props {
  currentUser: User;
  empresas: EmpresaResumo[];
  empresaId: string | null;
  onEmpresaChange: (id: string) => void;
  /** muda quando uma sincronização termina → recarrega a lista */
  versaoDados: number;
  avisar: (tipo: 'ok' | 'erro', msg: string) => void;
}

interface RespLista { success: boolean; total: number; resumo: ResumoDocumentos; itens: NotaItem[]; offset: number; error?: string }
interface RespArquivo { success: boolean; url?: string; nome?: string; total?: number; faltando?: number; error?: string }

type EstadoEventos = EventoNota[] | 'carregando' | { erro: string };

const PAPEL_LABEL: Record<string, { txt: string; cls: string }> = {
  EMITIDA: { txt: 'EMITIDA', cls: 'bg-emerald-50 text-emerald-700' },
  TOMADA: { txt: 'TOMADA', cls: 'bg-blue-50 text-blue-700' },
  INTERMEDIARIA: { txt: 'INTERMED.', cls: 'bg-gray-100 text-gray-600' },
  OUTRO: { txt: 'OUTRO', cls: 'bg-gray-100 text-gray-600' },
};

const NfseNotasTab: React.FC<Props> = ({ currentUser, empresas, empresaId, onEmpresaChange, versaoDados, avisar }) => {
  const { get, post } = useCrmApi('/api/nfse');

  const [filtros, setFiltros] = useState<FiltrosNotas>(FILTROS_VAZIOS);
  const [buscaDigitada, setBuscaDigitada] = useState('');
  const [offset, setOffset] = useState(0);
  const [dados, setDados] = useState<RespLista | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  // marcação para download
  const [marcadas, setMarcadas] = useState<Set<string>>(new Set());
  const [todasDoFiltro, setTodasDoFiltro] = useState(false);
  const [incluirEventos, setIncluirEventos] = useState(true);
  /** 'marcadas' | 'filtro' | 'xlsx' | 'xml:<chave>' | null */
  const [exportando, setExportando] = useState<string | null>(null);

  const [eventos, setEventos] = useState<Record<string, EstadoEventos>>({});

  const empresa = useMemo(() => empresas.find(e => e.id === empresaId) || null, [empresas, empresaId]);

  // busca com debounce (400 ms)
  useEffect(() => {
    const t = window.setTimeout(() => setFiltros(f => (f.q === buscaDigitada.trim() ? f : { ...f, q: buscaDigitada.trim() })), 400);
    return () => window.clearTimeout(t);
  }, [buscaDigitada]);

  // empresa ou filtro mudou → página 1 e marcações limpas
  useEffect(() => {
    setOffset(0);
    setMarcadas(new Set());
    setTodasDoFiltro(false);
    setEventos({});
  }, [empresaId, filtros]);

  // só a resposta da requisição mais recente é aplicada (troca rápida de filtro/página)
  const seq = useRef(0);

  const carregar = useCallback(async () => {
    if (!empresaId) return;
    const meu = ++seq.current;
    setCarregando(true);
    setErro(null);
    const r = await get<RespLista>('listar_documentos', {
      user_id: currentUser.id, empresa_id: empresaId,
      papel: filtros.papel, status: filtros.status, comp_de: filtros.comp_de, comp_ate: filtros.comp_ate, q: filtros.q,
      limite: POR_PAGINA, offset,
    });
    if (meu !== seq.current) return;
    setCarregando(false);
    if (r.ok && r.data?.success) setDados(r.data);
    else { setDados(null); setErro(r.data?.error || r.error || 'Falha ao carregar as notas'); }
  }, [get, currentUser.id, empresaId, filtros, offset]);

  useEffect(() => { carregar(); }, [carregar, versaoDados]);

  const itens = dados?.itens || [];
  const total = dados?.total || 0;
  /** offset da página QUE CHEGOU (não o pedido) — rótulo e marcação não podem adiantar a troca de página */
  const offsetExibido = dados?.offset ?? 0;
  const bloqueado = carregando; // durante a carga as linhas na tela são da página anterior
  const resumo = dados?.resumo;
  const temFiltro = !!(filtros.papel || filtros.status || filtros.comp_de || filtros.comp_ate || filtros.q);

  // ── marcação ──
  const qtdMarcadas = todasDoFiltro ? total : marcadas.size;
  const paginaToda = itens.length > 0 && itens.every(i => marcadas.has(i.chave_acesso));
  const paginaParcial = !paginaToda && itens.some(i => marcadas.has(i.chave_acesso));
  const checkCabecalho = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (checkCabecalho.current) checkCabecalho.current.indeterminate = !todasDoFiltro && paginaParcial;
  }, [paginaParcial, todasDoFiltro]);

  const alternar = (chave: string) => {
    if (todasDoFiltro) {
      // sai do modo "todas do filtro" mantendo a página atual marcada, menos a clicada
      setTodasDoFiltro(false);
      setMarcadas(new Set(itens.map(i => i.chave_acesso).filter(c => c !== chave)));
      return;
    }
    setMarcadas(prev => {
      const n = new Set(prev);
      if (n.has(chave)) n.delete(chave); else n.add(chave);
      return n;
    });
  };

  const alternarPagina = () => {
    if (todasDoFiltro) { setTodasDoFiltro(false); setMarcadas(new Set()); return; }
    setMarcadas(prev => {
      const n = new Set(prev);
      if (paginaToda) itens.forEach(i => n.delete(i.chave_acesso));
      else itens.forEach(i => n.add(i.chave_acesso));
      return n;
    });
  };

  const limparMarcacao = () => { setMarcadas(new Set()); setTodasDoFiltro(false); };

  // ── downloads ──
  const filtrosBody = { papel: filtros.papel, status: filtros.status, comp_de: filtros.comp_de, comp_ate: filtros.comp_ate, q: filtros.q };

  const baixarZip = async (modo: 'marcadas' | 'filtro') => {
    if (!empresaId) return;
    const usarFiltro = modo === 'filtro' || todasDoFiltro;
    const qtd = usarFiltro ? total : marcadas.size;
    if (!qtd) return avisar('erro', 'Nenhuma nota marcada.');
    if (qtd > MAX_ZIP) return avisar('erro', `O ZIP aceita até ${fmtInt(MAX_ZIP)} notas por vez (${fmtInt(qtd)} escolhidas). Reduza o período de competência.`);
    setExportando(modo);
    const r = await post<RespArquivo>('exportar_zip', {
      user_id: currentUser.id, empresa_id: empresaId, incluir_eventos: incluirEventos,
      ...(usarFiltro ? { filtros: filtrosBody } : { chaves: [...marcadas] }),
    });
    setExportando(null);
    if (r.ok && r.data?.success && r.data.url) {
      baixarUrl(r.data.url);
      const falt = r.data.faltando ? ` — atenção: ${r.data.faltando} XML(s) não encontrado(s), listados no LEIA-ME do ZIP` : '';
      avisar(r.data.faltando ? 'erro' : 'ok', `ZIP com ${fmtInt(r.data.total)} nota(s) gerado: ${r.data.nome}${falt}`);
    } else avisar('erro', r.data?.error || r.error || 'Falha ao gerar o ZIP');
  };

  const baixarXlsx = async () => {
    if (!empresaId) return;
    setExportando('xlsx');
    const r = await post<RespArquivo>('exportar_xlsx', { user_id: currentUser.id, empresa_id: empresaId, filtros: filtrosBody });
    setExportando(null);
    if (r.ok && r.data?.success && r.data.url) {
      baixarUrl(r.data.url);
      avisar('ok', `Planilha com ${fmtInt(r.data.total)} nota(s) gerada: ${r.data.nome}`);
    } else avisar('erro', r.data?.error || r.error || 'Falha ao gerar a planilha');
  };

  const baixarXml = async (chave: string) => {
    if (!empresaId) return;
    setExportando(`xml:${chave}`);
    const r = await post<RespArquivo>('baixar_xml', { user_id: currentUser.id, empresa_id: empresaId, chave });
    setExportando(null);
    if (r.ok && r.data?.success && r.data.url) baixarUrl(r.data.url);
    else avisar('erro', r.data?.error || r.error || 'Falha ao baixar o XML');
  };

  const alternarEventos = async (chave: string) => {
    if (eventos[chave]) { setEventos(prev => { const n = { ...prev }; delete n[chave]; return n; }); return; }
    if (!empresaId) return;
    setEventos(prev => ({ ...prev, [chave]: 'carregando' }));
    const r = await get<{ success: boolean; eventos: EventoNota[]; error?: string }>('eventos_nota', {
      user_id: currentUser.id, empresa_id: empresaId, chave,
    });
    setEventos(prev => ({
      ...prev,
      [chave]: r.ok && r.data?.success ? r.data.eventos : { erro: r.data?.error || r.error || 'Falha ao carregar eventos' },
    }));
  };

  // ════════════════════════════════════════════════════════════
  // RENDER
  // ════════════════════════════════════════════════════════════

  if (!empresas.length) {
    return <div className="rounded-md border border-gray-200 bg-white p-6 text-center text-gray-500 text-sm">Nenhuma empresa cadastrada.</div>;
  }

  const sel = 'px-2.5 py-2 text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-[#533738]';
  const btnOut = 'px-3 py-1.5 text-xs rounded-md border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 disabled:opacity-50 whitespace-nowrap';
  const ate = Math.min(offsetExibido + itens.length, total);

  return (
    <div className="space-y-3">
      {/* Filtros */}
      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-gray-200 bg-white p-3">
        <label className="text-xs text-gray-500">Empresa
          <select className={`${sel} block mt-1 font-semibold`} value={empresaId || ''} onChange={e => onEmpresaChange(e.target.value)}>
            {empresas.map(e => <option key={e.id} value={e.id}>{e.nome}</option>)}
          </select>
        </label>
        <label className="text-xs text-gray-500">Papel
          <select className={`${sel} block mt-1`} value={filtros.papel} onChange={e => setFiltros(f => ({ ...f, papel: e.target.value }))}>
            <option value="">Todas</option><option value="EMITIDA">Emitidas</option><option value="TOMADA">Tomadas</option>
            <option value="INTERMEDIARIA">Intermediário</option><option value="OUTRO">Outros</option>
          </select>
        </label>
        <label className="text-xs text-gray-500">Status
          <select className={`${sel} block mt-1`} value={filtros.status} onChange={e => setFiltros(f => ({ ...f, status: e.target.value }))}>
            <option value="">Todas</option><option value="ativa">Ativas</option><option value="cancelada">Canceladas</option>
          </select>
        </label>
        <label className="text-xs text-gray-500">Competência de
          <input type="month" className={`${sel} block mt-1`} value={filtros.comp_de} onChange={e => setFiltros(f => ({ ...f, comp_de: e.target.value }))} />
        </label>
        <label className="text-xs text-gray-500">até
          <input type="month" className={`${sel} block mt-1`} value={filtros.comp_ate} onChange={e => setFiltros(f => ({ ...f, comp_ate: e.target.value }))} />
        </label>
        <label className="text-xs text-gray-500 flex-1 min-w-[220px]">Busca
          <input
            type="search"
            className={`${sel} block mt-1 w-full`}
            placeholder="Número, prestador/tomador, CNPJ, descrição ou chave…"
            value={buscaDigitada}
            onChange={e => setBuscaDigitada(e.target.value)}
          />
        </label>
        <button className={btnOut} disabled={!temFiltro && !buscaDigitada} onClick={() => { setFiltros(FILTROS_VAZIOS); setBuscaDigitada(''); }}>
          Limpar
        </button>
      </div>

      {/* Totais do filtro */}
      {resumo && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="text-[11px] uppercase tracking-wide text-gray-500">Emitidas (ativas)</div>
            <div className="text-xl font-bold text-gray-800">{fmtInt(resumo.emitidas)}</div>
            <div className="text-xs text-gray-500">{fmtMoeda(resumo.valor_emitidas)}</div>
          </div>
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="text-[11px] uppercase tracking-wide text-gray-500">Tomadas (ativas)</div>
            <div className="text-xl font-bold text-gray-800">{fmtInt(resumo.tomadas)}</div>
            <div className="text-xs text-gray-500">{fmtMoeda(resumo.valor_tomadas)}</div>
          </div>
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="text-[11px] uppercase tracking-wide text-gray-500">Canceladas</div>
            <div className="text-xl font-bold text-red-700">{fmtInt(resumo.canceladas)}</div>
            <div className="text-xs text-gray-500">fora dos totais</div>
          </div>
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="text-[11px] uppercase tracking-wide text-gray-500">Com retenção (ativas)</div>
            <div className="text-xl font-bold text-amber-700">{fmtInt(resumo.com_retencao)}</div>
            <div className="text-xs text-gray-500">{fmtMoeda(resumo.total_retido)} retidos</div>
          </div>
        </div>
      )}

      {/* Barra de marcação e downloads */}
      <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
        <span>
          <b>{fmtInt(qtdMarcadas)}</b> marcada(s) para download
          {qtdMarcadas > 0 && <button className="ml-2 text-xs underline text-gray-500 hover:text-gray-800" onClick={limparMarcacao}>limpar</button>}
        </span>
        <label className="ml-2 text-xs text-gray-600 flex items-center gap-1">
          <input type="checkbox" checked={incluirEventos} onChange={e => setIncluirEventos(e.target.checked)} />
          incluir eventos no ZIP
        </label>
        <div className="ml-auto flex flex-wrap gap-2">
          <button
            className="px-3 py-1.5 text-xs rounded-md bg-[#533738] text-white hover:bg-[#6d4a4b] disabled:opacity-50 whitespace-nowrap"
            disabled={!qtdMarcadas || !!exportando}
            onClick={() => baixarZip('marcadas')}
          >
            {exportando === 'marcadas' ? <><i className="fa-solid fa-spinner fa-spin mr-1"></i>Gerando ZIP…</> : <><i className="fa-solid fa-download mr-1"></i>Baixar marcadas (ZIP)</>}
          </button>
          <button className={btnOut} disabled={!total || !!exportando} onClick={() => baixarZip('filtro')}>
            {exportando === 'filtro' ? <><i className="fa-solid fa-spinner fa-spin mr-1"></i>Gerando ZIP…</> : <><i className="fa-solid fa-file-zipper mr-1"></i>ZIP de todas do filtro ({fmtInt(total)})</>}
          </button>
          <button className={btnOut} disabled={!total || !!exportando} onClick={baixarXlsx}>
            {exportando === 'xlsx' ? <><i className="fa-solid fa-spinner fa-spin mr-1"></i>Gerando planilha…</> : <><i className="fa-solid fa-file-excel mr-1"></i>Planilha XLSX do filtro</>}
          </button>
        </div>
      </div>

      {/* Faixa "marcar todas do filtro" */}
      {itens.length > 0 && total > itens.length && (paginaToda || todasDoFiltro) && (
        <div className="rounded-md border border-[#d9c7c7] bg-[#faf5f5] px-3 py-2 text-sm text-[#533738] flex items-center gap-3">
          {todasDoFiltro ? (
            <>Todas as <b>{fmtInt(total)}</b> notas do filtro estão marcadas.
              <button className="underline text-xs" onClick={limparMarcacao}>Desmarcar todas</button></>
          ) : (
            <>As {itens.length} notas desta página estão marcadas.
              <button className="underline text-xs font-semibold" onClick={() => setTodasDoFiltro(true)}>Marcar todas as {fmtInt(total)} notas do filtro</button></>
          )}
        </div>
      )}

      {/* Tabela */}
      {erro ? (
        <div className="rounded-md border border-red-300 bg-red-50 text-red-800 px-4 py-3 text-sm flex items-center justify-between">
          <span><i className="fa-solid fa-triangle-exclamation mr-2"></i>{erro}</span>
          <button className={btnOut} onClick={carregar}>Tentar de novo</button>
        </div>
      ) : (
        <div className={`rounded-lg border border-gray-200 bg-white overflow-x-auto transition-opacity ${bloqueado && itens.length ? 'opacity-50' : ''}`}>
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-[11px] uppercase text-gray-600">
              <tr>
                <th className="px-3 py-2 text-center w-8">
                  <input
                    ref={checkCabecalho}
                    type="checkbox"
                    title="Marcar/desmarcar esta página"
                    checked={todasDoFiltro || paginaToda}
                    disabled={!itens.length || bloqueado}
                    onChange={alternarPagina}
                  />
                </th>
                <th className="px-3 py-2 text-left">Compet.</th>
                <th className="px-3 py-2 text-left">Emissão</th>
                <th className="px-3 py-2 text-left">Número</th>
                <th className="px-3 py-2 text-left">Papel</th>
                <th className="px-3 py-2 text-left">Contraparte</th>
                <th className="px-3 py-2 text-right">Valor serviço</th>
                <th className="px-3 py-2 text-right">Retido</th>
                <th className="px-3 py-2 text-left">Status</th>
                <th className="px-3 py-2 text-center">Ações</th>
              </tr>
            </thead>
            <tbody>
              {carregando && !itens.length && (
                <tr><td colSpan={10} className="px-3 py-6 text-center text-gray-500"><i className="fa-solid fa-spinner fa-spin mr-2"></i>Carregando notas…</td></tr>
              )}
              {!carregando && !itens.length && (
                <tr><td colSpan={10} className="px-3 py-6 text-center text-gray-500">
                  {temFiltro
                    ? 'Nenhuma nota com estes filtros.'
                    : `Nenhuma nota na base para ${empresa?.nome || 'esta empresa'}. Conecte e sincronize na aba Empresas.`}
                </td></tr>
              )}
              {itens.map(n => {
                const marcada = todasDoFiltro || marcadas.has(n.chave_acesso);
                const papel = PAPEL_LABEL[n.papel || 'OUTRO'] || PAPEL_LABEL.OUTRO;
                const contraNome = n.papel === 'TOMADA' ? n.prestador_nome : n.papel === 'EMITIDA' ? n.tomador_nome : (n.prestador_nome || n.tomador_nome);
                const contraDoc = n.papel === 'TOMADA' ? n.prestador_doc : n.papel === 'EMITIDA' ? n.tomador_doc : (n.prestador_doc || n.tomador_doc);
                const ev = eventos[n.chave_acesso];
                const retido = !n.cancelada && Number(n.total_retido || 0) > 0;
                return (
                  <React.Fragment key={n.id}>
                    <tr className={`border-t border-gray-100 ${n.cancelada ? 'bg-red-50' : marcada ? 'bg-[#faf5f5]' : 'hover:bg-gray-50'}`}>
                      <td className="px-3 py-2 text-center">
                        <input type="checkbox" checked={marcada} disabled={bloqueado} onChange={() => alternar(n.chave_acesso)} title="Marcar para download" />
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{fmtCompetencia(n.competencia)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{fmtData(n.dh_emissao || n.dh_processamento)}
                        <div className="text-[11px] text-gray-500">{fmtHora(n.dh_emissao || n.dh_processamento)}</div>
                      </td>
                      <td className={`px-3 py-2 ${n.cancelada ? 'line-through text-gray-500' : ''}`}>{n.numero || '—'}</td>
                      <td className="px-3 py-2"><span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${papel.cls}`}>{papel.txt}</span></td>
                      <td className="px-3 py-2 max-w-[280px]">
                        <div className="truncate" title={contraNome || ''}>{contraNome || '—'}</div>
                        <div className="text-[11px] text-gray-500">{fmtCnpj(contraDoc)}</div>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">{fmtMoeda(n.valor_servico)}</td>
                      <td className={`px-3 py-2 text-right whitespace-nowrap ${retido ? 'text-amber-700 font-semibold' : 'text-gray-400'}`}>
                        {retido ? fmtMoeda(n.total_retido) : '—'}
                      </td>
                      <td className="px-3 py-2">
                        {n.cancelada
                          ? <span className="text-xs font-semibold text-red-700">Cancelada</span>
                          : <span className="text-xs font-semibold text-green-700">Ativa</span>}
                      </td>
                      <td className="px-3 py-2 text-center whitespace-nowrap">
                        <button className={btnOut} disabled={!!exportando} onClick={() => baixarXml(n.chave_acesso)} title="Baixar o XML desta nota">
                          {exportando === `xml:${n.chave_acesso}` ? <i className="fa-solid fa-spinner fa-spin"></i> : 'XML'}
                        </button>{' '}
                        <button className={`${btnOut} ${ev ? 'border-amber-400' : ''}`} onClick={() => alternarEventos(n.chave_acesso)}>
                          Eventos {ev ? '▴' : '▾'}
                        </button>
                      </td>
                    </tr>
                    {ev && (
                      <tr className="bg-amber-50 text-xs text-amber-900">
                        <td></td>
                        <td colSpan={9} className="px-3 py-2">
                          {ev === 'carregando' && <><i className="fa-solid fa-spinner fa-spin mr-1"></i>Carregando eventos…</>}
                          {!Array.isArray(ev) && ev !== 'carregando' && <span className="text-red-700">{ev.erro}</span>}
                          {Array.isArray(ev) && !ev.length && 'Nenhum evento registrado para esta nota.'}
                          {Array.isArray(ev) && ev.map(x => (
                            <div key={x.nsu}>
                              <b>{x.tipo_evento || 'evento'}{x.descricao ? ` — ${x.descricao}` : ''}</b>
                              {' · '}{fmtData(x.dh_evento)} {fmtHora(x.dh_evento)} · NSU {x.nsu}
                              {x.cancelamento && <span className="ml-2 font-semibold text-red-700">(cancela a nota)</span>}
                            </div>
                          ))}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Paginação */}
      {total > 0 && (
        <div className="flex items-center justify-between text-xs text-gray-500">
          <span>
            {fmtInt(offsetExibido + 1)}–{fmtInt(ate)} de {fmtInt(total)} notas · ordenadas pela emissão (mais recentes primeiro)
            {carregando && <i className="fa-solid fa-spinner fa-spin ml-2"></i>}
          </span>
          <span className="flex gap-2">
            <button className={btnOut} disabled={offset === 0 || carregando} onClick={() => setOffset(o => Math.max(0, o - POR_PAGINA))}>‹ Anterior</button>
            <button className={btnOut} disabled={ate >= total || carregando} onClick={() => setOffset(o => o + POR_PAGINA)}>Próxima ›</button>
          </span>
        </div>
      )}
    </div>
  );
};

export default NfseNotasTab;
