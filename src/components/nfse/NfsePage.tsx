/**
 * NfsePage.tsx — Módulo FINANCEIRO › NFS-e Nacional
 *
 * Caminho: src/components/nfse/NfsePage.tsx
 * Versão: 1.1 (spike — 30/11/2026)
 *   v1.1: FIX loop infinito de requisições — `carregar` dependia do objeto `api`
 *         (novo a cada render do useCrmApi); agora depende de `get`/`post` (estáveis).
 *   v1.0: versão inicial
 *
 * Port da interface do "NFS-e Downloader" (static/index.html) para o RMS-RAISA.
 * Nesta versão (spike): cards das empresas, cadastro do certificado A1 (Admin),
 * "Conectar" com senha por sessão e painel com a resposta BRUTA do ADN para
 * confirmar o contrato da API antes de construir a sincronização.
 *
 * Segurança (decisão Messias 30/11/2026):
 *   • A senha do certificado fica SÓ em estado React (memória) — nunca em
 *     localStorage/sessionStorage. Fechou a aba, acabou a sessão.
 *   • O .pfx nunca chega ao frontend: só subject/CNPJ/validade.
 *
 * RBAC (espelhado no backend api/nfse.ts): Administrador | Financeiro.
 * Regra #12: toda chamada via backend (/api/nfse), nunca Supabase direto.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { User } from '@/types';
import { useCrmApi } from '../crm/shared/hooks/useCrmApi';

// ════════════════════════════════════════════════════════════
// TIPOS (espelho de lib/nfse/nfse-persistencia.ts)
// ════════════════════════════════════════════════════════════

interface EmpresaResumo {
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
}

interface InfoCertificado {
  subject: string;
  cnpj: string;
  valido_ate: string;
  valido_desde: string;
  emissor: string;
  expirado: boolean;
}

interface ResultadoTeste {
  ok: true;
  status_http: number;
  status_processamento: string | null;
  documentos_no_primeiro_lote: number;
  ambiente: string;
  amostra_bruta: string;
}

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

interface Props {
  currentUser: User;
}

// ════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════

const fmtCnpj = (d: string) =>
  d && d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d;

const fmtData = (iso: string | null | undefined, comHora = false) => {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return comHora ? dt.toLocaleString('pt-BR') : dt.toLocaleDateString('pt-BR');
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

  const [empresas, setEmpresas] = useState<EmpresaResumo[]>([]);
  const [chaveMestraOk, setChaveMestraOk] = useState<boolean | null>(null);
  const [carregando, setCarregando] = useState(true);
  const [sessoes, setSessoes] = useState<Record<string, SessaoEmpresa>>({});
  const [ocupado, setOcupado] = useState<string | null>(null); // empresa_id em operação
  const [aviso, setAviso] = useState<{ tipo: 'ok' | 'erro'; msg: string } | null>(null);

  // cadastro de certificado (Admin)
  const [cadEmpresa, setCadEmpresa] = useState<string | null>(null);
  const [cadArquivo, setCadArquivo] = useState<File | null>(null);
  const [cadSenha, setCadSenha] = useState('');

  const avisar = (tipo: 'ok' | 'erro', msg: string) => {
    setAviso({ tipo, msg });
    window.setTimeout(() => setAviso(null), 6000);
  };

  const sessaoDe = (id: string): SessaoEmpresa => sessoes[id] || { senha: '', conectada: false };
  const setSessao = (id: string, patch: Partial<SessaoEmpresa>) =>
    setSessoes(prev => ({ ...prev, [id]: { ...(prev[id] ?? { senha: '', conectada: false }), ...patch } }));

  // ── carregar ──
  const carregar = useCallback(async () => {
    setCarregando(true);
    const r = await get<{ success: boolean; empresas: EmpresaResumo[]; chave_mestra_ok: boolean }>(
      'listar_empresas', { user_id: currentUser.id });
    setCarregando(false);
    if (r.ok && r.data) {
      setEmpresas(r.data.empresas || []);
      setChaveMestraOk(!!r.data.chave_mestra_ok);
    } else avisar('erro', r.error || 'Falha ao carregar empresas');
  }, [get, currentUser.id]);

  useEffect(() => { carregar(); }, [carregar]);

  // ── cadastrar certificado (Admin) ──
  const cadastrar = async () => {
    if (!cadEmpresa || !cadArquivo) return avisar('erro', 'Selecione o arquivo .pfx');
    if (!cadSenha) return avisar('erro', 'Informe a senha do certificado (usada só para validar)');
    setOcupado(cadEmpresa);
    try {
      const pfx_base64 = await lerArquivoBase64(cadArquivo);
      const r = await post<{ success: boolean; certificado: InfoCertificado }>('cadastrar_certificado', {
        user_id: currentUser.id, empresa_id: cadEmpresa, pfx_base64, senha: cadSenha,
      });
      if (r.ok && r.data?.success) {
        avisar('ok', `Certificado cadastrado: ${r.data.certificado.subject.split(',')[0]} (válido até ${fmtData(r.data.certificado.valido_ate)})`);
        setCadEmpresa(null); setCadArquivo(null); setCadSenha('');
        await carregar();
      } else avisar('erro', r.error || 'Falha ao cadastrar certificado');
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

  // ════════════════════════════════════════════════════════════
  // RENDER
  // ════════════════════════════════════════════════════════════

  return (
    <div className="space-y-6">
      {/* Cabeçalho */}
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-800">
            <i className="fa-solid fa-file-invoice mr-2 text-[#533738]"></i>NFS-e Nacional
          </h1>
          <p className="text-sm text-gray-500 mt-1">
            Download das notas fiscais de serviço (emitidas e tomadas) direto da API do ADN — gov.br/nfse.
            A senha do certificado é digitada por sessão e nunca é armazenada.
          </p>
        </div>
        <button
          onClick={carregar}
          className="px-3 py-2 text-sm rounded-md border border-gray-300 bg-white hover:bg-gray-50 text-gray-700"
        >
          <i className="fa-solid fa-rotate mr-1"></i>Atualizar
        </button>
      </div>

      {/* Avisos de ambiente */}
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

      {/* Empresas */}
      {carregando ? (
        <div className="text-gray-500 text-sm"><i className="fa-solid fa-spinner fa-spin mr-2"></i>Carregando empresas…</div>
      ) : empresas.length === 0 ? (
        <div className="rounded-md border border-gray-200 bg-white p-6 text-center text-gray-500 text-sm">
          Nenhuma empresa cadastrada. Rode a migration <code>2026-11-30_nfse_01_schema.sql</code>.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {empresas.map(e => {
            const s = sessaoDe(e.id);
            const emOperacao = ocupado === e.id;
            return (
              <div key={e.id} className="rounded-lg border border-gray-200 bg-white shadow-sm p-5 space-y-4">
                {/* Título */}
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold text-gray-800">{e.nome}</h2>
                    <p className="text-xs text-gray-500">CNPJ {fmtCnpj(e.cnpj)} · ambiente <b>{e.ambiente}</b></p>
                  </div>
                  <span className={`text-xs px-2 py-1 rounded-full font-medium ${
                    s.conectada ? 'bg-green-100 text-green-800'
                    : e.certificado_cadastrado ? 'bg-yellow-100 text-yellow-800'
                    : 'bg-gray-100 text-gray-600'}`}>
                    {s.conectada ? 'Conectada' : e.certificado_cadastrado ? 'Certificado cadastrado' : 'Sem certificado'}
                  </span>
                </div>

                {/* Certificado */}
                <div className="text-xs text-gray-600 grid grid-cols-2 gap-x-4 gap-y-1">
                  <span>Titular:</span><span className="truncate" title={e.cert_subject || ''}>{e.cert_subject ? e.cert_subject.split(',')[0].replace(/^CN=/, '') : '—'}</span>
                  <span>Válido até:</span>
                  <span className={e.cert_expirado ? 'text-red-600 font-semibold' : ''}>
                    {fmtData(e.cert_valido_ate)}{e.cert_expirado ? ' (EXPIRADO)' : ''}
                  </span>
                  <span>Último NSU:</span><span>{e.ultimo_nsu}</span>
                  <span>Notas na base:</span><span>{e.total_documentos}</span>
                  <span>Último teste:</span>
                  <span>{e.ultimo_teste_em ? `${fmtData(e.ultimo_teste_em, true)} — ${e.ultimo_teste_ok ? 'OK' : 'falhou'}` : '—'}</span>
                </div>

                {/* Conectar */}
                {e.certificado_cadastrado && !s.conectada && (
                  <div className="flex gap-2">
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder="Senha do certificado"
                      value={s.senha}
                      onChange={ev => setSessao(e.id, { senha: ev.target.value })}
                      onKeyDown={ev => { if (ev.key === 'Enter') conectar(e.id); }}
                      className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-[#533738]"
                    />
                    <button
                      onClick={() => conectar(e.id)}
                      disabled={emOperacao || !e.ativo}
                      className="px-4 py-2 text-sm rounded-md bg-[#533738] text-white hover:bg-[#6d4a4b] disabled:opacity-50"
                    >
                      {emOperacao ? <><i className="fa-solid fa-spinner fa-spin mr-1"></i>Testando…</> : <><i className="fa-solid fa-plug mr-1"></i>Conectar</>}
                    </button>
                  </div>
                )}
                {s.conectada && (
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-green-700"><i className="fa-solid fa-circle-check mr-1"></i>Sessão ativa (senha em memória)</span>
                    <button onClick={() => desconectar(e.id)} className="text-xs text-gray-500 hover:text-gray-800 underline">Desconectar</button>
                  </div>
                )}

                {/* Erro */}
                {s.erro && (
                  <div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-800 space-y-2">
                    <div><b>Falha:</b> {s.erro}</div>
                    {s.corpoErro && (
                      <pre className="whitespace-pre-wrap break-all bg-white border border-red-100 rounded p-2 max-h-48 overflow-auto text-[11px] text-gray-700">{s.corpoErro}</pre>
                    )}
                  </div>
                )}

                {/* Resultado do teste (contrato da API) */}
                {s.teste && (
                  <div className="rounded-md border border-gray-200 bg-gray-50 p-3 text-xs space-y-2">
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-gray-700">
                      <span>HTTP:</span><span>{s.teste.status_http}</span>
                      <span>StatusProcessamento:</span><span>{s.teste.status_processamento ?? '—'}</span>
                      <span>Docs no 1º lote:</span><span>{s.teste.documentos_no_primeiro_lote}</span>
                      {s.certificado && (<><span>CNPJ do certificado:</span><span>{fmtCnpj(s.certificado.cnpj) || '—'}</span></>)}
                    </div>
                    <details>
                      <summary className="cursor-pointer text-gray-600 hover:text-gray-900">Resposta bruta do ADN (amostra, sem o base64 dos XMLs)</summary>
                      <pre className="mt-2 whitespace-pre-wrap break-all bg-white border border-gray-200 rounded p-2 max-h-72 overflow-auto text-[11px] text-gray-700">{s.teste.amostra_bruta}</pre>
                    </details>
                  </div>
                )}

                {/* Ações Admin */}
                {isAdmin && (
                  <div className="flex flex-wrap gap-2 pt-2 border-t border-gray-100">
                    <button
                      onClick={() => { setCadEmpresa(cadEmpresa === e.id ? null : e.id); setCadArquivo(null); setCadSenha(''); }}
                      className="px-3 py-1.5 text-xs rounded-md border border-gray-300 bg-white hover:bg-gray-50 text-gray-700"
                    >
                      <i className="fa-solid fa-certificate mr-1"></i>
                      {e.certificado_cadastrado ? 'Substituir certificado' : 'Cadastrar certificado'}
                    </button>
                    {e.certificado_cadastrado && (
                      <button
                        onClick={() => remover(e.id)}
                        disabled={emOperacao}
                        className="px-3 py-1.5 text-xs rounded-md border border-red-200 bg-white hover:bg-red-50 text-red-700 disabled:opacity-50"
                      >
                        <i className="fa-solid fa-trash mr-1"></i>Remover
                      </button>
                    )}
                  </div>
                )}

                {/* Form cadastro */}
                {isAdmin && cadEmpresa === e.id && (
                  <div className="rounded-md border border-dashed border-gray-300 bg-gray-50 p-3 space-y-2">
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
                      <button
                        onClick={cadastrar}
                        disabled={emOperacao || !cadArquivo || !cadSenha || chaveMestraOk === false}
                        className="px-4 py-2 text-sm rounded-md bg-[#533738] text-white hover:bg-[#6d4a4b] disabled:opacity-50"
                      >
                        {emOperacao ? 'Validando…' : 'Salvar'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Rodapé explicativo */}
      <div className="text-xs text-gray-400">
        Spike v1.0 — objetivo desta versão: confirmar o contrato real da API do ADN com o certificado da empresa.
        Sincronização incremental, listagem, XML/ZIP e planilha entram na próxima versão.
      </div>
    </div>
  );
};

export default NfsePage;
