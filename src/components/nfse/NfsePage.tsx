/**
 * NfsePage.tsx — Módulo FINANCEIRO › NFS-e Nacional
 *
 * Caminho: src/components/nfse/NfsePage.tsx
 * Versão: 2.0 — 30/11/2026 — Messias + Claude DEV (mockup_nfse_v2.html aprovado em 30/11/2026)
 *   v2.0: abas Empresas | Notas fiscais | Sincronizações.
 *         • Sincronizar / Ressincronizar do zero: o frontend ENCADEIA chamadas ao
 *           backend (cada uma processa ~40 s de lotes) enquanto continuar=true,
 *           com barra de progresso, Cancelar e parada automática após 5 chamadas
 *           seguidas sem lote novo (ADN instável). Aviso ao fechar a aba no meio.
 *         • Card: titular pelo CN do certificado (a v1.1 mostrava "C=BR"), linha
 *           da última sincronização, selo "Sincronizando" (também de outra sessão),
 *           resposta bruta do ADN recolhida em "Diagnóstico".
 *         • Erro ao carregar ≠ lista vazia (a v1.1 dizia "Nenhuma empresa
 *           cadastrada" quando a API falhava).
 *         • Rodapé do spike removido.
 *         • Campos de senha dentro de <form> (Enter conecta/salva).
 *         • Aba Notas fiscais (NfseNotasTab.tsx) com marcação de notas para
 *           download; aba Sincronizações (NfseSincronizacoesTab.tsx).
 *   v1.1: FIX loop infinito de requisições — `carregar` dependia do objeto `api`
 *         (novo a cada render do useCrmApi); agora depende de `get`/`post` (estáveis).
 *   v1.0: versão inicial (spike)
 *
 * Segurança (decisão Messias 30/11/2026):
 *   • A senha do certificado fica SÓ em estado React (memória) — nunca em
 *     localStorage/sessionStorage. Fechou a aba, acabou a sessão.
 *   • Viaja em cada chamada de sincronização (HTTPS) e nunca é gravada.
 *   • O .pfx nunca chega ao frontend: só subject/CNPJ/validade.
 *
 * RBAC (espelhado no backend api/nfse.ts): Administrador | Financeiro.
 * Regra #12: toda chamada via backend (/api/nfse), nunca Supabase direto.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { User } from '@/types';
import { useCrmApi, type ApiResult } from '../crm/shared/hooks/useCrmApi';
import NfseNotasTab from './NfseNotasTab';
import NfseSincronizacoesTab from './NfseSincronizacoesTab';
import {
  dormir, fmtCnpj, fmtData, fmtDataHora, fmtInt, resumirErroAdn, titularDoSubject,
  type EmpresaResumo, type InfoCertificado, type ResultadoSync, type ResultadoTeste,
} from './NfseShared';

// ════════════════════════════════════════════════════════════
// TIPOS LOCAIS
// ════════════════════════════════════════════════════════════

interface RespConectar {
  success: boolean;
  certificado?: InfoCertificado;
  teste?: ResultadoTeste;
  error?: string;
  status_adn?: number | null;
  corpo_adn?: string;
}

interface SessaoEmpresa {
  senha: string;              // só em memória
  conectada: boolean;
  certificado?: InfoCertificado;
  teste?: ResultadoTeste;
  erro?: string;
  corpoErro?: string;
}

interface EstadoSync {
  ativo: boolean;
  cancelando?: boolean;
  chamadas: number;
  lotes: number;
  notas: number;
  eventos: number;
  cancelamentos: number;
  nsuInicial: number | null;
  nsuAtual: number | null;
  pausaMs: number;
  mensagem: string;
  resultado?: 'ok' | 'erro' | 'cancelado' | 'instavel';
  errosAdn?: unknown[];
  corpoAdn?: string;
  statusAdn?: number | null;
}

type Aba = 'empresas' | 'notas' | 'sincronizacoes';

interface Props {
  currentUser: User;
}

/** Chamadas seguidas sem nenhum lote novo antes de desistir (ADN instável). */
const SEM_PROGRESSO_MAX = 5;

const SYNC_ZERO: EstadoSync = {
  ativo: false, chamadas: 0, lotes: 0, notas: 0, eventos: 0, cancelamentos: 0,
  nsuInicial: null, nsuAtual: null, pausaMs: 1000, mensagem: '',
};

const STATUS_EXEC: Record<string, { txt: string; cls: string }> = {
  CONCLUIDO: { txt: 'concluída', cls: 'text-green-700' },
  ERRO: { txt: 'com erro', cls: 'text-red-700' },
  CANCELADO: { txt: 'cancelada', cls: 'text-gray-700' },
};

const lerArquivoBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      resolve(res.includes(',') ? res.split(',')[1] : res);
    };
    reader.onerror = () => reject(new Error('Falha ao ler o arquivo'));
    reader.readAsDataURL(file);
  });

// ════════════════════════════════════════════════════════════
// COMPONENTE
// ════════════════════════════════════════════════════════════

const NfsePage: React.FC<Props> = ({ currentUser }) => {
  const { get, post } = useCrmApi('/api/nfse');
  const isAdmin = currentUser.tipo_usuario === 'Administrador';

  const [aba, setAba] = useState<Aba>('empresas');
  const [empresas, setEmpresas] = useState<EmpresaResumo[]>([]);
  const [empresaSel, setEmpresaSel] = useState<string | null>(null); // abas Notas e Sincronizações
  const [chaveMestraOk, setChaveMestraOk] = useState<boolean | null>(null);
  const [carregando, setCarregando] = useState(true);
  const [erroCarregar, setErroCarregar] = useState<string | null>(null);
  const [sessoes, setSessoes] = useState<Record<string, SessaoEmpresa>>({});
  const [syncs, setSyncs] = useState<Record<string, EstadoSync>>({});
  const [versaoDados, setVersaoDados] = useState(0);
  const [ocupado, setOcupado] = useState<string | null>(null); // empresa_id em operação (cadastro/conexão)
  const [aviso, setAviso] = useState<{ tipo: 'ok' | 'erro'; msg: string } | null>(null);

  // cadastro de certificado (Admin)
  const [cadEmpresa, setCadEmpresa] = useState<string | null>(null);
  const [cadArquivo, setCadArquivo] = useState<File | null>(null);
  const [cadSenha, setCadSenha] = useState('');

  // controle da sincronização encadeada
  const montado = useRef(true);
  const cancelarRef = useRef<Record<string, boolean>>({});
  const jobRef = useRef<Record<string, string | null>>({});
  const timerAviso = useRef<number | null>(null);

  const avisar = useCallback((tipo: 'ok' | 'erro', msg: string) => {
    setAviso({ tipo, msg });
    if (timerAviso.current) window.clearTimeout(timerAviso.current);
    timerAviso.current = window.setTimeout(() => setAviso(null), tipo === 'erro' ? 10000 : 6000);
  }, []);

  const sessaoDe = (id: string): SessaoEmpresa => sessoes[id] || { senha: '', conectada: false };
  const setSessao = (id: string, patch: Partial<SessaoEmpresa>) =>
    setSessoes(prev => ({ ...prev, [id]: { ...(prev[id] ?? { senha: '', conectada: false }), ...patch } }));
  const setSync = (id: string, patch: Partial<EstadoSync>) =>
    setSyncs(prev => ({ ...prev, [id]: { ...(prev[id] ?? SYNC_ZERO), ...patch } }));

  const algumaSyncAtiva = Object.values(syncs).some(s => s.ativo);
  const totalNotas = useMemo(() => empresas.reduce((s, e) => s + (e.total_documentos || 0), 0), [empresas]);

  // ── carregar ──
  const carregar = useCallback(async () => {
    setCarregando(true);
    const r = await get<{ success: boolean; empresas: EmpresaResumo[]; chave_mestra_ok: boolean; error?: string }>(
      'listar_empresas', { user_id: currentUser.id });
    if (!montado.current) return;
    setCarregando(false);
    if (r.ok && r.data?.success) {
      const lista = r.data.empresas || [];
      setEmpresas(lista);
      setChaveMestraOk(!!r.data.chave_mestra_ok);
      setErroCarregar(null);
      setEmpresaSel(prev => (prev && lista.some(e => e.id === prev)) ? prev : (lista.find(e => e.total_documentos > 0) || lista[0])?.id ?? null);
    } else {
      setErroCarregar(r.data?.error || r.error || 'Falha ao carregar empresas');
    }
  }, [get, currentUser.id]);

  useEffect(() => { carregar(); }, [carregar]);

  // ── ciclo de vida: aviso ao fechar a aba no meio e liberação da trava ao sair da tela ──
  useEffect(() => {
    if (!algumaSyncAtiva) return;
    const antesDeSair = (ev: BeforeUnloadEvent) => { ev.preventDefault(); ev.returnValue = ''; };
    window.addEventListener('beforeunload', antesDeSair);
    return () => window.removeEventListener('beforeunload', antesDeSair);
  }, [algumaSyncAtiva]);

  useEffect(() => {
    montado.current = true;
    return () => {
      montado.current = false;
      // saiu da tela com sincronização rodando: solta a trava (o que foi gravado fica salvo)
      for (const [empresaId, jobId] of Object.entries(jobRef.current)) {
        if (jobId) {
          cancelarRef.current[empresaId] = true;
          void post('cancelar_sincronizacao', { user_id: currentUser.id, empresa_id: empresaId, job_id: jobId });
        }
      }
    };
  }, [post, currentUser.id]);

  // ── cadastrar certificado (Admin) ──
  const cadastrar = async () => {
    if (!cadEmpresa || !cadArquivo) return avisar('erro', 'Selecione o arquivo .pfx');
    if (!cadSenha) return avisar('erro', 'Informe a senha do certificado (usada só para validar)');
    setOcupado(cadEmpresa);
    try {
      const pfx_base64 = await lerArquivoBase64(cadArquivo);
      const r = await post<{ success: boolean; certificado: InfoCertificado; error?: string }>('cadastrar_certificado', {
        user_id: currentUser.id, empresa_id: cadEmpresa, pfx_base64, senha: cadSenha,
      });
      if (r.ok && r.data?.success) {
        avisar('ok', `Certificado cadastrado: ${titularDoSubject(r.data.certificado.subject)} (válido até ${fmtData(r.data.certificado.valido_ate)})`);
        setCadEmpresa(null); setCadArquivo(null); setCadSenha('');
        await carregar();
      } else avisar('erro', r.data?.error || r.error || 'Falha ao cadastrar certificado');
    } catch (e: any) {
      avisar('erro', e?.message || 'Falha ao ler o arquivo');
    } finally {
      setOcupado(null);
    }
  };

  const remover = async (id: string) => {
    if (!window.confirm('Remover o certificado desta empresa? Será necessário cadastrar novamente.')) return;
    setOcupado(id);
    const r = await post<{ success: boolean }>('remover_certificado', { user_id: currentUser.id, empresa_id: id });
    setOcupado(null);
    if (r.ok) { avisar('ok', 'Certificado removido'); setSessoes(prev => { const n = { ...prev }; delete n[id]; return n; }); await carregar(); }
    else avisar('erro', r.error || 'Falha ao remover');
  };

  // ── conectar (teste real no ADN) ──
  const conectar = async (id: string) => {
    const s = sessaoDe(id);
    if (!s.senha) return avisar('erro', 'Digite a senha do certificado');
    setOcupado(id);
    setSessao(id, { erro: undefined, corpoErro: undefined, teste: undefined });
    const r = await post<RespConectar>('conectar', { user_id: currentUser.id, empresa_id: id, senha: s.senha });
    setOcupado(null);
    if (r.ok && r.data?.success && r.data.teste) {
      setSessao(id, { conectada: true, certificado: r.data.certificado, teste: r.data.teste });
      avisar('ok', `Conectado ao ADN (${r.data.teste.ambiente}) — HTTP ${r.data.teste.status_http}`);
      await carregar();
    } else {
      // 200+success:false traz corpo_adn; 4xx traz só r.error
      const d = r.data;
      setSessao(id, {
        conectada: false,
        certificado: d?.certificado,
        erro: d?.error || r.error || 'Falha ao conectar',
        corpoErro: d?.corpo_adn ? `HTTP ${d.status_adn ?? '?'}\n${d.corpo_adn}` : undefined,
      });
      avisar('erro', d?.error || r.error || 'Falha ao conectar');
      await carregar();
    }
  };

  const desconectar = (id: string) =>
    setSessoes(prev => ({ ...prev, [id]: { senha: '', conectada: false } }));

  // ── sincronizar (chamadas encadeadas) ──
  const sincronizar = async (id: string, doZero = false) => {
    const s = sessaoDe(id);
    if (!s.conectada || !s.senha) return avisar('erro', 'Conecte a empresa (senha do certificado) antes de sincronizar');
    if (syncs[id]?.ativo) return;
    if (doZero && !window.confirm(
      'Ressincronizar do zero baixa de novo TODO o histórico desta empresa no ADN (sem duplicar notas). '
      + 'Pode levar alguns minutos. Continuar?')) return;

    cancelarRef.current[id] = false;
    jobRef.current[id] = null;
    const acc = { chamadas: 0, lotes: 0, notas: 0, eventos: 0, cancelamentos: 0, nsuInicial: null as number | null, nsuAtual: null as number | null };
    let pausa = 1000;
    let semProgresso = 0;
    setSyncs(prev => ({ ...prev, [id]: { ...SYNC_ZERO, ativo: true, mensagem: 'Conectando ao ADN…' } }));

    const cancelar = async (jobId: string | null) => {
      if (jobId) await post('cancelar_sincronizacao', { user_id: currentUser.id, empresa_id: id, job_id: jobId });
      setSync(id, { ...acc, ativo: false, cancelando: false, resultado: 'cancelado', mensagem: 'Sincronização cancelada. O que já foi baixado está salvo; a próxima continua de onde parou.' });
    };

    try {
      for (;;) {
        const r: ApiResult<ResultadoSync> = await post<ResultadoSync>('sincronizar', {
          user_id: currentUser.id, empresa_id: id, senha: s.senha,
          job_id: jobRef.current[id] ?? undefined,
          do_zero: acc.chamadas === 0 && doZero,
          pausa_ms: pausa,
        });
        if (!montado.current) return;
        const d: ResultadoSync | null = r.data;

        if (cancelarRef.current[id]) {
          await cancelar(d?.job_id || jobRef.current[id] || null);
          break;
        }
        if (!r.ok || !d) {
          setSync(id, { ...acc, ativo: false, resultado: 'erro', mensagem: r.error || 'Falha ao sincronizar' });
          break;
        }
        if (d.status === 'EM_ANDAMENTO') {
          setSync(id, { ...acc, ativo: false, resultado: 'erro', mensagem: d.mensagem });
          break;
        }

        jobRef.current[id] = d.job_id;
        pausa = d.pausa_ms || pausa;
        acc.chamadas++; acc.lotes += d.lotes; acc.notas += d.notas; acc.eventos += d.eventos; acc.cancelamentos += d.cancelamentos;
        if (acc.nsuInicial === null) acc.nsuInicial = d.nsu_inicial;
        acc.nsuAtual = d.nsu_atual;

        if (d.status === 'ERRO') {
          setSync(id, {
            ...acc, ativo: false, resultado: 'erro', mensagem: d.mensagem,
            errosAdn: d.erros_adn, corpoAdn: d.corpo_adn, statusAdn: d.status_adn ?? null,
          });
          break;
        }
        if (!d.continuar) {
          const novos = acc.notas + acc.eventos;
          setSync(id, {
            ...acc, ativo: false, resultado: 'ok',
            mensagem: novos
              ? `Concluída: ${fmtInt(acc.notas)} nota(s) e ${fmtInt(acc.eventos)} evento(s) gravados (NSU ${fmtInt(acc.nsuInicial)} → ${fmtInt(acc.nsuAtual)}).`
              : 'Concluída: nenhum documento novo no ADN.',
          });
          break;
        }

        semProgresso = d.lotes > 0 ? 0 : semProgresso + 1;
        if (semProgresso >= SEM_PROGRESSO_MAX) {
          await post('cancelar_sincronizacao', { user_id: currentUser.id, empresa_id: id, job_id: d.job_id });
          setSync(id, {
            ...acc, ativo: false, resultado: 'instavel',
            mensagem: `O ADN não respondeu em ${SEM_PROGRESSO_MAX} tentativas seguidas (instabilidade do ambiente nacional). `
              + 'O que já foi baixado está salvo — tente de novo mais tarde; a próxima sincronização continua de onde parou.',
          });
          break;
        }

        setSync(id, { ...acc, ativo: true, pausaMs: pausa, mensagem: d.mensagem });
        await dormir(pausa);
        if (!montado.current) return;
        if (cancelarRef.current[id]) { await cancelar(jobRef.current[id] || null); break; }
      }
    } finally {
      jobRef.current[id] = null;
      if (montado.current) {
        setVersaoDados(v => v + 1);
        await carregar();
      }
    }
  };

  const pedirCancelamento = (id: string) => {
    cancelarRef.current[id] = true;
    setSync(id, { cancelando: true, mensagem: 'Cancelando… (aguardando o lote em andamento terminar)' });
  };

  const verNotas = (id: string) => { setEmpresaSel(id); setAba('notas'); };

  // ════════════════════════════════════════════════════════════
  // RENDER
  // ════════════════════════════════════════════════════════════

  const btnOut = 'px-3 py-1.5 text-xs rounded-md border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 disabled:opacity-50';
  const btnPri = 'px-4 py-2 text-sm rounded-md bg-[#533738] text-white hover:bg-[#6d4a4b] disabled:opacity-50';

  const abaCls = (a: Aba) =>
    `px-4 py-2.5 text-sm -mb-px border-b-2 ${aba === a ? 'border-[#533738] text-[#533738] font-semibold' : 'border-transparent text-gray-500 hover:text-gray-800'}`;

  return (
    <div className="space-y-5">
      {/* Cabeçalho */}
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-800">
            <i className="fa-solid fa-file-invoice mr-2 text-[#533738]"></i>NFS-e Nacional
          </h1>
          <p className="text-sm text-gray-500 mt-1">
            Notas fiscais de serviço emitidas e tomadas, direto do ADN (gov.br/nfse).
            A senha do certificado é digitada por sessão e nunca é armazenada.
          </p>
        </div>
        <button onClick={carregar} className="px-3 py-2 text-sm rounded-md border border-gray-300 bg-white hover:bg-gray-50 text-gray-700">
          <i className={`fa-solid fa-rotate mr-1 ${carregando ? 'fa-spin' : ''}`}></i>Atualizar
        </button>
      </div>

      {/* Avisos */}
      {chaveMestraOk === false && (
        <div className="rounded-md border border-red-300 bg-red-50 text-red-800 px-4 py-3 text-sm">
          <i className="fa-solid fa-triangle-exclamation mr-2"></i>
          <b>NFSE_MASTER_KEY</b> não está configurada no Vercel. O cadastro e a leitura de certificados ficam bloqueados até configurar.
        </div>
      )}
      {aviso && (
        <div className={`rounded-md px-4 py-3 text-sm border ${aviso.tipo === 'ok'
          ? 'bg-green-50 border-green-300 text-green-800'
          : 'bg-red-50 border-red-300 text-red-800'}`}>
          {aviso.msg}
        </div>
      )}

      {/* Abas */}
      <div className="flex gap-1 border-b border-gray-200">
        <button className={abaCls('empresas')} onClick={() => setAba('empresas')}>Empresas</button>
        <button className={abaCls('notas')} onClick={() => setAba('notas')}>
          Notas fiscais <span className="ml-1 text-[11px] bg-[#f5efef] text-[#533738] rounded-full px-2 py-0.5">{fmtInt(totalNotas)}</span>
        </button>
        <button className={abaCls('sincronizacoes')} onClick={() => setAba('sincronizacoes')}>Sincronizações</button>
      </div>

      {erroCarregar && !empresas.length ? (
        <div className="rounded-md border border-red-300 bg-red-50 text-red-800 px-4 py-3 text-sm flex items-center justify-between gap-3">
          <span><i className="fa-solid fa-triangle-exclamation mr-2"></i>Não foi possível carregar as empresas: {erroCarregar}</span>
          <button onClick={carregar} className={btnOut}>Tentar de novo</button>
        </div>
      ) : carregando && !empresas.length ? (
        <div className="text-gray-500 text-sm"><i className="fa-solid fa-spinner fa-spin mr-2"></i>Carregando empresas…</div>
      ) : aba === 'notas' ? (
        <NfseNotasTab
          currentUser={currentUser} empresas={empresas} empresaId={empresaSel}
          onEmpresaChange={setEmpresaSel} versaoDados={versaoDados} avisar={avisar}
        />
      ) : aba === 'sincronizacoes' ? (
        <NfseSincronizacoesTab
          currentUser={currentUser} empresas={empresas} empresaId={empresaSel}
          onEmpresaChange={setEmpresaSel} versaoDados={versaoDados}
        />
      ) : empresas.length === 0 ? (
        <div className="rounded-md border border-gray-200 bg-white p-6 text-center text-gray-500 text-sm">
          Nenhuma empresa cadastrada no módulo NFS-e (tabela <code>nfse_empresas</code> vazia).
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {empresas.map(e => {
            const s = sessaoDe(e.id);
            const sy = syncs[e.id];
            const syncAtiva = !!sy?.ativo;
            const outraSessao = e.sync_em_andamento && !syncAtiva;
            const emOperacao = ocupado === e.id;
            const ult = e.ultima_execucao;
            return (
              <div key={e.id} className="rounded-lg border border-gray-200 bg-white shadow-sm p-5 space-y-4">
                {/* Título */}
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold text-gray-800">{e.nome}</h2>
                    <p className="text-xs text-gray-500">CNPJ {fmtCnpj(e.cnpj)} · ambiente <b>{e.ambiente}</b></p>
                  </div>
                  <span className={`text-xs px-2 py-1 rounded-full font-medium whitespace-nowrap ${
                    syncAtiva || outraSessao ? 'bg-blue-100 text-blue-800'
                    : s.conectada ? 'bg-green-100 text-green-800'
                    : e.certificado_cadastrado ? 'bg-yellow-100 text-yellow-800'
                    : 'bg-gray-100 text-gray-600'}`}>
                    {syncAtiva ? <><i className="fa-solid fa-rotate fa-spin mr-1"></i>Sincronizando</>
                      : outraSessao ? <><i className="fa-solid fa-rotate mr-1"></i>Sincronizando (outra sessão)</>
                      : s.conectada ? 'Conectada'
                      : e.certificado_cadastrado ? 'Certificado cadastrado' : 'Sem certificado'}
                  </span>
                </div>

                {/* Certificado */}
                <div className="text-xs text-gray-600 grid grid-cols-[130px_1fr] gap-x-4 gap-y-1">
                  <span>Titular:</span><span className="truncate font-medium text-gray-800" title={e.cert_subject || ''}>{titularDoSubject(e.cert_subject)}</span>
                  <span>Válido até:</span>
                  <span className={e.cert_expirado ? 'text-red-600 font-semibold' : ''}>
                    {fmtData(e.cert_valido_ate)}{e.cert_expirado ? ' (EXPIRADO)' : ''}
                  </span>
                  <span>Último NSU:</span><span>{fmtInt(e.ultimo_nsu)}</span>
                  <span>Notas na base:</span><span>{fmtInt(e.total_documentos)}</span>
                  <span>Último teste:</span>
                  <span>{e.ultimo_teste_em ? `${fmtDataHora(e.ultimo_teste_em)} — ${e.ultimo_teste_ok ? 'OK' : 'falhou'}` : '—'}</span>
                </div>

                {/* Conectar */}
                {e.certificado_cadastrado && !s.conectada && (
                  <form
                    className="flex gap-2"
                    autoComplete="off"
                    onSubmit={ev => { ev.preventDefault(); conectar(e.id); }}
                  >
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder="Senha do certificado"
                      value={s.senha}
                      onChange={ev => setSessao(e.id, { senha: ev.target.value })}
                      className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#533738]"
                    />
                    <button type="submit" disabled={emOperacao || !e.ativo} className={btnPri}>
                      {emOperacao ? <><i className="fa-solid fa-spinner fa-spin mr-1"></i>Testando…</> : <><i className="fa-solid fa-plug mr-1"></i>Conectar</>}
                    </button>
                  </form>
                )}
                {s.conectada && (
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-green-700"><i className="fa-solid fa-circle-check mr-1"></i>Sessão ativa (senha em memória)</span>
                    <button
                      onClick={() => desconectar(e.id)}
                      disabled={syncAtiva}
                      className="text-xs text-gray-500 hover:text-gray-800 underline disabled:opacity-40 disabled:no-underline"
                    >
                      Desconectar
                    </button>
                  </div>
                )}

                {/* Ações de sincronização / notas */}
                {(s.conectada || e.total_documentos > 0) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {s.conectada && (
                      <button
                        onClick={() => sincronizar(e.id)}
                        disabled={syncAtiva || outraSessao || !e.ativo}
                        title={outraSessao ? 'Há uma sincronização em andamento para esta empresa em outra aba ou por outro usuário' : ''}
                        className={btnPri}
                      >
                        <i className={`fa-solid fa-rotate mr-1 ${syncAtiva ? 'fa-spin' : ''}`}></i>Sincronizar
                      </button>
                    )}
                    {e.total_documentos > 0 && (
                      <button onClick={() => verNotas(e.id)} className="px-4 py-2 text-sm rounded-md border border-gray-300 bg-white hover:bg-gray-50 text-gray-700">
                        Ver notas <i className="fa-solid fa-arrow-right ml-1"></i>
                      </button>
                    )}
                    {s.conectada && (
                      <button
                        onClick={() => sincronizar(e.id, true)}
                        disabled={syncAtiva || outraSessao || !e.ativo}
                        className="ml-auto text-xs text-gray-500 hover:text-gray-800 underline disabled:opacity-40 disabled:no-underline"
                      >
                        Ressincronizar do zero…
                      </button>
                    )}
                  </div>
                )}

                {/* Progresso da sincronização */}
                {sy && (sy.ativo || sy.resultado) && (
                  <div className={`rounded-md border p-3 text-xs space-y-2 ${
                    sy.ativo ? 'border-blue-200 bg-blue-50 text-blue-900'
                    : sy.resultado === 'ok' ? 'border-green-200 bg-green-50 text-green-900'
                    : sy.resultado === 'cancelado' ? 'border-gray-200 bg-gray-50 text-gray-800'
                    : 'border-red-200 bg-red-50 text-red-900'}`}>
                    <div className="flex items-center justify-between gap-2">
                      <b>
                        {sy.ativo ? 'Sincronizando com o ADN…'
                          : sy.resultado === 'ok' ? 'Sincronização concluída'
                          : sy.resultado === 'cancelado' ? 'Sincronização cancelada'
                          : sy.resultado === 'instavel' ? 'Sincronização interrompida — ADN instável'
                          : 'Falha na sincronização'}
                      </b>
                      {sy.ativo ? (
                        <button
                          onClick={() => pedirCancelamento(e.id)}
                          disabled={sy.cancelando}
                          className="px-2.5 py-1 text-xs rounded-md border border-red-200 bg-white text-red-700 hover:bg-red-50 disabled:opacity-50"
                        >
                          <i className="fa-solid fa-xmark mr-1"></i>{sy.cancelando ? 'Cancelando…' : 'Cancelar'}
                        </button>
                      ) : (
                        <button onClick={() => setSyncs(prev => { const n = { ...prev }; delete n[e.id]; return n; })} className="text-xs underline opacity-70 hover:opacity-100">
                          fechar
                        </button>
                      )}
                    </div>
                    {sy.ativo && (
                      <div className="h-1.5 rounded bg-blue-100 overflow-hidden">
                        <div className="h-full w-1/3 bg-blue-600 rounded animate-pulse"></div>
                      </div>
                    )}
                    <div className="flex flex-wrap justify-between gap-2">
                      <span>
                        {fmtInt(sy.lotes)} lote(s) · NSU {sy.nsuAtual ?? '—'} · <b>{fmtInt(sy.notas)}</b> nota(s) e <b>{fmtInt(sy.eventos)}</b> evento(s)
                        {sy.cancelamentos ? ` · ${fmtInt(sy.cancelamentos)} cancelamento(s)` : ''}
                      </span>
                      {sy.ativo && <span className="italic opacity-70">chamada {sy.chamadas + 1} · pausa {Math.round(sy.pausaMs / 1000)} s</span>}
                    </div>
                    {sy.mensagem && <div>{sy.mensagem}</div>}
                    {!!sy.errosAdn?.length && (
                      <ul className="list-disc pl-5">
                        {sy.errosAdn.map((x, i) => <li key={i}>{resumirErroAdn(x)}</li>)}
                      </ul>
                    )}
                    {sy.corpoAdn && (
                      <details>
                        <summary className="cursor-pointer">Resposta do ADN (HTTP {sy.statusAdn ?? '?'})</summary>
                        <pre className="mt-1 whitespace-pre-wrap break-all bg-white border border-red-100 rounded p-2 max-h-48 overflow-auto text-[11px] text-gray-700">{sy.corpoAdn}</pre>
                      </details>
                    )}
                  </div>
                )}

                {/* Última sincronização (some quando não há nada a dizer — ex.: empresa sem certificado) */}
                {!sy?.ativo && (ult || (e.certificado_cadastrado && e.ultimo_nsu === 0) || e.ultima_sincronizacao) && (
                  <div className="text-xs text-gray-500 border-t border-gray-100 pt-3">
                    {ult ? (
                      <>Última sincronização: {fmtDataHora(ult.fim)} — <b className={STATUS_EXEC[ult.status]?.cls || ''}>{STATUS_EXEC[ult.status]?.txt || ult.status}</b>
                        {ult.nsu_final !== null ? ` no NSU ${fmtInt(ult.nsu_final)}` : ''}{ult.usuario ? ` · por ${ult.usuario}` : ''}</>
                    ) : e.certificado_cadastrado && e.ultimo_nsu === 0 ? (
                      <>Nunca sincronizada. A 1ª sincronização baixa todo o histórico disponível no ADN e pode levar alguns minutos — se for interrompida, a próxima continua de onde parou.</>
                    ) : (
                      <>Última sincronização: {fmtDataHora(e.ultima_sincronizacao)} · NSU {fmtInt(e.ultimo_nsu)}</>
                    )}
                  </div>
                )}

                {/* Erro de conexão */}
                {s.erro && (
                  <div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-800 space-y-2">
                    <div><b>Falha:</b> {s.erro}</div>
                    {s.corpoErro && (
                      <pre className="whitespace-pre-wrap break-all bg-white border border-red-100 rounded p-2 max-h-48 overflow-auto text-[11px] text-gray-700">{s.corpoErro}</pre>
                    )}
                  </div>
                )}

                {/* Diagnóstico da conexão (resposta bruta do ADN) */}
                {s.teste && (
                  <details className="text-xs text-gray-600">
                    <summary className="cursor-pointer hover:text-gray-900">Diagnóstico da conexão (resposta bruta do ADN)</summary>
                    <div className="mt-2 rounded-md border border-gray-200 bg-gray-50 p-3 space-y-2">
                      <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-gray-700">
                        <span>HTTP:</span><span>{s.teste.status_http}</span>
                        <span>StatusProcessamento:</span><span>{s.teste.status_processamento ?? '—'}</span>
                        <span>Docs no 1º lote:</span><span>{s.teste.documentos_no_primeiro_lote}</span>
                        {s.certificado && (<><span>CNPJ do certificado:</span><span>{fmtCnpj(s.certificado.cnpj)}</span></>)}
                      </div>
                      <pre className="whitespace-pre-wrap break-all bg-white border border-gray-200 rounded p-2 max-h-72 overflow-auto text-[11px] text-gray-700">{s.teste.amostra_bruta}</pre>
                    </div>
                  </details>
                )}

                {/* Ações Admin */}
                {isAdmin && (
                  <div className="flex flex-wrap gap-2 pt-2 border-t border-gray-100">
                    <button
                      onClick={() => { setCadEmpresa(cadEmpresa === e.id ? null : e.id); setCadArquivo(null); setCadSenha(''); }}
                      disabled={syncAtiva}
                      className={btnOut}
                    >
                      <i className="fa-solid fa-certificate mr-1"></i>
                      {e.certificado_cadastrado ? 'Substituir certificado' : 'Cadastrar certificado'}
                    </button>
                    {e.certificado_cadastrado && (
                      <button
                        onClick={() => remover(e.id)}
                        disabled={emOperacao || syncAtiva}
                        className="px-3 py-1.5 text-xs rounded-md border border-red-200 bg-white hover:bg-red-50 text-red-700 disabled:opacity-50"
                      >
                        <i className="fa-solid fa-trash mr-1"></i>Remover
                      </button>
                    )}
                  </div>
                )}

                {/* Form cadastro */}
                {isAdmin && cadEmpresa === e.id && (
                  <form
                    className="rounded-md border border-dashed border-gray-300 bg-gray-50 p-3 space-y-2"
                    autoComplete="off"
                    onSubmit={ev => { ev.preventDefault(); cadastrar(); }}
                  >
                    <p className="text-xs text-gray-600">
                      Selecione o <b>.pfx / .p12</b> do e-CNPJ de <b>{e.nome}</b>. A senha é usada apenas para validar o arquivo e extrair
                      titular/validade — ela <b>não é gravada</b>. O arquivo é cifrado antes de ir ao banco.
                    </p>
                    <input
                      type="file"
                      accept=".pfx,.p12"
                      onChange={ev => setCadArquivo(ev.target.files?.[0] || null)}
                      className="block w-full text-xs text-gray-700"
                    />
                    <div className="flex gap-2">
                      <input
                        type="password"
                        autoComplete="off"
                        placeholder="Senha do certificado (validação)"
                        value={cadSenha}
                        onChange={ev => setCadSenha(ev.target.value)}
                        className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#533738]"
                      />
                      <button type="submit" disabled={emOperacao || !cadArquivo || !cadSenha || chaveMestraOk === false} className={btnPri}>
                        {emOperacao ? 'Validando…' : 'Salvar'}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default NfsePage;
