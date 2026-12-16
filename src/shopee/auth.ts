/**
 * Dono único da cadeia de tokens da Shopee de UMA conta (no cache DA CONTA).
 *
 * REGRA ABSOLUTA: nenhum token, code ou partner key sai do backend. Nenhuma
 * função exportada devolve token para fora do módulo shopee e nenhum log
 * contém esses valores.
 *
 * Mesmo desenho da cadeia do Bling (src/bling/auth.ts), porque o risco é o
 * mesmo — e maior: a Shopee TROCA o refresh token a cada renovação, então
 * duas instâncias renovando ao mesmo tempo invalidariam uma a outra.
 *  - Uma chave só (`shp:tokens`) com access, validade, refresh, geração e a
 *    loja conferida: ou a cadeia nova inteira está publicada, ou a anterior.
 *  - Lock `shp:refresh_lock` (SET NX) para uma renovação por vez, e
 *    compare-and-set contra a cadeia exata lida (com a geração) para a
 *    escrita atrasada de uma instância nunca sobrescrever uma mais nova.
 *  - Renovação recusada: nada é apagado; grava-se a impressão digital da
 *    cadeia recusada por 15 min e as chamadas falham na hora pedindo nova
 *    autorização, sem martelar o endpoint de token.
 *  - Só cadeia VALIDADA (loja conferida contra <BASE>_SHOP_ID) vira ativa:
 *    parseCadeia recusa qualquer valor sem loja.
 */
import { randomBytes, createHash } from 'node:crypto';
import type { Cache } from '../lib/cache/cache.js';
import type { ConfigApp } from './config.js';
import { CAMINHOS, ACCESS_TTL_PADRAO_S, REFRESH_TTL_S } from './contrato.js';
import { assinar, baseAssinatura, chamarHttp, contarChamada } from './http.js';
import { ShopeeAutorizacaoError, ShopeeHttpError, ShopeeLimiteError } from './erros.js';

export const K = {
  cadeia: 'shp:tokens',
  lock: 'shp:refresh_lock',
  recusado: 'shp:refresh_recusado',
  chamadasToken: (janela: number) => `shp:token_calls:${janela}`,
};

const RENEW_MARGIN_MS = 10 * 60 * 1000;
const LOCK_TTL_S = 30;
const RECUSA_TTL_S = 900;
export const TETO_LOCAL_TOKEN_POR_MINUTO = 6;

export interface DepsShopee {
  fetch?: typeof fetch;
  agora?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface LojaShopee { shopId: number; nome: string; regiao: string }

export interface Cadeia {
  access: string;
  expiresAt: number;
  refresh: string;
  /** Validade do refresh (30 dias desde a última renovação). */
  refreshExpiresAt: number;
  geracao: string;
  loja: LojaShopee;
}

export interface TokensObtidos { access: string; expiresAt: number; refresh: string; refreshExpiresAt: number }

const dormir = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export function impressao(valor: string): string {
  return createHash('sha256').update(valor).digest('hex').slice(0, 16);
}

export function parseCadeia(raw: string | null): Cadeia | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Cadeia;
    if (typeof p?.access === 'string' && p.access && typeof p.refresh === 'string' && p.refresh
      && typeof p.expiresAt === 'number' && typeof p.refreshExpiresAt === 'number'
      && typeof p.geracao === 'string' && p.geracao
      && Number.isInteger(p.loja?.shopId) && p.loja.shopId > 0
      && typeof p.loja.nome === 'string' && typeof p.loja.regiao === 'string') return p;
  } catch { /* corrompido = ausente */ }
  return null;
}

export function montarCadeia(t: TokensObtidos, loja: LojaShopee): Cadeia {
  return { ...t, geracao: randomBytes(8).toString('hex'), loja };
}

interface CorpoToken { access_token?: string; refresh_token?: string; expire_in?: number; error?: string; message?: string }

/** POST assinado (assinatura pública) a um endpoint de token, com teto local por minuto. */
async function requisicaoToken(
  cache: Cache, cfg: ConfigApp, caminho: string, corpo: Record<string, string | number>, deps: DepsShopee,
): Promise<{ status: number; dados: CorpoToken | null; tipo?: string }> {
  const agora = (deps.agora ?? Date.now)();
  const janela = Math.floor(agora / 60_000);
  if ((await cache.incr(K.chamadasToken(janela), 60)) > TETO_LOCAL_TOKEN_POR_MINUTO) {
    throw new ShopeeLimiteError('teto local de chamadas ao endpoint de token da Shopee atingido', (janela + 1) * 60_000);
  }
  await contarChamada(cache, cfg, agora);
  const ts = Math.floor(agora / 1000);
  const q = new URLSearchParams({
    partner_id: String(cfg.partnerId), timestamp: String(ts),
    sign: assinar(cfg.partnerKey, baseAssinatura(cfg.partnerId, caminho, ts)),
  });
  const { status, corpo: c } = await chamarHttp<never>(deps.fetch ?? fetch, `https://${cfg.host}${caminho}?${q.toString()}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...corpo, partner_id: cfg.partnerId }),
  });
  const dados = c as CorpoToken | null;
  const erro = typeof dados?.error === 'string' && dados.error ? dados.error.slice(0, 60) : undefined;
  if (status !== 200 || erro) return { status, dados: null, tipo: erro };
  return { status, dados };
}

function tokensDaResposta(d: CorpoToken, agora: number): TokensObtidos | null {
  if (!d.access_token || !d.refresh_token) return null;
  const exp = typeof d.expire_in === 'number' && d.expire_in > 0 ? d.expire_in : ACCESS_TTL_PADRAO_S;
  return { access: d.access_token, expiresAt: agora + exp * 1000, refresh: d.refresh_token, refreshExpiresAt: agora + REFRESH_TTL_S * 1000 };
}

/** Troca o code por tokens. NÃO grava nada: autorizacao.ts decide. */
export async function trocarCode(cache: Cache, cfg: ConfigApp, code: string, shopId: number, deps: DepsShopee = {}): Promise<TokensObtidos> {
  const r = await requisicaoToken(cache, cfg, CAMINHOS.tokenObter, { code, shop_id: shopId }, deps);
  const t = r.dados ? tokensDaResposta(r.dados, (deps.agora ?? Date.now)()) : null;
  if (!t) throw new ShopeeAutorizacaoError(`troca do code recusada pela Shopee (HTTP ${r.status}${r.tipo ? `, ${r.tipo}` : ''})`);
  return t;
}

const CADEIA_TTL_S = REFRESH_TTL_S;

/**
 * Access token válido da conta, renovando com lock + compare-and-set.
 * `rejeitado`: token que a API acabou de recusar; se ainda for o atual, é
 * renovado mesmo sem ter expirado.
 */
export async function obterAccessToken(
  cache: Cache, cfg: ConfigApp & { shopId: number }, deps: DepsShopee = {}, opts: { rejeitado?: string } = {},
): Promise<{ token: string; expiresAt: number }> {
  const agora = deps.agora ?? Date.now;
  const sleep = deps.sleep ?? dormir;
  const utilizavel = (c: Cadeia | null) => !!c && c.access !== opts.rejeitado && c.expiresAt - agora() > RENEW_MARGIN_MS;
  const conferir = (c: Cadeia) => {
    if (c.loja.shopId !== cfg.shopId) throw new ShopeeAutorizacaoError('cadeia de tokens de outra loja; autorize a loja correta');
  };
  const exigirNaoRecusado = async (raw: string) => {
    if ((await cache.get(K.recusado)) === impressao(raw)) {
      throw new ShopeeAutorizacaoError('renovação recusada pela Shopee; autorize a loja novamente');
    }
  };

  const rawAtual = await cache.get(K.cadeia);
  const atual = parseCadeia(rawAtual);
  if (!atual) throw new ShopeeAutorizacaoError('Shopee não autorizada: cadeia de tokens ausente ou expirada');
  conferir(atual);
  if (utilizavel(atual)) return { token: atual.access, expiresAt: atual.expiresAt };
  await exigirNaoRecusado(rawAtual!);

  const dono = randomBytes(16).toString('hex');
  if (!(await cache.setNX(K.lock, dono, LOCK_TTL_S))) {
    for (let i = 0; i < 12; i++) {
      await sleep(500);
      const c = parseCadeia(await cache.get(K.cadeia));
      if (c && utilizavel(c)) { conferir(c); return { token: c.access, expiresAt: c.expiresAt }; }
    }
    throw new ShopeeHttpError('timeout aguardando renovação do token Shopee por outra instância', 503);
  }
  try {
    const rawLida = await cache.get(K.cadeia);
    const lida = parseCadeia(rawLida);
    if (!lida) throw new ShopeeAutorizacaoError('Shopee não autorizada: cadeia de tokens ausente ou expirada');
    conferir(lida);
    if (utilizavel(lida)) return { token: lida.access, expiresAt: lida.expiresAt };
    await exigirNaoRecusado(rawLida!);

    const r = await requisicaoToken(cache, cfg, CAMINHOS.tokenRenovar, { refresh_token: lida.refresh, shop_id: cfg.shopId }, deps);
    const t = r.dados ? tokensDaResposta(r.dados, agora()) : null;
    if (t) {
      const nova = montarCadeia(t, lida.loja);
      if (await cache.setIfEquals(K.cadeia, rawLida!, JSON.stringify(nova), CADEIA_TTL_S)) return { token: nova.access, expiresAt: nova.expiresAt };
      const vencedora = parseCadeia(await cache.get(K.cadeia));
      if (vencedora && utilizavel(vencedora)) { conferir(vencedora); return { token: vencedora.access, expiresAt: vencedora.expiresAt }; }
      throw new ShopeeHttpError('cadeia de tokens alterada durante a renovação; tente novamente', 409);
    }
    if (r.status === 200 || r.status === 400 || r.status === 401 || r.status === 403) {
      // Erro de negócio no endpoint de token (refresh inválido/expirado).
      await cache.set(K.recusado, impressao(rawLida!), RECUSA_TTL_S);
      throw new ShopeeAutorizacaoError(`renovação recusada pela Shopee (HTTP ${r.status}${r.tipo ? `, ${r.tipo}` : ''}); autorize a loja novamente`);
    }
    throw new ShopeeHttpError(`falha ao renovar token Shopee (HTTP ${r.status})`, r.status, r.tipo);
  } finally {
    await cache.delIfEquals(K.lock, dono);
  }
}

/** Estado da autorização, sem tokens e sem chamar a Shopee. */
export async function estadoAutorizacao(cache: Cache, agora = Date.now()) {
  const [raw, recusado] = await cache.mget([K.cadeia, K.recusado]);
  const c = parseCadeia(raw);
  const recusada = !!c && recusado === impressao(raw!);
  return {
    autorizada: !!c && !recusada,
    loja: c ? { shopId: c.loja.shopId, nome: c.loja.nome, regiao: c.loja.regiao } : null,
    accessValidoAte: c && c.expiresAt > agora ? new Date(c.expiresAt).toISOString() : null,
    refreshValidoAte: c ? new Date(c.refreshExpiresAt).toISOString() : null,
    reautorizacaoNecessaria: !c || recusada || c.refreshExpiresAt <= agora,
  };
}
