/**
 * lib/nfse/nfse-adn-client.ts — Cliente da API do ADN (NFS-e Padrão Nacional)
 *
 * Port de app/adn_client.py (NFS-e Downloader TECHFOR) para Node/Vercel.
 *
 * Autenticação: mTLS com certificado A1 (.pfx) — https.Agent aceita o PKCS#12
 * direto em memória (sem PEM temporário em disco, diferente do Python).
 *
 * Contrato observado (manual dos contribuintes + ferramenta iurijw) — A SER
 * CONFIRMADO no primeiro "Conectar" real (ação do spike 30/11/2026):
 *   GET {base}/DFe/{nsu}?lote=true&cnpjConsulta={cnpj}
 *     -> 200 JSON { StatusProcessamento, LoteDFe: [ {NSU, ChaveAcesso,
 *                   TipoDocumento ("NFSE"|"EVENTO"), TipoEvento, ArquivoXml (base64, gzip)} ] }
 *     -> 404 ou StatusProcessamento == "NENHUM_DOCUMENTO_LOCALIZADO" => fim do feed
 *   GET {base}/NFSe/{chave}/Eventos
 *
 * Só GET: o módulo é de consulta — não emite, não cancela, não assina nada.
 *
 * Versão: 1.4 — 30/11/2026 — Messias + Claude DEV
 *   v1.4: testarConexao(prazo?) — o "Conectar" desiste em ~20 s em vez de
 *         ~50 s de retentativas quando o ADN derruba a conexão (ECONNRESET
 *         intermitente observado em 30/11/2026 15:53).
 *   v1.3: PRAZO por invocação (sincronização serverless): buscarLote(nsu, prazo)
 *         limita o timeout de cada GET ao tempo restante e, se a retentativa
 *         (429/5xx/rede) não couber no prazo, lança AdnPrazoError — retomável na
 *         próxima invocação, sem estourar o maxDuration da Vercel. Sem prazo,
 *         o comportamento é idêntico à v1.2.
 *   v1.2: cnpjConsulta OBRIGATÓRIO em toda chamada — desde 03/11/2026 o ADN
 *         responde 400 REJEICAO (Erros vazio, TipoConsulta InscricaoCertificado)
 *         quando o parâmetro falta. Confirmado no teste real de 30/11/2026 15:07.
 *         Contrato confirmado: StatusProcessamento ∈ DOCUMENTOS_LOCALIZADOS |
 *         NENHUM_DOCUMENTO_LOCALIZADO | REJEICAO; NSU exclusivo (próxima página
 *         parte do MAIOR NSU recebido, nunca +1); 404 + E2220 = fim da fila.
 *   v1.1: lerCertificado() usa OpenSSL nativo (tls.createSecureContext +
 *         crypto.X509Certificate) com node-forge como fallback — PFX exportado
 *         pelo Windows 11 falhava no forge ("Unsupported PKCS#12 SafeBag type").
 *   v1.0: versão inicial
 */

import https from 'https';
import tls from 'tls';
import crypto from 'crypto';
import zlib from 'zlib';
import forge from 'node-forge';

export const AMBIENTES: Record<string, string> = {
  producao:          'https://adn.nfse.gov.br/contribuintes',
  producao_restrita: 'https://adn.producaorestrita.nfse.gov.br/contribuintes',
};

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const MAX_TENTATIVAS = 5;
const TIMEOUT_MS = 30_000;
/** v1.3: abaixo disso não vale iniciar um GET/espera — devolve o controle ao chamador */
const PRAZO_MINIMO_MS = 3_000;

export class AdnError extends Error {
  status?: number;
  corpo?: string;
  constructor(mensagem: string, status?: number, corpo?: string) {
    super(mensagem);
    this.name = 'AdnError';
    this.status = status;
    this.corpo = corpo;
  }
}

/** v1.3: o prazo da invocação acabou antes da resposta/retentativa — retomar na próxima. */
export class AdnPrazoError extends AdnError {
  constructor(mensagem: string, status?: number, corpo?: string) {
    super(mensagem, status, corpo);
    this.name = 'AdnPrazoError';
  }
}

export interface InfoCertificado {
  subject: string;
  cnpj: string;
  valido_ate: string;   // ISO
  valido_desde: string; // ISO
  emissor: string;
  expirado: boolean;
}

export interface RespostaHttp {
  status: number;
  texto: string;
  json: any | null;
  headers: Record<string, string | string[] | undefined>;
}

// ─── CERTIFICADO ─────────────────────────────────────────────────────────────

/** O e-CNPJ ICP-Brasil traz "RAZAO SOCIAL:12345678000199" no CN. */
function extrairCnpj(cn: string): string {
  const m = cn.match(/:(\d{14})/);
  return m ? m[1] : '';
}

/** Mensagens do OpenSSL que significam "senha errada" (não "formato não suportado"). */
const RE_SENHA_ERRADA = /mac verify failure|mac verify error|invalid password|bad decrypt/i;

function infoDeX509(x: crypto.X509Certificate): InfoCertificado {
  const subject = x.subject.split('\n').join(', ');
  const cn = (x.subject.split('\n').find(l => l.startsWith('CN=')) || '').slice(3);
  const ate = new Date(x.validTo);
  return {
    subject,
    cnpj: extrairCnpj(cn),
    valido_ate: ate.toISOString(),
    valido_desde: new Date(x.validFrom).toISOString(),
    emissor: x.issuer.split('\n').join(', '),
    expirado: ate < new Date(),
  };
}

/**
 * Leitor 1 (preferencial): OpenSSL nativo do Node via tls.createSecureContext.
 * É o MESMO parser que o https.Agent usa no mTLS, então "abriu aqui" == "vai
 * abrir na conexão". Entende PBES2/AES-256 (export do Windows 11) e 3DES
 * (Windows 10). Devolve null quando o formato não é suportado (ex.: RC2-40
 * de ferramentas antigas) para o leitor 2 tentar.
 */
function lerCertificadoNativo(pfx: Buffer, senha: string): InfoCertificado | null {
  let ctx: tls.SecureContext;
  try {
    ctx = tls.createSecureContext({ pfx, passphrase: senha });
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (RE_SENHA_ERRADA.test(msg)) {
      throw new AdnError('Não foi possível abrir o certificado: senha incorreta.');
    }
    return null; // formato não suportado pelo OpenSSL → tentar node-forge
  }
  // getCertificate(false) devolve o DER do certificado do titular (API interna
  // estável do Node ≥ 12; se ausente, cai para o leitor 2 só para extrair os dados).
  const der: Buffer | undefined = (ctx as any).context?.getCertificate?.(false);
  if (!der || !der.length) return null;
  return infoDeX509(new crypto.X509Certificate(der));
}

/** Leitor 2 (fallback): node-forge — formatos legados que o OpenSSL 3 não abre. */
function lerCertificadoForge(pfx: Buffer, senha: string): InfoCertificado {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString('binary')));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, senha);
  } catch (e: any) {
    throw new AdnError(`Não foi possível abrir o certificado: senha incorreta ou arquivo inválido (${e?.message || e}).`);
  }

  const certBag = forge.pki.oids.certBag;
  const keyBag = forge.pki.oids.pkcs8ShroudedKeyBag;
  const certs = (p12.getBags({ bagType: certBag })[certBag] || [])
    .map(b => b.cert)
    .filter((c): c is forge.pki.Certificate => !!c);
  const chaves = (p12.getBags({ bagType: keyBag })[keyBag] || [])
    .map(b => b.key)
    .filter((k): k is forge.pki.rsa.PrivateKey => !!k);

  if (!certs.length || !chaves.length) {
    throw new AdnError('O arquivo .pfx não contém chave privada e certificado.');
  }

  // Certificado do titular = o que casa com a chave privada (os demais são a cadeia)
  const chave = chaves[0];
  const titular =
    certs.find(c => {
      const pub = c.publicKey as forge.pki.rsa.PublicKey;
      return pub?.n && chave.n && pub.n.compareTo(chave.n) === 0;
    }) || certs[0];

  const fmt = (attrs: forge.pki.CertificateField[]) =>
    attrs.map(a => `${a.shortName || a.name}=${a.value}`).join(', ');
  const cn = String(titular.subject.getField('CN')?.value || '');
  const agora = new Date();

  return {
    subject: fmt(titular.subject.attributes),
    cnpj: extrairCnpj(cn),
    valido_ate: titular.validity.notAfter.toISOString(),
    valido_desde: titular.validity.notBefore.toISOString(),
    emissor: fmt(titular.issuer.attributes),
    expirado: titular.validity.notAfter < agora,
  };
}

/**
 * Abre o .pfx com a senha e devolve os dados do certificado.
 * Lança AdnError se a senha estiver errada ou o arquivo for inválido.
 *
 * v1.1: OpenSSL nativo primeiro (export do Windows 11 gerava
 * "Unsupported PKCS#12 SafeBag type" no node-forge); forge só como fallback.
 */
export function lerCertificado(pfx: Buffer, senha: string): InfoCertificado {
  const nativo = lerCertificadoNativo(pfx, senha);
  if (nativo) return nativo;
  return lerCertificadoForge(pfx, senha);
}

// ─── XML ─────────────────────────────────────────────────────────────────────

/** ArquivoXml vem em base64 (às vezes URL-safe); o conteúdo costuma ser gzip. */
export function decodificarArquivoXml(b64: string): string {
  if (!b64) return '';
  let norm = b64.replace(/-/g, '+').replace(/_/g, '/');
  norm += '='.repeat((4 - (norm.length % 4)) % 4);
  let dados = Buffer.from(norm, 'base64');
  if (dados.length > 2 && dados[0] === 0x1f && dados[1] === 0x8b) {
    dados = zlib.gunzipSync(dados);
  }
  return dados.toString('utf8');
}

// ─── CLIENTE ─────────────────────────────────────────────────────────────────

export class AdnClient {
  readonly base: string;
  readonly ambiente: string;
  /** CNPJ (14 dígitos) consultado — obrigatório no ADN desde 03/11/2026 */
  readonly cnpjConsulta: string;
  private agent: https.Agent;
  /** pausa adaptativa entre lotes (429 dobra até 10s) — usada pela sincronização */
  pausaMs = 1000;

  constructor(pfx: Buffer, senha: string, ambiente: string = 'producao', cnpjConsulta: string = '') {
    if (!AMBIENTES[ambiente]) throw new AdnError(`Ambiente desconhecido: ${ambiente}`);
    const cnpj = cnpjConsulta.replace(/\D/g, '');
    if (cnpj.length !== 14) throw new AdnError(`cnpjConsulta inválido (${cnpjConsulta}): o ADN exige o CNPJ de 14 dígitos.`);
    this.cnpjConsulta = cnpj;
    this.ambiente = ambiente;
    this.base = AMBIENTES[ambiente];
    this.agent = new https.Agent({
      pfx,
      passphrase: senha,
      keepAlive: true,
      maxSockets: 2,
    });
  }

  fechar(): void {
    this.agent.destroy();
  }

  private requisicao(url: string, timeoutMs: number = TIMEOUT_MS): Promise<RespostaHttp> {
    return new Promise((resolve, reject) => {
      const req = https.request(
        url,
        {
          method: 'GET',
          agent: this.agent,
          headers: { Accept: 'application/json', 'User-Agent': 'TECHFOR-RMS-RAISA-NFSe/1.0' },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const texto = Buffer.concat(chunks).toString('utf8');
            let json: any = null;
            try { json = texto ? JSON.parse(texto) : null; } catch { json = null; }
            resolve({ status: res.statusCode || 0, texto, json, headers: res.headers });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`Timeout de ${Math.round(timeoutMs / 1000)}s`)));
      req.on('error', reject);
      req.end();
    });
  }

  private async get(url: string, prazo?: number): Promise<RespostaHttp> {
    let erroFinal: AdnError | null = null;
    for (let tentativa = 1; tentativa <= MAX_TENTATIVAS; tentativa++) {
      // v1.3: sem prazo → TIMEOUT_MS cheio (comportamento v1.2)
      const restante = prazo ? prazo - Date.now() : TIMEOUT_MS;
      if (restante < PRAZO_MINIMO_MS) {
        throw new AdnPrazoError(`Prazo da invocação esgotado antes de chamar o ADN (${url})`, erroFinal?.status, erroFinal?.corpo);
      }
      let resp: RespostaHttp;
      try {
        resp = await this.requisicao(url, Math.min(TIMEOUT_MS, restante));
      } catch (e: any) {
        erroFinal = new AdnError(`Falha de rede ao chamar ${url}: ${e?.message || e}`);
        await dormirNoPrazo(Math.min(2 ** tentativa, 20) * 1000, prazo, erroFinal);
        continue;
      }
      if (RETRY_STATUS.has(resp.status)) {
        const ra = Number(resp.headers['retry-after']);
        const esperaS = Number.isFinite(ra) && ra > 0 ? ra : Math.min(2 ** tentativa, 30);
        if (resp.status === 429) this.pausaMs = Math.min(this.pausaMs * 2, 10_000);
        erroFinal = new AdnError(`HTTP ${resp.status} em ${url}`, resp.status, resp.texto.slice(0, 500));
        await dormirNoPrazo(esperaS * 1000, prazo, erroFinal);
        continue;
      }
      return resp;
    }
    throw erroFinal || new AdnError(`Falha após ${MAX_TENTATIVAS} tentativas em ${url}`);
  }

  /**
   * Retorna { status, corpo }. 404 => fim do feed (corpo vazio).
   * v1.3: `prazo` (epoch ms) opcional — ver AdnPrazoError.
   */
  async buscarLote(nsu: number, prazo?: number): Promise<{ status: number; corpo: any; bruto: string }> {
    const resp = await this.get(`${this.base}/DFe/${nsu}?lote=true&cnpjConsulta=${this.cnpjConsulta}`, prazo);
    if (resp.status === 404) return { status: 404, corpo: {}, bruto: resp.texto };
    if (resp.status !== 200) {
      throw new AdnError(`A API respondeu HTTP ${resp.status} no NSU ${nsu}.`, resp.status, resp.texto.slice(0, 1000));
    }
    if (resp.json === null) {
      throw new AdnError('Resposta da API não é JSON válido.', resp.status, resp.texto.slice(0, 1000));
    }
    return { status: 200, corpo: resp.json, bruto: resp.texto };
  }

  /**
   * Sonda o NSU 0 para validar certificado/mTLS. Devolve também o bruto para conferência.
   * v1.4: `prazo` (epoch ms) opcional — ver AdnPrazoError.
   */
  async testarConexao(prazo?: number): Promise<{
    ok: true;
    status_http: number;
    status_processamento: string | null;
    documentos_no_primeiro_lote: number;
    ambiente: string;
    cnpj_consulta: string;
    amostra_bruta: string;
  }> {
    const { status, corpo, bruto } = await this.buscarLote(0, prazo);
    const lote: any[] = Array.isArray(corpo?.LoteDFe) ? corpo.LoteDFe : [];
    // amostra sem o base64 dos XMLs (pode ser enorme) — mostra as chaves do contrato
    const amostra = status === 200
      ? JSON.stringify({
          ...corpo,
          LoteDFe: lote.slice(0, 3).map(i => ({ ...i, ArquivoXml: i?.ArquivoXml ? `<base64 ${String(i.ArquivoXml).length} chars>` : i?.ArquivoXml })),
          _total_itens_no_lote: lote.length,
        }, null, 2)
      : bruto;
    return {
      ok: true,
      status_http: status,
      status_processamento: corpo?.StatusProcessamento ?? null,
      documentos_no_primeiro_lote: lote.length,
      ambiente: this.ambiente,
      cnpj_consulta: this.cnpjConsulta,
      amostra_bruta: amostra.slice(0, 6000),
    };
  }

  /** GET /NFSe/{chave}/Eventos — devolve (status, json) sem interpretar. */
  async eventosPorChave(chave: string): Promise<{ status: number; corpo: any }> {
    const resp = await this.get(`${this.base}/NFSe/${encodeURIComponent(chave)}/Eventos?cnpjConsulta=${this.cnpjConsulta}`);
    if (resp.status === 404) return { status: 404, corpo: {} };
    if (resp.status !== 200) {
      throw new AdnError(`HTTP ${resp.status} ao consultar eventos de ${chave}`, resp.status, resp.texto.slice(0, 500));
    }
    return { status: 200, corpo: resp.json ?? { _bruto: resp.texto.slice(0, 2000) } };
  }
}

function dormir(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/** v1.3: espera a retentativa só se couber no prazo; senão AdnPrazoError (retomável). */
async function dormirNoPrazo(ms: number, prazo: number | undefined, erro: AdnError | null): Promise<void> {
  if (prazo && Date.now() + ms > prazo - PRAZO_MINIMO_MS) {
    throw new AdnPrazoError(
      `Prazo da invocação esgotado aguardando retentativa do ADN (${erro?.message || 'sem detalhe'})`,
      erro?.status,
      erro?.corpo,
    );
  }
  await dormir(ms);
}
