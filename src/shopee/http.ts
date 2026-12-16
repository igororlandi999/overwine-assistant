/**
 * Peças de baixo nível da Shopee: assinatura, chamada HTTP crua, teto
 * diário e classificação de erro. Sem tokens: usado por auth.ts e cliente.ts.
 */
import { createHmac } from 'node:crypto';
import type { Cache } from '../lib/cache/cache.js';
import type { ConfigApp } from './config.js';
import { ShopeeHttpError, ShopeeLimiteError } from './erros.js';

const TIMEOUT_MS = 10_000;
const KD = (d: string) => `shp:req:${d}`;

/** Assinatura v2: HMAC-SHA256(partner_key, base) em hex minúsculo. */
export function assinar(partnerKey: string, base: string): string {
  return createHmac('sha256', partnerKey).update(base).digest('hex');
}

export function baseAssinatura(partnerId: number, caminho: string, ts: number, accessToken?: string, shopId?: number): string {
  return `${partnerId}${caminho}${ts}${accessToken ?? ''}${shopId ?? ''}`;
}

export interface RespostaShopee<T> {
  request_id?: string;
  error?: string;
  message?: string;
  response?: T;
  warning?: string;
}

/** Classifica o campo `error` da Shopee. Exportada para teste. */
export function classificarErro(status: number, erro: string | undefined): 'auth' | 'permissao' | 'limite' | 'parametro' | 'indisponivel' | 'outro' {
  const e = (erro ?? '').toLowerCase();
  if (status === 429 || /too_many|rate_limit|ratelimit|limit_exceed/.test(e)) return 'limite';
  if (/ac+e+s+_?token|error_auth|invalid_token|token_expire|error_token/.test(e) || status === 401) return 'auth';
  if (/permission|no_access|forbidden/.test(e) || status === 403) return 'permissao';
  if (/param|invalid|not_found|data_not_exist/.test(e) || status === 400) return 'parametro';
  if (status === 0 || status >= 500 || /server|busy|timeout|system/.test(e)) return 'indisponivel';
  return 'outro';
}

/** Chamada de rede crua, já assinada. Nunca devolve nem loga a URL (ela carrega o token). */
export async function chamarHttp<T>(
  fetcher: typeof fetch, url: string, init: RequestInit,
): Promise<{ status: number; corpo: RespostaShopee<T> & Record<string, unknown> | null }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetcher(url, { ...init, signal: ctl.signal });
    let corpo: (RespostaShopee<T> & Record<string, unknown>) | null = null;
    try { corpo = await res.json() as RespostaShopee<T> & Record<string, unknown>; } catch { /* não JSON */ }
    return { status: res.status, corpo };
  } catch (e) {
    const motivo = e instanceof Error && e.name === 'AbortError' ? 'timeout' : 'erro de rede';
    throw new ShopeeHttpError(`Shopee indisponível (${motivo})`, 0);
  } finally {
    clearTimeout(timer);
  }
}

export async function contarChamada(cache: Cache, cfg: Pick<ConfigApp, 'maxReqDia'>, agora: number): Promise<void> {
  const dia = new Date(agora).toISOString().slice(0, 10);
  if ((await cache.incr(KD(dia), 2 * 86_400)) > cfg.maxReqDia) {
    throw new ShopeeLimiteError('teto local diário de chamadas à Shopee atingido', Date.parse(`${dia}T00:00:00Z`) + 86_400_000);
  }
}

