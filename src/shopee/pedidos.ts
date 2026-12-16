/**
 * Pedidos da Shopee: sincronização incremental por `update_time`, em janelas
 * de no máximo 15 dias (limite de get_order_list), retomável entre invocações.
 *
 * Cada página de get_order_list traz até 100 order_sn; o detalhe vem em lotes
 * de até 50 (get_order_detail) e é MESCLADO na coleção pelo order_sn — o
 * mesmo pedido lido de novo substitui o anterior. É isso que impede
 * duplicidade: a chave é o order_sn, nunca a posição.
 *
 * O registro guardado é SLIM e SEM DADOS PESSOAIS do comprador: nem nome,
 * nem usuário, nem endereço, nem CPF (eles nem são pedidos à Shopee).
 */
import type { Cache } from '../lib/cache/cache.js';
import type { ClienteShopee } from './cliente.js';
import { CAMINHOS, JANELA_MAX_S, PEDIDOS_POR_PAGINA, DETALHE_POR_CHAMADA, CAMPOS_DETALHE } from './contrato.js';
import { mesclarColecao } from './store.js';
import { ShopeeHttpError } from './erros.js';

export interface ItemPedidoShopee {
  itemId: string;
  modelId: string | null;
  nome: string | null;
  modelo: string | null;
  sku: string | null;
  quantidade: number;
  precoOriginal: number | null;
  /** Preço unitário depois do desconto do vendedor (sem cupom, sem frete). */
  precoComDesconto: number | null;
}

export interface PedidoShopee {
  canal: 'shopee';
  conta: string;
  orderSn: string;
  status: string | null;
  criadoEm: string | null;
  atualizadoEm: string | null;
  pagoEm: string | null;
  moeda: string | null;
  /** total_amount: o que o comprador pagou (produtos + frete − cupons). NÃO é o líquido do vendedor. */
  totalPago: number | null;
  freteEstimado: number | null;
  freteReal: number | null;
  /** fulfilled_by_shopee (Full/FBS), fulfilled_by_local_seller etc. */
  atendimento: string | null;
  transportadora: string | null;
  cancelamento: { por: string | null; motivo: string | null } | null;
  itens: ItemPedidoShopee[];
}

interface ApiItem {
  item_id?: number; item_name?: string; item_sku?: string; model_id?: number; model_name?: string; model_sku?: string;
  model_quantity_purchased?: number; model_original_price?: number; model_discounted_price?: number;
}
interface ApiPedido {
  order_sn: string; order_status?: string; currency?: string; create_time?: number; update_time?: number; pay_time?: number;
  total_amount?: number; estimated_shipping_fee?: number; actual_shipping_fee?: number; fulfillment_flag?: string;
  shipping_carrier?: string; cancel_by?: string; cancel_reason?: string; buyer_cancel_reason?: string; item_list?: ApiItem[];
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = (s: unknown): string | null => (typeof s === 'number' && s > 0 ? new Date(s * 1000).toISOString() : null);
const txt = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

export function normalizarPedido(o: ApiPedido, conta: string): PedidoShopee {
  const cancelado = o.cancel_by || o.cancel_reason || o.buyer_cancel_reason;
  return {
    canal: 'shopee', conta, orderSn: o.order_sn,
    status: txt(o.order_status, 40),
    criadoEm: iso(o.create_time), atualizadoEm: iso(o.update_time), pagoEm: iso(o.pay_time),
    moeda: txt(o.currency, 8),
    totalPago: num(o.total_amount),
    freteEstimado: num(o.estimated_shipping_fee), freteReal: num(o.actual_shipping_fee),
    atendimento: txt(o.fulfillment_flag, 60), transportadora: txt(o.shipping_carrier, 80),
    cancelamento: cancelado ? { por: txt(o.cancel_by, 40), motivo: txt(o.cancel_reason ?? o.buyer_cancel_reason, 200) } : null,
    itens: (o.item_list ?? []).map(i => ({
      itemId: String(i.item_id ?? ''),
      modelId: i.model_id ? String(i.model_id) : null,
      nome: txt(i.item_name), modelo: txt(i.model_name, 120),
      sku: txt(i.model_sku, 80) ?? txt(i.item_sku, 80),
      quantidade: typeof i.model_quantity_purchased === 'number' ? i.model_quantity_purchased : 0,
      precoOriginal: num(i.model_original_price),
      precoComDesconto: num(i.model_discounted_price),
    })),
  };
}

interface RespostaLista { more?: boolean; next_cursor?: string; order_list?: Array<{ order_sn: string }> }

const K = { cursor: 'shp:pedidos:cursor', job: 'shp:pedidos:job' };

/** Cursor: até onde (segundos, update_time) a coleção cobre COM CERTEZA. */
interface Cursor { ate: number }
interface Job { de: number; ate: number; janelaDe: number; pagina: string; paginas: number; lidos: number; recusadas?: number }

/**
 * A documentação oficial limita cada consulta a 15 dias e NÃO declara limite
 * de quanto tempo para trás. Por segurança, se a Shopee recusar como
 * parâmetro inválido uma janela ANTIGA (mais de 30 dias), a janela é pulada,
 * contada e registrada — a carga nunca trava num histórico que a API não
 * serve. Recusa de janela recente continua sendo erro.
 */
const IDADE_MIN_PULO_S = 30 * 86_400;
const K_HIST = 'shp:pedidos:historico';
interface Historico { janelasRecusadas: number; primeiraJanelaAceita: number | null }

export interface ResultadoPedidos {
  concluido: boolean;
  chamadas: number;
  pedidos: number;
  janela: { de: string; ate: string };
  cobertoAte: string | null;
}

export interface OpcoesPedidos {
  conta: string;
  agora?: () => number;
  /** Instante (ms) a partir do qual não se inicia outra chamada (a função tem 30 s). */
  prazo?: number;
  maxChamadas?: number;
  /** Primeira carga: quantos dias para trás (padrão 365). */
  cargaInicialDias?: number;
}

/** Folga no fim da janela: pedidos atualizados nos últimos 2 min ficam para a próxima. */
const FOLGA_S = 120;

export async function sincronizarPedidos(cache: Cache, cliente: ClienteShopee, o: OpcoesPedidos): Promise<ResultadoPedidos> {
  const agora = o.agora ?? Date.now;
  const maxChamadas = o.maxChamadas ?? 12;
  const cursor = await lerJson<Cursor>(cache, K.cursor);
  let job = await lerJson<Job>(cache, K.job);
  if (!job) {
    const de = cursor?.ate ?? Math.floor(agora() / 1000) - (o.cargaInicialDias ?? 365) * 86_400;
    const ate = Math.floor(agora() / 1000) - FOLGA_S;
    if (ate <= de) return { concluido: true, chamadas: 0, pedidos: 0, janela: { de: iso(de)!, ate: iso(ate)! }, cobertoAte: cursor ? iso(cursor.ate) : null };
    job = { de, ate, janelaDe: de, pagina: '', paginas: 0, lidos: 0 };
    await cache.set(K.job, JSON.stringify(job));
  }

  let chamadas = 0, pedidos = 0;
  while (chamadas < maxChamadas && (o.prazo === undefined || agora() < o.prazo)) {
    const janelaAte = Math.min(job.janelaDe + JANELA_MAX_S, job.ate);
    let lista: RespostaLista;
    try {
      lista = await cliente.get<RespostaLista>(CAMINHOS.listaPedidos, {
        time_range_field: 'update_time', time_from: job.janelaDe, time_to: janelaAte,
        page_size: PEDIDOS_POR_PAGINA, cursor: job.pagina || undefined,
      });
    } catch (e) {
      const antiga = Math.floor(agora() / 1000) - janelaAte > IDADE_MIN_PULO_S;
      if (!(e instanceof ShopeeHttpError && antiga && !job.pagina && /param/i.test(e.tipo ?? ''))) throw e;
      chamadas++;
      const h = (await lerJson<Historico>(cache, K_HIST)) ?? { janelasRecusadas: 0, primeiraJanelaAceita: null };
      await cache.set(K_HIST, JSON.stringify({ ...h, janelasRecusadas: h.janelasRecusadas + 1 }));
      job = { ...job, janelaDe: janelaAte, recusadas: (job.recusadas ?? 0) + 1 };
      await cache.set(K.job, JSON.stringify(job));
      continue;
    }
    chamadas++;
    {
      const h = (await lerJson<Historico>(cache, K_HIST)) ?? { janelasRecusadas: 0, primeiraJanelaAceita: null };
      if (h.primeiraJanelaAceita === null || job.janelaDe < h.primeiraJanelaAceita) await cache.set(K_HIST, JSON.stringify({ ...h, primeiraJanelaAceita: job.janelaDe }));
    }
    const sns = Array.from(new Set((lista.order_list ?? []).map(x => x.order_sn).filter(s => typeof s === 'string' && s)));
    const lote: PedidoShopee[] = [];
    for (let i = 0; i < sns.length; i += DETALHE_POR_CHAMADA) {
      const d = await cliente.get<{ order_list?: ApiPedido[] }>(CAMINHOS.detalhePedidos, {
        order_sn_list: sns.slice(i, i + DETALHE_POR_CHAMADA).join(','), response_optional_fields: CAMPOS_DETALHE,
      });
      chamadas++;
      for (const p of d.order_list ?? []) if (p?.order_sn) lote.push(normalizarPedido(p, o.conta));
    }
    if (lote.length) await mesclarColecao(cache, 'pedidos', lote, p => p.orderSn);
    pedidos += lote.length;

    const mais = lista.more === true && !!lista.next_cursor;
    if (mais) {
      job = { ...job, pagina: lista.next_cursor!, paginas: job.paginas + 1, lidos: job.lidos + lote.length };
    } else if (janelaAte < job.ate) {
      job = { ...job, janelaDe: janelaAte, pagina: '', paginas: job.paginas + 1, lidos: job.lidos + lote.length };
    } else {
      await cache.set(K.cursor, JSON.stringify({ ate: job.ate } satisfies Cursor));
      await cache.del(K.job);
      return { concluido: true, chamadas, pedidos, janela: { de: iso(job.de)!, ate: iso(job.ate)! }, cobertoAte: iso(job.ate) };
    }
    await cache.set(K.job, JSON.stringify(job));
  }
  return { concluido: false, chamadas, pedidos, janela: { de: iso(job.de)!, ate: iso(job.ate)! }, cobertoAte: cursor ? iso(cursor.ate) : null };
}

export async function estadoPedidos(cache: Cache): Promise<{ cobertoAte: string | null; jobEmAndamento: boolean; lidoAteAgora: string | null; janelasRecusadas: number; primeiraJanelaAceita: string | null }> {
  const c = await lerJson<Cursor>(cache, K.cursor);
  const j = await lerJson<Job>(cache, K.job);
  const h = await lerJson<Historico>(cache, K_HIST);
  return {
    cobertoAte: c ? iso(c.ate) : null, jobEmAndamento: j !== null, lidoAteAgora: j ? iso(j.janelaDe) : null,
    janelasRecusadas: h?.janelasRecusadas ?? 0, primeiraJanelaAceita: h?.primeiraJanelaAceita ? iso(h.primeiraJanelaAceita) : null,
  };
}

async function lerJson<T>(cache: Cache, k: string): Promise<T | null> {
  const raw = await cache.get(k);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

export const CHAVES_PEDIDOS = K;
