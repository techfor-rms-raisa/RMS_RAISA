/**
 * NfseSincronizacoesTab.tsx — Aba "Sincronizações" do módulo FINANCEIRO › NFS-e Nacional
 *
 * Caminho: src/components/nfse/NfseSincronizacoesTab.tsx
 * Versão: 1.0 — 30/11/2026 — Messias + Claude DEV (mockup aprovado em 30/11/2026)
 *
 * Cada sincronização roda em várias chamadas curtas (limite de tempo da Vercel) e
 * cada chamada grava uma linha em nfse_sync_log. Esta aba AGRUPA as linhas pelo
 * job_id: uma linha por sincronização, com NSU inicial → final, documentos novos
 * somados e o status da última chamada.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { User } from '@/types';
import { useCrmApi } from '../crm/shared/hooks/useCrmApi';
import { fmtDataHora, fmtInt, nomeUsuario, type EmpresaResumo, type LinhaHistorico } from './NfseShared';

interface Props {
  currentUser: User;
  empresas: EmpresaResumo[];
  empresaId: string | null;
  onEmpresaChange: (id: string) => void;
  versaoDados: number;
}

interface Job {
  job_id: string;
  inicio: string;
  fim: string | null;
  usuario: string;
  nsu_inicial: number;
  nsu_final: number;
  novos: number;
  chamadas: number;
  status: 'ANDAMENTO' | 'INTERROMPIDA' | 'CONCLUIDO' | 'ERRO' | 'CANCELADO';
  mensagem: string;
}

/** Sem nova chamada há mais de 3 min (trava de 150 s já expirou) = interrompida (aba fechada). */
const LIMITE_ANDAMENTO_MS = 3 * 60 * 1000;

function agrupar(linhas: LinhaHistorico[]): Job[] {
  const porJob = new Map<string, LinhaHistorico[]>();
  for (const l of linhas) {
    if (!porJob.has(l.job_id)) porJob.set(l.job_id, []);
    porJob.get(l.job_id)!.push(l);
  }
  const jobs: Job[] = [];
  for (const [job_id, ls] of porJob) {
    const ord = [...ls].sort((a, b) => a.id - b.id);
    const ultima = ord[ord.length - 1];
    const execs = ord.filter(l => l.status !== 'CANCELADO');
    let status: Job['status'];
    if (ultima.status === 'EXECUTANDO' || ultima.status === 'PARCIAL') {
      const ref = Date.parse(ultima.fim || ultima.inicio);
      status = Date.now() - ref < LIMITE_ANDAMENTO_MS ? 'ANDAMENTO' : 'INTERROMPIDA';
    } else status = (ultima.status as Job['status']);
    jobs.push({
      job_id,
      inicio: ord[0].inicio,
      fim: ultima.fim,
      usuario: nomeUsuario(ord[0].usuario),
      nsu_inicial: Math.min(...ord.map(l => Number(l.nsu_inicial ?? 0))),
      nsu_final: Math.max(...ord.map(l => Number(l.nsu_final ?? l.nsu_inicial ?? 0))),
      novos: execs.reduce((s, l) => s + Number(l.novos_docs || 0), 0),
      chamadas: execs.length,
      status,
      mensagem: ultima.mensagem || '',
    });
  }
  return jobs.sort((a, b) => Date.parse(b.inicio) - Date.parse(a.inicio));
}

const PILL: Record<Job['status'], { txt: string; cls: string }> = {
  ANDAMENTO: { txt: 'Em andamento', cls: 'bg-blue-100 text-blue-800' },
  INTERROMPIDA: { txt: 'Interrompida', cls: 'bg-amber-100 text-amber-800' },
  CONCLUIDO: { txt: 'Concluída', cls: 'bg-green-100 text-green-800' },
  ERRO: { txt: 'Erro', cls: 'bg-red-100 text-red-800' },
  CANCELADO: { txt: 'Cancelada', cls: 'bg-gray-200 text-gray-700' },
};

const NfseSincronizacoesTab: React.FC<Props> = ({ currentUser, empresas, empresaId, onEmpresaChange, versaoDados }) => {
  const { get } = useCrmApi('/api/nfse');
  const [linhas, setLinhas] = useState<LinhaHistorico[]>([]);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  const carregar = useCallback(async () => {
    if (!empresaId) return;
    setCarregando(true);
    setErro(null);
    const r = await get<{ success: boolean; historico: LinhaHistorico[]; error?: string }>('historico_sincronizacao', {
      user_id: currentUser.id, empresa_id: empresaId,
    });
    setCarregando(false);
    if (r.ok && r.data?.success) setLinhas(r.data.historico || []);
    else { setLinhas([]); setErro(r.data?.error || r.error || 'Falha ao carregar o histórico'); }
  }, [get, currentUser.id, empresaId]);

  useEffect(() => { carregar(); }, [carregar, versaoDados]);

  const jobs = useMemo(() => agrupar(linhas), [linhas]);

  if (!empresas.length) {
    return <div className="rounded-md border border-gray-200 bg-white p-6 text-center text-gray-500 text-sm">Nenhuma empresa cadastrada.</div>;
  }

  return (
    <div className="space-y-3">
      <div className="flex items-end gap-2 rounded-lg border border-gray-200 bg-white p-3">
        <label className="text-xs text-gray-500">Empresa
          <select
            className="block mt-1 px-2.5 py-2 text-sm font-semibold border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-[#533738]"
            value={empresaId || ''}
            onChange={e => onEmpresaChange(e.target.value)}
          >
            {empresas.map(e => <option key={e.id} value={e.id}>{e.nome}</option>)}
          </select>
        </label>
        <button
          onClick={carregar}
          className="ml-auto px-3 py-2 text-xs rounded-md border border-gray-300 bg-white hover:bg-gray-50 text-gray-700"
        >
          <i className={`fa-solid fa-rotate mr-1 ${carregando ? 'fa-spin' : ''}`}></i>Atualizar
        </button>
      </div>

      {erro ? (
        <div className="rounded-md border border-red-300 bg-red-50 text-red-800 px-4 py-3 text-sm">
          <i className="fa-solid fa-triangle-exclamation mr-2"></i>{erro}
        </div>
      ) : (
        <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-[11px] uppercase text-gray-600">
              <tr>
                <th className="px-3 py-2 text-left">Início</th>
                <th className="px-3 py-2 text-left">Usuário</th>
                <th className="px-3 py-2 text-left">NSU</th>
                <th className="px-3 py-2 text-right">Novos docs</th>
                <th className="px-3 py-2 text-left">Status</th>
                <th className="px-3 py-2 text-left">Mensagem</th>
              </tr>
            </thead>
            <tbody>
              {carregando && !jobs.length && (
                <tr><td colSpan={6} className="px-3 py-6 text-center text-gray-500"><i className="fa-solid fa-spinner fa-spin mr-2"></i>Carregando…</td></tr>
              )}
              {!carregando && !jobs.length && (
                <tr><td colSpan={6} className="px-3 py-6 text-center text-gray-500">Nenhuma sincronização registrada para esta empresa.</td></tr>
              )}
              {jobs.map(j => (
                <tr key={j.job_id} className="border-t border-gray-100 align-top">
                  <td className="px-3 py-2 whitespace-nowrap">{fmtDataHora(j.inicio)}</td>
                  <td className="px-3 py-2">{j.usuario}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{fmtInt(j.nsu_inicial)} → {fmtInt(j.nsu_final)}</td>
                  <td className="px-3 py-2 text-right">{fmtInt(j.novos)}</td>
                  <td className="px-3 py-2"><span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${PILL[j.status].cls}`}>{PILL[j.status].txt}</span></td>
                  <td className="px-3 py-2 text-gray-700">
                    <span className="break-words">{j.mensagem || '—'}</span>
                    {j.chamadas > 1 && <span className="ml-1 text-[11px] italic text-gray-500">({j.chamadas} chamadas agrupadas)</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-gray-500">
        Cada sincronização é feita em várias chamadas curtas (limite de tempo do servidor); esta aba agrupa as chamadas de uma mesma sincronização numa linha.
      </p>
    </div>
  );
};

export default NfseSincronizacoesTab;
