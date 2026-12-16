/**
 * Fluxo administrativo de autorização da loja Shopee (mesmo desenho do Bling).
 *
 *  1. iniciarAutorizacao (administrador: sessão do dashboard + SHOPEE_ADMIN_KEY):
 *     state de 192 bits, uso único, 10 min, ligado à sessão e à CONTA. Devolve
 *     o link auth_partner com redirect para SHOPEE_REDIRECT_URL?st=<state>.
 *  2. A pessoa autoriza no Seller Center; a Shopee volta ao callback com
 *     `code` e `shop_id` (anexados à URL de retorno, que leva o `st`).
 *  3. concluirAutorizacao (callback público): consome o state; recusa loja
 *     diferente de <BASE>_SHOP_ID ANTES de trocar o code; troca o code;
 *     confere a loja com get_shop_info (região BR). Nada vira ativo aqui: a
 *     autorização fica PENDENTE no cache da conta.
 *  4. confirmarPendente (administrador, MESMA sessão): exige o shop_id
 *     digitado de volta e, se já houver conexão ativa, `substituir: true`.
 *
 * Esta autorização é do app "Overwine Dashboard" e não toca em nenhuma outra
 * autorização da loja (por exemplo, a da Control, que é de outro app).
 */
import { randomBytes } from 'node:crypto';
import type { Cache } from '../lib/cache/cache.js';
import { cacheDaConta } from '../lib/cache/conta-cache.js';
import { contaPorId, type Conta } from '../config/contas.js';
import { lerConfigConta, type ConfigApp } from './config.js';
import { CAMINHOS, LINK_AUTORIZACAO_TTL_S } from './contrato.js';
import { assinar, baseAssinatura, chamarHttp } from './http.js';
import {
  K, trocarCode, montarCadeia, parseCadeia, impressao, type DepsShopee, type LojaShopee, type Cadeia,
} from './auth.js';
import { ShopeeErro, ShopeeHttpError } from './erros.js';

export const KA = {
  state: (s: string) => `shopee:oauth_state:${s}`,
  pendente: 'shp:autorizacao_pendente',
};
export const STATE_TTL_S = 600;
export const PENDENTE_TTL_S = 24 * 3600;
const FORMATO_STATE = /^[a-f0-9]{48}$/;
const FORMATO_ID = /^[a-f0-9]{32}$/;

interface RegistroState { sessao: string; conta: string; criadoEm: number }
type MotivoPendente = 'primeira_conexao' | 'substituicao';
interface RegistroPendente { id: string; cadeia: Cadeia; motivo: MotivoPendente; sessao: string; criadoEm: number }

export type ResultadoCallback =
  | { resultado: 'pendente'; motivo: MotivoPendente; conta: string; loja: LojaPublica }
  | { resultado: 'recusada_loja'; conta: string; shopId: number | null }
  | { resultado: 'state_invalido' }
  | { resultado: 'falha'; codigo: string };

export interface LojaPublica { shopId: number; nome: string; regiao: string }

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

function contaShopee(id: string): Conta {
  const c = contaPorId(id);
  if (!c || c.canal !== 'shopee') throw new ShopeeErro(`conta ${id} não é da Shopee`, 'conta_invalida');
  return c;
}

/** Passo 1. Não chama a Shopee. */
export function montarLinkAutorizacao(cfg: ConfigApp, state: string, agora: number): string {
  const ts = Math.floor(agora / 1000);
  const q = new URLSearchParams({
    partner_id: String(cfg.partnerId), timestamp: String(ts),
    sign: assinar(cfg.partnerKey, baseAssinatura(cfg.partnerId, CAMINHOS.autorizar, ts)),
    redirect: `${cfg.redirectUrl}?st=${state}`,
  });
  return `https://${cfg.host}${CAMINHOS.autorizar}?${q.toString()}`;
}

export async function iniciarAutorizacao(cache: Cache, idConta: string, ctx: { sessaoId: string }, agora = Date.now()): Promise<{ url: string; expiraEmS: number }> {
  const conta = contaShopee(idConta);
  const cfg = lerConfigConta(conta);
  const state = randomBytes(24).toString('hex');
  const reg: RegistroState = { sessao: impressao(ctx.sessaoId), conta: conta.id, criadoEm: agora };
  await cache.set(KA.state(state), JSON.stringify(reg), STATE_TTL_S);
  // O state vale 10 min (o code vale 10 min), mas o LINK vale 5 (timestamp do sign).
  return { url: montarLinkAutorizacao(cfg, state, agora), expiraEmS: LINK_AUTORIZACAO_TTL_S };
}

async function consumirState(cache: Cache, state: unknown): Promise<RegistroState | null> {
  if (typeof state !== 'string' || !FORMATO_STATE.test(state)) return null;
  const raw = await cache.get(KA.state(state));
  const reg = parseJson<RegistroState>(raw);
  if (!raw || !reg || typeof reg.sessao !== 'string' || typeof reg.conta !== 'string') return null;
  if (!(await cache.delIfEquals(KA.state(state), raw))) return null;
  return reg;
}

/** get_shop_info com o token recém-obtido (ainda não gravado). */
async function lerLoja(cfg: ConfigApp, access: string, shopId: number, deps: DepsShopee): Promise<LojaShopee & { autorizacaoExpiraEm: string | null }> {
  const ts = Math.floor((deps.agora ?? Date.now)() / 1000);
  const q = new URLSearchParams({
    partner_id: String(cfg.partnerId), timestamp: String(ts), access_token: access, shop_id: String(shopId),
    sign: assinar(cfg.partnerKey, baseAssinatura(cfg.partnerId, CAMINHOS.loja, ts, access, shopId)),
  });
  const { status, corpo } = await chamarHttp<Record<string, unknown>>(deps.fetch ?? fetch, `https://${cfg.host}${CAMINHOS.loja}?${q.toString()}`, { method: 'GET' });
  const erro = typeof corpo?.error === 'string' && corpo.error ? corpo.error : '';
  if (status !== 200 || erro || !corpo) throw new ShopeeHttpError(`get_shop_info falhou (HTTP ${status}${erro ? `, ${erro.slice(0, 60)}` : ''})`, status);
  const d = (corpo.response && typeof corpo.response === 'object' ? corpo.response : corpo) as Record<string, unknown>;
  const exp = typeof d.expire_time === 'number' ? new Date(d.expire_time * 1000).toISOString() : null;
  return { shopId, nome: typeof d.shop_name === 'string' ? d.shop_name.slice(0, 120) : '', regiao: typeof d.region === 'string' ? d.region : '', autorizacaoExpiraEm: exp };
}

/** Passo 3 (callback). Nunca lança: todo desfecho vira resultado seguro. */
export async function concluirAutorizacao(
  cache: Cache, entrada: { st?: unknown; code?: unknown; shop_id?: unknown }, deps: DepsShopee = {},
): Promise<ResultadoCallback> {
  const agora = deps.agora ?? Date.now;
  try {
    const reg = await consumirState(cache, entrada.st);
    if (!reg) return { resultado: 'state_invalido' };
    const conta = contaShopee(reg.conta);
    const cfg = lerConfigConta(conta);
    const shopId = typeof entrada.shop_id === 'string' && /^\d{1,15}$/.test(entrada.shop_id) ? Number(entrada.shop_id) : null;
    if (shopId === null || shopId !== cfg.shopId) return { resultado: 'recusada_loja', conta: conta.id, shopId };
    const code = typeof entrada.code === 'string' ? entrada.code.trim() : '';
    if (!code || code.length > 512) return { resultado: 'falha', codigo: 'code_invalido' };

    const cacheConta = cacheDaConta(cache, conta);
    const tokens = await trocarCode(cacheConta, cfg, code, shopId, deps);
    const loja = await lerLoja(cfg, tokens.access, shopId, deps);
    if (loja.regiao && loja.regiao !== 'BR') return { resultado: 'recusada_loja', conta: conta.id, shopId };

    const cadeia = montarCadeia(tokens, { shopId, nome: loja.nome, regiao: loja.regiao || 'BR' });
    const motivo: MotivoPendente = (await cacheConta.get(K.cadeia)) === null ? 'primeira_conexao' : 'substituicao';
    const pendente: RegistroPendente = { id: randomBytes(16).toString('hex'), cadeia, motivo, sessao: reg.sessao, criadoEm: agora() };
    await cacheConta.set(KA.pendente, JSON.stringify(pendente), PENDENTE_TTL_S);
    if (loja.autorizacaoExpiraEm) await cacheConta.set('shp:autorizacao_expira_em', loja.autorizacaoExpiraEm);
    return { resultado: 'pendente', motivo, conta: conta.id, loja: { shopId, nome: cadeia.loja.nome, regiao: cadeia.loja.regiao } };
  } catch (e) {
    return { resultado: 'falha', codigo: e instanceof ShopeeErro ? e.codigo : 'erro_interno' };
  }
}

export class ConfirmacaoError extends Error {
  constructor(msg: string, readonly status: number, readonly codigo: string) { super(msg); }
}

function parsePendente(raw: string | null): RegistroPendente | null {
  const p = parseJson<RegistroPendente>(raw);
  if (!p || typeof p.id !== 'string' || typeof p.sessao !== 'string' || typeof p.criadoEm !== 'number') return null;
  if (p.motivo !== 'primeira_conexao' && p.motivo !== 'substituicao') return null;
  return parseCadeia(JSON.stringify(p.cadeia)) ? p : null;
}

/** Passo 4: torna ativa a autorização pendente da conta. */
export async function confirmarPendente(
  cache: Cache, idConta: string, ctx: { sessaoId: string }, entrada: { id?: unknown; shop_id?: unknown; substituir?: unknown },
): Promise<{ resultado: 'ativada'; loja: LojaPublica; substituiu: boolean }> {
  const conta = contaShopee(idConta);
  const cfg = lerConfigConta(conta);
  const cc = cacheDaConta(cache, conta);
  const raw = await cc.get(KA.pendente);
  const p = parsePendente(raw);
  if (!raw || !p) throw new ConfirmacaoError('não há autorização pendente', 404, 'sem_pendente');
  if (typeof entrada.id !== 'string' || !FORMATO_ID.test(entrada.id) || entrada.id !== p.id) {
    throw new ConfirmacaoError('identificador da autorização pendente não confere', 409, 'id_divergente');
  }
  if (impressao(ctx.sessaoId) !== p.sessao) {
    throw new ConfirmacaoError('a confirmação precisa ser feita pela mesma sessão que iniciou a autorização', 403, 'sessao_divergente');
  }
  if (String(entrada.shop_id ?? '').trim() !== String(p.cadeia.loja.shopId) || p.cadeia.loja.shopId !== cfg.shopId) {
    throw new ConfirmacaoError('shop_id informado não confere com o da loja autorizada', 409, 'loja_divergente');
  }
  const cadeia = JSON.stringify({ ...p.cadeia, geracao: randomBytes(8).toString('hex') });
  const ativaRaw = await cc.get(K.cadeia);
  let substituiu = false;
  if (ativaRaw === null) {
    if (!(await cc.setNX(K.cadeia, cadeia, 30 * 86_400))) throw new ConfirmacaoError('outra conexão foi ativada durante a confirmação', 409, 'concorrencia');
  } else {
    if (entrada.substituir !== true) throw new ConfirmacaoError('já existe conexão ativa; para trocar, envie "substituir": true', 409, 'substituicao_exige_confirmacao');
    if (!(await cc.setIfEquals(K.cadeia, ativaRaw, cadeia, 30 * 86_400))) throw new ConfirmacaoError('a conexão ativa mudou durante a confirmação', 409, 'concorrencia');
    substituiu = true;
  }
  await cc.delIfEquals(KA.pendente, raw);
  const l = p.cadeia.loja as LojaShopee;
  return { resultado: 'ativada', loja: { shopId: l.shopId, nome: l.nome, regiao: l.regiao }, substituiu };
}

/** Estado administrativo da conta, sem tokens. Não chama a Shopee. */
export async function estadoAdministrativo(cache: Cache, idConta: string, agora = Date.now()) {
  const conta = contaShopee(idConta);
  const cc = cacheDaConta(cache, conta);
  const [rawAtiva, rawPendente, recusado, expira] = await cc.mget([K.cadeia, KA.pendente, K.recusado, 'shp:autorizacao_expira_em']);
  const a = parseCadeia(rawAtiva);
  const p = parsePendente(rawPendente);
  return {
    conta: conta.id,
    ativa: a ? {
      loja: { shopId: a.loja.shopId, nome: a.loja.nome, regiao: a.loja.regiao },
      accessValidoAte: a.expiresAt > agora ? new Date(a.expiresAt).toISOString() : null,
      refreshValidoAte: new Date(a.refreshExpiresAt).toISOString(),
      autorizacaoDaLojaExpiraEm: expira,
      reautorizacaoNecessaria: recusado === impressao(rawAtiva!) || a.refreshExpiresAt <= agora,
    } : null,
    pendente: p ? {
      id: p.id, motivo: p.motivo,
      loja: { shopId: p.cadeia.loja.shopId, nome: p.cadeia.loja.nome, regiao: p.cadeia.loja.regiao },
      criadoEm: new Date(p.criadoEm).toISOString(),
      expiraEm: new Date(p.criadoEm + PENDENTE_TTL_S * 1000).toISOString(),
    } : null,
  };
}
