/**
 * lib/nfse/nfse-parser.ts — Extração de metadados do XML da NFS-e Padrão Nacional
 *
 * Port de app/nfse_parser.py (NFS-e Downloader TECHFOR) para Node/Vercel.
 *
 * Estratégia (igual ao Python): busca por NOME LOCAL da tag, ignorando
 * namespace/prefixo e posição — tolerante a variações de leiaute. A busca
 * percorre a árvore em pré-ordem (ordem do documento), como o ET.iter().
 *
 * Parser: fast-xml-parser com parseTagValue=false — a chave de acesso (50
 * dígitos) e os CNPJs com zero à esquerda PRECISAM continuar string; com o
 * default (true) virariam Number e perderiam precisão.
 *
 * Versão: 1.0 — 30/11/2026 — Messias + Claude DEV
 *   Diferenças deliberadas em relação ao Python (documentadas):
 *   (1) CANCELAMENTO por lista fechada de códigos oficiais (Anexo II — Eventos,
 *       portal gov.br/nfse): 101101 Cancelamento, 105102 Cancelamento por
 *       Substituição, 105104 Cancelamento Deferido por Análise Fiscal,
 *       305101 Cancelamento por Ofício. O Python usava a regex e(1011|1051)xx +
 *       texto "cancel", o que marcava como cancelada a nota com 101103
 *       (Solicitação de Análise Fiscal — ainda não cancela) e com 105105
 *       (Cancelamento INDEFERIDO — a nota continua válida), e não pegava 305101.
 *   (2) COMPETÊNCIA = dCompet (mês de competência fiscal da DPS), com fallback
 *       dhEmi → dhProc. O Python usava dhProc primeiro (mês de chegada no ADN),
 *       que serve para pasta, mas não é "competência" para o Financeiro.
 *   (3) PAPEL (EMITIDA/TOMADA) compara pelo CNPJ RAIZ (8 dígitos): a consulta
 *       do ADN é por CNPJ base (TipoConsulta "CnpjBase"), então notas de filial
 *       chegam no mesmo feed e eram classificadas como INTERMEDIARIA.
 */

import { XMLParser } from 'fast-xml-parser';

export const NFSE_NS = 'http://www.sped.fazenda.gov.br/nfse';

/** Códigos de evento que CANCELAM a NFS-e (efeito sistêmico de cancelamento). */
export const EVENTOS_CANCELAMENTO = new Set(['e101101', 'e105102', 'e105104', 'e305101']);

export interface MetaNfse {
  chave_acesso: string;
  numero: string;
  dh_emissao: string;
  dh_processamento: string;
  competencia: string;          // dCompet bruto (AAAA-MM-DD)
  prestador_doc: string;
  prestador_nome: string;
  tomador_doc: string;
  tomador_nome: string;
  municipio_prestacao: string;
  codigo_servico: string;
  descricao: string;
  valor_servico: number;
  valor_liquido: number;
  valor_iss: number;
  iss_retido: boolean;
  ret_irrf: number;
  ret_inss: number;
  ret_csll: number;
  ret_pis: number;
  ret_cofins: number;
  total_retido: number;
  xml_padrao_nacional: boolean;
}

export interface MetaEvento {
  chave_nfse: string;
  tipo_evento: string;          // ex.: 'e101101' ou o TipoEvento informado pela API
  codigo_evento: string;        // grupo e\d{6} encontrado no XML ('' se não achou)
  descricao_evento: string;
  dh_evento: string;
  cancelamento: boolean;
  numero_sequencial: string;
}

// ─── utilidades ──────────────────────────────────────────────────────────────

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
  processEntities: true,
  htmlEntities: false,
});

type No = unknown;

function ehObjeto(v: No): v is Record<string, No> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function parse(xml: string): Record<string, No> | null {
  if (!xml || !xml.trim()) return null;
  try {
    const limpo = xml.replace(/^﻿/, '').trim();
    const raiz = parser.parse(limpo);
    return ehObjeto(raiz) && Object.keys(raiz).length ? raiz : null;
  } catch {
    return null;
  }
}

/** Percorre a árvore em pré-ordem devolvendo [nomeLocal, nó]. */
function* percorrer(no: No): Generator<[string, No]> {
  if (!ehObjeto(no)) return;
  for (const [k, v] of Object.entries(no)) {
    if (k.startsWith('@_') || k === '#text') continue;
    const itens = Array.isArray(v) ? v : [v];
    for (const item of itens) {
      yield [k, item];
      yield* percorrer(item);
    }
  }
}

/** Primeiro nó com algum dos nomes — testa os nomes NA ORDEM (como o Python). */
function acharPrimeiro(base: No, ...nomes: string[]): No | undefined {
  for (const nome of nomes) {
    for (const [k, v] of percorrer(base)) {
      if (k === nome) return v;
    }
  }
  return undefined;
}

function textoDe(no: No | undefined): string {
  if (no === undefined || no === null) return '';
  if (typeof no === 'string' || typeof no === 'number' || typeof no === 'boolean') return String(no).trim();
  if (ehObjeto(no) && no['#text'] !== undefined) return String(no['#text']).trim();
  return '';
}

function texto(base: No, ...nomes: string[]): string {
  return textoDe(acharPrimeiro(base, ...nomes));
}

function num(valor: string): number {
  if (!valor) return 0;
  const n = Number(valor.replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

export function digitos(s: string | null | undefined): string {
  return (s || '').replace(/\D/g, '');
}

function arred2(x: number): number {
  return Math.round((x + Number.EPSILON) * 100) / 100;
}

function nomesDasTags(raiz: No): string[] {
  const out: string[] = [];
  for (const [k] of percorrer(raiz)) out.push(k);
  return out;
}

// ─── NFS-e ───────────────────────────────────────────────────────────────────

export function parseNfse(xml: string, chaveHint = ''): MetaNfse {
  const m: MetaNfse = {
    chave_acesso: chaveHint, numero: '', dh_emissao: '', dh_processamento: '', competencia: '',
    prestador_doc: '', prestador_nome: '', tomador_doc: '', tomador_nome: '',
    municipio_prestacao: '', codigo_servico: '', descricao: '',
    valor_servico: 0, valor_liquido: 0, valor_iss: 0, iss_retido: false,
    ret_irrf: 0, ret_inss: 0, ret_csll: 0, ret_pis: 0, ret_cofins: 0, total_retido: 0,
    xml_padrao_nacional: true,
  };
  const raiz = parse(xml);
  if (!raiz) {
    m.xml_padrao_nacional = false;
    return m;
  }

  // padrão nacional? (o removeNSPrefix descarta o xmlns; o URI no texto basta)
  m.xml_padrao_nacional = xml.includes(NFSE_NS);

  const inf = acharPrimeiro(raiz, 'infNFSe');
  if (ehObjeto(inf) && inf['@_Id']) {
    const ch = digitos(String(inf['@_Id']));
    if (ch.length >= 50) m.chave_acesso = ch;
  }
  m.numero = texto(raiz, 'nNFSe') || texto(raiz, 'nDPS');
  m.dh_emissao = texto(raiz, 'dhEmi');
  m.dh_processamento = texto(raiz, 'dhProc');
  m.competencia = texto(raiz, 'dCompet');

  const emit = acharPrimeiro(raiz, 'emit', 'prest');
  if (emit !== undefined) {
    m.prestador_doc = digitos(texto(emit, 'CNPJ', 'CPF'));
    m.prestador_nome = texto(emit, 'xNome', 'xRazSoc');
  }

  const toma = acharPrimeiro(raiz, 'toma', 'tomador');
  if (toma !== undefined) {
    m.tomador_doc = digitos(texto(toma, 'CNPJ', 'CPF'));
    m.tomador_nome = texto(toma, 'xNome', 'xRazSoc');
  }

  m.municipio_prestacao = texto(raiz, 'xLocPrestacao', 'xLocEmi');
  m.codigo_servico = texto(raiz, 'cTribNac');
  m.descricao = texto(raiz, 'xDescServ', 'xDisc', 'xTribNac').slice(0, 500);

  m.valor_servico = num(texto(raiz, 'vServ'));
  m.valor_liquido = num(texto(raiz, 'vLiq')) || m.valor_servico;
  m.valor_iss = num(texto(raiz, 'vISSQN'));
  // tpRetISSQN: 1 = não retido; 2 = retido pelo tomador; 3 = retido pelo intermediário
  m.iss_retido = ['2', '3'].includes(texto(raiz, 'tpRetISSQN'));

  const tribFed = acharPrimeiro(raiz, 'tribFed');
  if (tribFed !== undefined) {
    m.ret_irrf = num(texto(tribFed, 'vRetIRRF'));
    m.ret_inss = num(texto(tribFed, 'vRetCP'));
    m.ret_csll = num(texto(tribFed, 'vRetCSLL'));
    const tpPc = texto(tribFed, 'tpRetPisCofins');
    if (['1', '3', '4', '5', '9'].includes(tpPc)) m.ret_pis = num(texto(tribFed, 'vPis'));
    if (['1', '3', '4', '6', '7'].includes(tpPc)) m.ret_cofins = num(texto(tribFed, 'vCofins'));
  }

  const totalRet = num(texto(raiz, 'vTotalRet'));
  if (totalRet > 0) {
    m.total_retido = totalRet;
  } else {
    const soma = m.ret_irrf + m.ret_inss + m.ret_csll + m.ret_pis + m.ret_cofins + (m.iss_retido ? m.valor_iss : 0);
    m.total_retido = soma > 0 ? arred2(soma) : arred2(Math.max(0, m.valor_servico - m.valor_liquido));
  }
  return m;
}

// ─── Evento ──────────────────────────────────────────────────────────────────

export function parseEvento(xml: string, tipoEventoApi = ''): MetaEvento {
  const ev: MetaEvento = {
    chave_nfse: '', tipo_evento: tipoEventoApi, codigo_evento: '', descricao_evento: '',
    dh_evento: '', cancelamento: false, numero_sequencial: '',
  };
  const raiz = parse(xml);
  if (!raiz) {
    // Sem XML legível: só o código informado pela API decide (nunca o texto livre).
    const cod = `e${digitos(tipoEventoApi)}`;
    ev.cancelamento = EVENTOS_CANCELAMENTO.has(cod);
    return ev;
  }
  ev.chave_nfse = digitos(texto(raiz, 'chNFSe'));
  ev.dh_evento = texto(raiz, 'dhEvento');
  ev.numero_sequencial = texto(raiz, 'nSeqEvento');
  ev.descricao_evento = texto(raiz, 'xDesc', 'descEvento');

  const tags = nomesDasTags(raiz);
  ev.codigo_evento = tags.find(t => /^e\d{6}$/.test(t)) || '';
  if (!ev.tipo_evento) ev.tipo_evento = ev.codigo_evento;
  ev.cancelamento =
    tags.some(t => EVENTOS_CANCELAMENTO.has(t)) ||
    EVENTOS_CANCELAMENTO.has(`e${digitos(tipoEventoApi)}`);
  return ev;
}

// ─── Derivados ───────────────────────────────────────────────────────────────

/** AAAA-MM da competência fiscal: dCompet → dhEmi → dhProc; 'sem-data' se nada. */
export function competenciaDe(meta: Pick<MetaNfse, 'competencia' | 'dh_emissao' | 'dh_processamento'>): string {
  for (const v of [meta.competencia, meta.dh_emissao, meta.dh_processamento]) {
    if (v && /^\d{4}-\d{2}/.test(v)) return v.slice(0, 7);
  }
  return 'sem-data';
}

export type Papel = 'EMITIDA' | 'TOMADA' | 'INTERMEDIARIA' | 'OUTRO';

/** Papel da empresa na nota, pelo CNPJ raiz (8 dígitos). CPF (11) nunca casa. */
export function papelDe(meta: Pick<MetaNfse, 'prestador_doc' | 'tomador_doc'>, cnpjEmpresa: string): Papel {
  const raiz = digitos(cnpjEmpresa).slice(0, 8);
  const casa = (doc: string) => doc.length === 14 && doc.slice(0, 8) === raiz;
  if (casa(meta.prestador_doc)) return 'EMITIDA';
  if (casa(meta.tomador_doc)) return 'TOMADA';
  if (meta.prestador_doc || meta.tomador_doc) return 'INTERMEDIARIA';
  return 'OUTRO';
}

/** Texto ISO de data/hora → ISO válido ou null (protege o upsert de timestamptz). */
export function dataOuNull(v: string): string | null {
  if (!v) return null;
  return Number.isNaN(Date.parse(v)) ? null : v;
}
