/**
 * Cliente HTTP da Shopee Open Platform v2 para UMA conta: assinatura, access
 * token, teto local e tradução de erros. Só LEITURA: recusa, antes da rede,
 * qualquer caminho fora de CAMINHOS_LEITURA.
 *
 * Erros de negócio chegam com HTTP 200 e `error` preenchido; o cliente trata
 * os dois casos (HTTP e `error`) da mesma forma.
 *
 * Limite: a Shopee não publica um balde por operação como a Amazon. Há duas
 * defesas: (1) teto local diário de chamadas por conta (SHOPEE_MAX_REQ_DIA),
 * para um defeito de código não gastar a cota; (2) ao receber "too many
 * request" (ou HTTP 429), grava-se uma pausa de 60 s no cache da conta, e
 * toda chamada durante a pausa falha na hora com ShopeeLimiteError, sem ir à
 * rede. Quem sincroniza para e continua na próxima invocação.
 */
import type { Cache } from '../lib/cache/cache.js';
import { CAMINHOS_LEITURA, type CaminhoShopee } from './contrato.js';
import type { ConfigApp } from './config.js';
import { obterAccessToken, type DepsShopee } from './auth.js';
import { assinar, baseAssinatura, chamarHttp, classificarErro, contarChamada } from './http.js';
import {
  ShopeeAutorizacaoError, ShopeeHttpError, ShopeeLimiteError, ShopeePermissaoError,
} from './erros.js';

const PAUSA_LIMITE_S = 60;
const K = { pausa: 'shp:limite_ate' };

export interface ClienteShopee {
  get<T>(caminho: CaminhoShopee, params?: Record<string, string | number | boolean | undefined>): Promise<T>;
}

export function criarClienteShopee(cache: Cache, cfg: ConfigApp & { shopId: number }, deps: DepsShopee = {}): ClienteShopee {
  const agora = deps.agora ?? Date.now;
  const fetcher = deps.fetch ?? fetch;

  async function uma<T>(caminho: CaminhoShopee, params: Record<string, string | number | boolean | undefined>, rejeitado?: string): Promise<{ ok: true; valor: T } | { ok: false; token: string }> {
    const pausa = Number(await cache.get(K.pausa));
    if (pausa && pausa > agora()) throw new ShopeeLimiteError('Shopee pediu pausa por excesso de chamadas', pausa);
    const tok = await obterAccessToken(cache, cfg, deps, rejeitado ? { rejeitado } : {});
    await contarChamada(cache, cfg, agora());
    const ts = Math.floor(agora() / 1000);
    const q = new URLSearchParams({
      partner_id: String(cfg.partnerId), timestamp: String(ts), access_token: tok.token, shop_id: String(cfg.shopId),
      sign: assinar(cfg.partnerKey, baseAssinatura(cfg.partnerId, caminho, ts, tok.token, cfg.shopId)),
    });
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
    const { status, corpo } = await chamarHttp<T>(fetcher, `https://${cfg.host}${caminho}?${q.toString()}`, { method: 'GET' });
    const erro = typeof corpo?.error === 'string' && corpo.error ? corpo.error : undefined;
    if (status === 200 && !erro && corpo) return { ok: true, valor: (corpo.response ?? {}) as T };
    const tipo = classificarErro(status, erro);
    const rotulo = `${caminho} (HTTP ${status}${erro ? `, ${erro.slice(0, 60)}` : ''})`;
    if (tipo === 'auth') return { ok: false, token: tok.token };
    if (tipo === 'limite') {
      const ate = agora() + PAUSA_LIMITE_S * 1000;
      await cache.set(K.pausa, String(ate), PAUSA_LIMITE_S);
      throw new ShopeeLimiteError(`limite da Shopee em ${rotulo}`, ate);
    }
    if (tipo === 'permissao') throw new ShopeePermissaoError(`app sem permissão para ${rotulo}`);
    throw new ShopeeHttpError(`falha em ${rotulo}`, status, erro?.slice(0, 60));
  }

  return {
    async get<T>(caminho: CaminhoShopee, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
      if (!CAMINHOS_LEITURA.has(caminho)) throw new ShopeeHttpError(`caminho não permitido: ${caminho}`, 0, 'somente_leitura');
      const r1 = await uma<T>(caminho, params);
      if (r1.ok) return r1.valor;
      // Token recusado: uma renovação forçada e uma segunda tentativa, só.
      const r2 = await uma<T>(caminho, params, r1.token);
      if (r2.ok) return r2.valor;
      throw new ShopeeAutorizacaoError('access token recusado pela Shopee mesmo após renovação; autorize a loja novamente');
    },
  };
}
