/**
 * lib/nfse/nfse-crypto.ts — Custódia cifrada do certificado A1 (.pfx)
 *
 * Envelope: AES-256-GCM com chave mestra em env var (NFSE_MASTER_KEY).
 *   • A chave mestra NUNCA vai ao banco → um vazamento do Supabase entrega
 *     apenas ciphertext.
 *   • O .pfx em si já é protegido pela senha do certificado (PKCS#12), que
 *     NÃO é armazenada (decisão Messias 30/11/2026: digitada por sessão).
 *   • Resultado: duas camadas independentes (chave mestra + senha do A1).
 *
 * Gerar a chave (PowerShell):
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 *   → colar no Vercel como NFSE_MASTER_KEY (prompt interativo, nunca via echo |)
 *
 * Versão: 1.0 — 30/11/2026 — Messias + Claude DEV
 */

import crypto from 'crypto';

export interface Envelope {
  cifrado: string; // base64
  iv: string;      // base64 (12 bytes)
  tag: string;     // base64 (16 bytes)
}

function chaveMestra(): Buffer {
  const raw = (process.env.NFSE_MASTER_KEY || '').trim();
  if (!raw) throw new Error('NFSE_MASTER_KEY não configurada no ambiente.');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error(`NFSE_MASTER_KEY inválida: esperado 32 bytes em base64, recebido ${key.length}.`);
  }
  return key;
}

export function cifrar(plano: Buffer): Envelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', chaveMestra(), iv);
  const cifrado = Buffer.concat([cipher.update(plano), cipher.final()]);
  return {
    cifrado: cifrado.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

export function decifrar(env: Envelope): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', chaveMestra(), Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(env.cifrado, 'base64')), decipher.final()]);
}

/** Verifica se a chave mestra está presente e bem formada (para o diagnóstico da tela). */
export function chaveMestraOk(): boolean {
  try { chaveMestra(); return true; } catch { return false; }
}
