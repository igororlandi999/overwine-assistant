/**
 * Financeiro da Shopee POR PEDIDO, pelo escrow (v2.payment.get_escrow_detail).
 *
 * Diferente do Mercado Livre (tarifa no pedido) e da Amazon (transações
 * lançadas soltas), a Shopee entrega, por pedido, a conta inteira do repasse:
 * o que o comprador pagou, descontos e cupons de cada lado, comissão, taxa
 * de serviço, taxa de transação, frete, reembolso de devolução e o valor que
 * fica para o vendedor (`escrow_amount`). Este módulo guarda esses campos —
 * sem dado pessoal — e a regra de quando reconsultar.
 *
 * Quando consultar: pedidos em STATUS_COM_ESCROW. O valor é FINAL quando a
 * consulta foi feita com o pedido em COMPLETED ou CANCELLED; antes disso é
 * PROVISÓRIO (a Shopee ainda pode mudar comissão, frete ou reembolso) e é
 * reconsultado quando o status muda ou a cada 12 h.
 *
 * Custo: uma chamada por pedido. Cada passo consulta no máximo `max` pedidos,
 * do mais recente para o mais antigo, e para no prazo da função.
 */
import type { Cache } from '../lib/cache/cache.js';
import type { ClienteShopee } from './cliente.js';
import { CAMINHOS, STATUS_COM_ESCROW, STATUS_ESCROW_FINAL } from './contrato.js';
import { lerColecao, mesclarColecao } from './store.js';
import type { PedidoShopee } from './pedidos.js';
import { ShopeeHttpError } from './erros.js';

export interface EscrowShopee {
  orderSn: string;
  consultadoEm: string;
  /** Status do pedido no momento da consulta. */
  statusNaConsulta: string | null;
  final: boolean;
  /** Valor que a Shopee repassa ao vendedor pelo pedido. */
  escrowAmount: number | null;
  /** Repasse depois de ajustes posteriores (quando a Shopee informa). */
  escrowDepoisAjustes: number | null;
  totalAjustes: number | null;
  compradorPagou: number | null;
  precoOriginal: number | null;
  precoComDesconto: number | null;
  descontoVendedor: number | null;
  descontoShopee: number | null;
  cupomVendedor: number | null;
  cupomShopee: number | null;
  moedas: number | null;
  comissao: number | null;
  taxaServico: number | null;
  taxaTransacao: number | null;
  comissaoAfiliados: number | null;
  freteComprador: number | null;
  freteReal: number | null;
  subsidioFreteShopee: number | null;
  freteReverso: number | null;
  reembolsoDevolucao: number | null;
  impostos: number | null;
  devolucoes: number;
}

const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function normalizarEscrow(sn: string, r: Record<string, unknown>, status: string | null, agora: Date): EscrowShopee {
  const oi = (r.order_income && typeof r.order_income === 'object' ? r.order_income : {}) as Record<string, unknown>;
  const devol = Array.isArray(r.return_order_sn_list) ? r.return_order_sn_list.length : 0;
  return {
    orderSn: sn,
    consultadoEm: agora.toISOString(),
    statusNaConsulta: status,
    final: !!status && STATUS_ESCROW_FINAL.has(status),
    escrowAmount: n(oi.escrow_amount),
    escrowDepoisAjustes: n(oi.escrow_amount_after_adjustment),
    totalAjustes: n(oi.total_adjustment_amount),
    compradorPagou: n(oi.buyer_total_amount),
    precoOriginal: n(oi.order_original_price) ?? n(oi.original_price),
    precoComDesconto: n(oi.order_discounted_price),
    descontoVendedor: n(oi.order_seller_discount) ?? n(oi.seller_discount),
    descontoShopee: n(oi.shopee_discount),
    cupomVendedor: n(oi.voucher_from_seller),
    cupomShopee: n(oi.voucher_from_shopee),
    moedas: n(oi.coins),
    comissao: n(oi.commission_fee),
    taxaServico: n(oi.service_fee),
    taxaTransacao: n(oi.seller_transaction_fee),
    comissaoAfiliados: n(oi.order_ams_commission_fee),
    freteComprador: n(oi.buyer_paid_shipping_fee),
    freteReal: n(oi.actual_shipping_fee),
    subsidioFreteShopee: n(oi.shopee_shipping_rebate),
    freteReverso: n(oi.reverse_shipping_fee),
    reembolsoDevolucao: n(oi.seller_return_refund),
    impostos: n(oi.escrow_tax),
    devolucoes: devol,
  };
}

const RECONSULTA_MS = 12 * 3600 * 1000;

/** Pedidos que precisam de (re)consulta, do mais recente para o mais antigo. Exportada para teste. */
export function fila(pedidos: readonly PedidoShopee[], escrows: ReadonlyMap<string, EscrowShopee>, agora: number): PedidoShopee[] {
  return pedidos
    .filter(p => p.status && STATUS_COM_ESCROW.has(p.status) && (p.status !== 'CANCELLED' || p.pagoEm))
    .filter(p => {
      const e = escrows.get(p.orderSn);
      if (!e) return true;
      if (e.final && e.statusNaConsulta === p.status) return false;
      if (e.statusNaConsulta !== p.status) return true;
      return agora - Date.parse(e.consultadoEm) > RECONSULTA_MS;
    })
    .sort((a, b) => (b.atualizadoEm ?? '').localeCompare(a.atualizadoEm ?? ''));
}

export interface ResultadoFinanceiro { concluido: boolean; consultados: number; pendentes: number; semEscrow: number }

export async function sincronizarEscrow(
  cache: Cache, cliente: ClienteShopee, o: { agora?: () => number; prazo?: number; max?: number } = {},
): Promise<ResultadoFinanceiro> {
  const agora = o.agora ?? Date.now;
  const max = o.max ?? 15;
  const pedidos = await lerColecao<PedidoShopee>(cache, 'pedidos');
  const escrows = new Map((await lerColecao<EscrowShopee>(cache, 'escrow')).map(e => [e.orderSn, e]));
  const pend = fila(pedidos, escrows, agora());
  const novos: EscrowShopee[] = [];
  let semEscrow = 0;
  for (const p of pend.slice(0, max)) {
    if (o.prazo !== undefined && agora() >= o.prazo) break;
    try {
      const r = await cliente.get<Record<string, unknown>>(CAMINHOS.escrow, { order_sn: p.orderSn });
      novos.push(normalizarEscrow(p.orderSn, r, p.status, new Date(agora())));
    } catch (e) {
      // Pedido sem escrow disponível ainda (erro de parâmetro/dado inexistente):
      // fica para a próxima rodada. Limite, autorização e indisponibilidade sobem.
      if (e instanceof ShopeeHttpError && e.status !== 0 && e.status < 500) {
        // Marca a tentativa (sem valores, não final): reconsulta em 12 h, não a cada passo.
        semEscrow++;
        novos.push({ ...normalizarEscrow(p.orderSn, {}, p.status, new Date(agora())), final: false });
        continue;
      }
      if (novos.length) await mesclarColecao(cache, 'escrow', novos, x => x.orderSn);
      throw e;
    }
  }
  if (novos.length) await mesclarColecao(cache, 'escrow', novos, x => x.orderSn);
  const restantes = Math.max(0, pend.length - novos.length);
  return { concluido: restantes === 0, consultados: novos.length - semEscrow, pendentes: restantes, semEscrow };
}
