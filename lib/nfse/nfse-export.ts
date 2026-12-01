/**
 * lib/nfse/nfse-export.ts — XML individual, ZIP de XMLs e planilha XLSX
 *
 * Port de app/export.py (NFS-e Downloader TECHFOR).
 *
 * ENTREGA POR URL ASSINADA: a Vercel limita a resposta de uma função a 4,5 MB;
 * um ZIP de um ano de notas passa disso. Então o arquivo é gerado aqui, gravado
 * no bucket privado (pasta _exports/<user_id>/) e o frontend recebe uma URL
 * assinada de 10 min. Exports com mais de 24 h do mesmo usuário são apagados a
 * cada novo export (sem acúmulo de dados fiscais no bucket).
 *
 * PLANILHA: SheetJS Community (já dependência do projeto) grava formatos de
 * número/data, larguras e autofiltro, mas NÃO grava cores/negrito (recurso Pro).
 * As cores do Python (amarelo = retenção, vermelho = cancelada) viraram as
 * colunas filtráveis "Status" e "Com retenção?".
 *
 * Versão: 1.0 — 30/11/2026 — Messias + Claude DEV
 */

import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { BUCKET_XML } from './nfse-sync.js';
import { sb } from './nfse-persistencia.js';

export const MAX_NOTAS_ZIP = 3000;
export const MAX_LINHAS_XLSX = 20000;
const URL_TTL_S = 600;
const XML_TTL_S = 120;
const EXPORT_RETENCAO_MS = 24 * 3600 * 1000;
const CONCORRENCIA_DOWNLOAD = 8;
const FUSO = 'America/Sao_Paulo';

// ─── Datas no fuso de São Paulo (Postgres devolve timestamptz em UTC) ────────

const partesSP = new Intl.DateTimeFormat('en-CA', {
  timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function componentesSP(iso: string | null | undefined): { a: number; m: number; d: number; h: number; mi: number } | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const p = Object.fromEntries(partesSP.formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { a: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute };
}

/** Número serial do Excel (data/hora local de SP), para a célula ser data de verdade. */
function serialExcel(iso: string | null | undefined): number | null {
  const c = componentesSP(iso);
  if (!c) return null;
  return (Date.UTC(c.a, c.m - 1, c.d, c.h, c.mi) - Date.UTC(1899, 11, 30)) / 86_400_000;
}

function dataArquivo(iso: string | null | undefined): string {
  const c = componentesSP(iso);
  return c ? `${c.a}-${String(c.m).padStart(2, '0')}-${String(c.d).padStart(2, '0')}` : 'sem-data';
}

function carimbo(): string {
  const c = componentesSP(new Date().toISOString())!;
  const z = (n: number) => String(n).padStart(2, '0');
  return `${c.a}${z(c.m)}${z(c.d)}_${z(c.h)}${z(c.mi)}`;
}

// ─── XLSX ────────────────────────────────────────────────────────────────────

const MOEDA = '"R$" #,##0.00';
const DATA_HORA = 'dd/mm/yyyy hh:mm';

type Coluna = [titulo: string, campo: string, largura: number, tipo?: 'moeda' | 'data' | 'texto'];

const COLUNAS: Coluna[] = [
  ['Papel', 'papel', 13],
  ['Status', '_status', 11],
  ['Número', 'numero', 12],
  ['Competência', 'competencia', 12],
  ['Emissão', 'dh_emissao', 17, 'data'],
  ['Processamento', 'dh_processamento', 17, 'data'],
  ['Prestador CNPJ/CPF', 'prestador_doc', 18, 'texto'],
  ['Prestador', 'prestador_nome', 36],
  ['Tomador CNPJ/CPF', 'tomador_doc', 18, 'texto'],
  ['Tomador', 'tomador_nome', 36],
  ['Município', 'municipio', 20],
  ['Cód. Serviço', 'codigo_servico', 12, 'texto'],
  ['Valor Serviço', 'valor_servico', 15, 'moeda'],
  ['Valor Líquido', 'valor_liquido', 15, 'moeda'],
  ['ISS', 'valor_iss', 12, 'moeda'],
  ['ISS Retido?', '_iss_retido', 11],
  ['Ret. IRRF', 'ret_irrf', 12, 'moeda'],
  ['Ret. INSS', 'ret_inss', 12, 'moeda'],
  ['Ret. CSLL', 'ret_csll', 12, 'moeda'],
  ['Ret. PIS', 'ret_pis', 12, 'moeda'],
  ['Ret. COFINS', 'ret_cofins', 12, 'moeda'],
  ['Total Retido', 'total_retido', 14, 'moeda'],
  ['Com retenção?', '_com_retencao', 13],
  ['Descrição', 'descricao', 60],
  ['Chave de Acesso', 'chave_acesso', 54, 'texto'],
  ['NSU', 'nsu', 10],
];

function celula(valor: unknown, tipo?: Coluna[3]): XLSX.CellObject {
  if (tipo === 'data') {
    const s = serialExcel(valor as string);
    return s === null ? { t: 's', v: '' } : { t: 'n', v: s, z: DATA_HORA };
  }
  if (tipo === 'moeda') return { t: 'n', v: Number(valor || 0), z: MOEDA };
  if (tipo === 'texto') return { t: 's', v: valor == null ? '' : String(valor) };
  if (typeof valor === 'number') return { t: 'n', v: valor };
  return { t: 's', v: valor == null ? '' : String(valor) };
}

export function gerarXlsx(documentos: Array<Record<string, any>>, titulo: string): Buffer {
  const linhas: XLSX.CellObject[][] = [COLUNAS.map(c => ({ t: 's', v: c[0] }) as XLSX.CellObject)];
  for (const d of documentos) {
    const l: Record<string, any> = {
      ...d,
      _status: d.cancelada ? 'CANCELADA' : 'ATIVA',
      _iss_retido: d.iss_retido ? 'SIM' : 'NÃO',
      _com_retencao: !d.cancelada && Number(d.total_retido || 0) > 0 ? 'SIM' : 'NÃO',
    };
    linhas.push(COLUNAS.map(([, campo, , tipo]) => celula(l[campo], tipo)));
  }
  const ws = XLSX.utils.aoa_to_sheet(linhas);
  ws['!cols'] = COLUNAS.map(c => ({ wch: c[2] }));
  if (ws['!ref']) ws['!autofilter'] = { ref: ws['!ref'] };

  // Resumo (mesma lógica do export.py)
  const ativas = documentos.filter(d => !d.cancelada);
  const soma = (xs: any[], k: string) => xs.reduce((s, d) => s + Number(d[k] || 0), 0);
  const emit = ativas.filter(d => d.papel === 'EMITIDA');
  const toma = ativas.filter(d => d.papel === 'TOMADA');
  const comRet = ativas.filter(d => Number(d.total_retido || 0) > 0);
  const m = (v: number): XLSX.CellObject => ({ t: 'n', v, z: MOEDA });
  const s = (v: string): XLSX.CellObject => ({ t: 's', v });
  const n = (v: number): XLSX.CellObject => ({ t: 'n', v });
  const resumo: XLSX.CellObject[][] = [
    [s(titulo)],
    [],
    [s('Indicador'), s('Qtde'), s('Valor')],
    [s('Total de notas'), n(documentos.length)],
    [s('Emitidas (ativas)'), n(emit.length), m(soma(emit, 'valor_servico'))],
    [s('Tomadas (ativas)'), n(toma.length), m(soma(toma, 'valor_servico'))],
    [s('Canceladas'), n(documentos.length - ativas.length)],
    [s('Com retenções (ativas)'), n(comRet.length), m(soma(ativas, 'total_retido'))],
    [],
    [s('Competência = mês de dCompet (competência fiscal da DPS). Datas no horário de Brasília.')],
    [s('Status e "Com retenção?" substituem as cores da versão desktop — use o filtro da planilha.')],
  ];
  const rs = XLSX.utils.aoa_to_sheet(resumo);
  rs['!cols'] = [{ wch: 30 }, { wch: 10 }, { wch: 18 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'NFS-e');
  XLSX.utils.book_append_sheet(wb, rs, 'Resumo');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
}

// ─── ZIP ─────────────────────────────────────────────────────────────────────

export interface DocZip {
  chave_acesso: string; numero: string | null; competencia: string | null; papel: string | null;
  cancelada: boolean; dh_emissao: string | null; dh_processamento: string | null;
  prestador_nome: string | null; tomador_nome: string | null; xml_path: string;
}

export function nomeAmigavel(d: Pick<DocZip, 'numero' | 'papel' | 'dh_emissao' | 'dh_processamento' | 'prestador_nome' | 'tomador_nome'>): string {
  const data = dataArquivo(d.dh_emissao || d.dh_processamento);
  const num = (d.numero || 's-n').replace(/[\\/]/g, '-');
  const quem = ((d.papel === 'TOMADA' ? d.prestador_nome : d.tomador_nome) || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 40).trim();
  return `${data}_NFSe-${num}_${quem}`.replace(/_+$/, '');
}

async function emParalelo<T>(itens: T[], limite: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, async () => {
    while (i < itens.length) await fn(itens[i++]);
  }));
}

/** Monta o ZIP. `ler` devolve o XML de um caminho do bucket (injetável para teste). */
export async function gerarZip(
  docs: DocZip[],
  eventos: Map<string, Array<{ xml_path: string }>>,
  ler: (caminho: string) => Promise<string>,
): Promise<{ zip: Buffer; faltando: string[] }> {
  const zip = new JSZip();
  const usados = new Set<string>();
  const faltando: string[] = [];
  const tarefas: Array<{ origem: string; destino: string }> = [];

  for (const d of docs) {
    const pasta = `NFSe/${d.competencia || 'sem-data'}/`;
    let base = nomeAmigavel(d) + (d.cancelada ? '_CANCELADA' : '');
    if (usados.has(pasta + base)) base += `_${d.chave_acesso.slice(-8)}`;
    usados.add(pasta + base);
    tarefas.push({ origem: d.xml_path, destino: `${pasta}${base}.xml` });
    for (const ev of eventos.get(d.chave_acesso) || []) {
      tarefas.push({ origem: ev.xml_path, destino: `${pasta}eventos/${ev.xml_path.split('/').pop()}` });
    }
  }

  await emParalelo(tarefas, CONCORRENCIA_DOWNLOAD, async t => {
    try {
      zip.file(t.destino, await ler(t.origem));
    } catch {
      faltando.push(t.origem);
    }
  });
  if (faltando.length) {
    zip.file('LEIA-ME_ARQUIVOS_FALTANDO.txt', `XMLs não encontrados no armazenamento:\r\n${faltando.join('\r\n')}\r\n`);
  }
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { zip: buf, faltando };
}

// ─── Bucket: leitura, publicação e URL assinada ──────────────────────────────

export async function lerXmlDoBucket(caminho: string): Promise<string> {
  const { data, error } = await sb().storage.from(BUCKET_XML).download(caminho);
  if (error || !data) throw new Error(`XML não encontrado: ${caminho}`);
  return await data.text();
}

/** URL assinada curta para baixar 1 XML com nome amigável. */
export async function urlXml(caminho: string, nomeDownload: string): Promise<string> {
  const { data, error } = await sb().storage.from(BUCKET_XML).createSignedUrl(caminho, XML_TTL_S, { download: nomeDownload });
  if (error || !data?.signedUrl) throw new Error(`Não foi possível gerar o link do XML: ${error?.message || 'sem URL'}`);
  return data.signedUrl;
}

/** Grava o arquivo gerado em _exports/<user>/ e devolve a URL assinada (10 min). */
export async function publicarExport(
  userId: number, empresaId: string, extensao: 'zip' | 'xlsx', conteudo: Buffer,
): Promise<{ url: string; nome: string }> {
  const nome = `NFSe_${empresaId}_${carimbo()}.${extensao}`;
  const caminho = `_exports/${userId}/${nome}`;
  const tipo = extensao === 'zip'
    ? 'application/zip'
    : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  await limparExportsAntigos(userId);
  const { error } = await sb().storage.from(BUCKET_XML).upload(caminho, conteudo, { contentType: tipo, upsert: true });
  if (error) throw new Error(`Falha ao gravar o export: ${error.message}`);
  const { data, error: e2 } = await sb().storage.from(BUCKET_XML).createSignedUrl(caminho, URL_TTL_S, { download: nome });
  if (e2 || !data?.signedUrl) throw new Error(`Falha ao gerar o link do export: ${e2?.message || 'sem URL'}`);
  return { url: data.signedUrl, nome };
}

async function limparExportsAntigos(userId: number): Promise<void> {
  const pasta = `_exports/${userId}`;
  const { data, error } = await sb().storage.from(BUCKET_XML).list(pasta, { limit: 1000 });
  if (error || !data?.length) return;
  const limite = Date.now() - EXPORT_RETENCAO_MS;
  const velhos = data
    .filter(f => f.created_at && Date.parse(f.created_at) < limite)
    .map(f => `${pasta}/${f.name}`);
  if (velhos.length) {
    const { error: e2 } = await sb().storage.from(BUCKET_XML).remove(velhos);
    if (e2) console.error('[nfse-export] limpeza de exports falhou:', e2.message);
  }
}

// ─── Consultas de apoio ao ZIP ───────────────────────────────────────────────

const PEDACO = 200;

/** Notas (com xml_path) pelas chaves, em pedaços (URL do PostgREST tem limite). */
export async function docsParaZip(empresaId: string, chaves: string[]): Promise<DocZip[]> {
  const out: DocZip[] = [];
  for (let i = 0; i < chaves.length; i += PEDACO) {
    const { data, error } = await sb()
      .from('nfse_documentos')
      .select('chave_acesso, numero, competencia, papel, cancelada, dh_emissao, dh_processamento, prestador_nome, tomador_nome, xml_path, nsu')
      .eq('empresa_id', empresaId).eq('tipo', 'NFSE')
      .in('chave_acesso', chaves.slice(i, i + PEDACO));
    if (error) throw new Error(`Erro ao buscar notas do ZIP: ${error.message}`);
    out.push(...((data || []) as unknown as DocZip[]));
  }
  // mesma chave com mais de um NSU (ressincronização): fica a de maior NSU
  const m = new Map<string, DocZip & { nsu?: number }>();
  for (const d of out as Array<DocZip & { nsu?: number }>) {
    const atual = m.get(d.chave_acesso);
    if (!atual || Number(d.nsu) > Number(atual.nsu)) m.set(d.chave_acesso, d);
  }
  return [...m.values()];
}

export async function eventosParaZip(empresaId: string, chaves: string[]): Promise<Map<string, Array<{ xml_path: string }>>> {
  const m = new Map<string, Array<{ xml_path: string }>>();
  for (let i = 0; i < chaves.length; i += PEDACO) {
    const { data, error } = await sb()
      .from('nfse_eventos')
      .select('chave_nfse, xml_path')
      .eq('empresa_id', empresaId)
      .in('chave_nfse', chaves.slice(i, i + PEDACO));
    if (error) throw new Error(`Erro ao buscar eventos do ZIP: ${error.message}`);
    for (const e of (data || []) as Array<{ chave_nfse: string; xml_path: string }>) {
      if (!m.has(e.chave_nfse)) m.set(e.chave_nfse, []);
      m.get(e.chave_nfse)!.push({ xml_path: e.xml_path });
    }
  }
  return m;
}
