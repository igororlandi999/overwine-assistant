/**
 * Camada de LEITURA da Shopee: projeta os pedidos sincronizados no snapshot
 * de pedidos DA CONTA (orders-store), o mesmo formato que status, lista,
 * métricas, consolidação e o poll do dashboard já leem — como a Amazon faz
 * (src/amazon/leitura.ts). O que é só da Shopee vai em `shopee` e em valores
 * próprios (status `shopee:*`, logística `shopee_*`), nunca nos do ML.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * DECISÕES PARA REVISÃO DO PROPRIETÁRIO
 *
 * O QUE CONTA COMO VENDA (lista de permissão, como no ML; ver STATUS_SHOPEE):
 *   entram   READY_TO_SHIP, PROCESSED, RETRY_SHIP, SHIPPED, TO_CONFIRM_RECEIVE,
 *            COMPLETED, TO_RETURN (devolução em andamento: o reembolso aparece
 *            no escrow, não apaga a venda — como o partially_refunded do ML)
 *   ficam fora UNPAID, PENDING (sem pagamento), IN_CANCEL, CANCELLED, e
 *            qualquer status desconhecido até alguém decidir.
 *
 * FATURAMENTO BRUTO de um pedido = Σ (preço com desconto do VENDEDOR ×
 * quantidade). É o valor dos produtos como anunciados ao comprador. Fica fora:
 * frete, cupons (do vendedor e da Shopee) e moedas. O cupom do vendedor e a
 * comissão aparecem no financeiro (escrow), nunca descontados do bruto.
 *
 * LÍQUIDO, em três partes que nunca se misturam (revisão de 15/12/2026):
 *   - confirmado = repasse LIBERADO pela Shopee (get_income_detail, Released);
 *   - a receber  = repasse PENDENTE, no valor que a própria Shopee estima
 *                  (estimated_escrow_amount) — previsto, nunca recebido;
 *   - sem informação = venda que a Shopee ainda não lista em nenhum dos dois.
 * O líquido TOTAL do período (`liquidoCompleto`) só existe quando toda venda
 * do período tem repasse liberado e nenhuma está pendente. Nada é estimado
 * por percentual. O escrow por pedido continua sendo a fonte da COMPOSIÇÃO
 * (comissão, taxas, cupons, frete, reembolso).
 *
 * LOGÍSTICA (preservada): fulfilled_by_shopee → `shopee_full`; demais →
 * `shopee_vendedor`; ausente → null. Nunca vira `fulfillment` (Full do ML).
 */
import { createHash } from 'node:crypto';
import type { Cache } from '../lib/cache/cache.js';
import type { OrderSlim } from '../services/orders.service.js';
import {
  readManifest, writeChunk, publishManifest, type Alvo, type OrdersManifest, type OrigemPublicacao,
} from '../lib/orders-store.js';
import { STATUS_SHOPEE } from './contrato.js';
import { lerColecao } from './store.js';
import type { PedidoShopee } from './pedidos.js';
import type { EscrowShopee } from './financeiro.js';
import type { RepasseLiberado, RepassePendente } from './repasses.js';

export const PREFIXO = 'shopee:';
export function statusDeLeitura(s: string | null): string {
  return PREFIXO + (s ? s.toLowerCase() : 'desconhecido');
}

export type LogisticaShopee = 'shopee_full' | 'shopee_vendedor';
export function logisticaDoPedido(p: Pick<PedidoShopee, 'atendimento'>): LogisticaShopee | null {
  if (!p.atendimento) return null;
  return p.atendimento === 'fulfilled_by_shopee' ? 'shopee_full' : 'shopee_vendedor';
}

/** Valor dos produtos do pedido (bruto). null se algum item não tem preço. */
export function valorDosProdutos(p: PedidoShopee): number | null {
  let t = 0;
  for (const i of p.itens) {
    const preco = i.precoComDesconto ?? i.precoOriginal;
    if (preco === null) return null;
    t += preco * i.quantidade;
  }
  return arred(t);
}

export type PedidoLeituraShopee = OrderSlim & {
  conta: string;
  canal: 'shopee';
  shopee: {
    statusOriginal: string | null;
    rotulo: string;
    venda: boolean;
    logistica: LogisticaShopee | null;
    totalPago: number | null;
    freteReal: number | null;
    moeda: string | null;
    pagoEm: string | null;
    cancelamento: { por: string | null; motivo: string | null } | null;
  };
};

export function projetarPedido(p: PedidoShopee): PedidoLeituraShopee {
  const valor = valorDosProdutos(p);
  const def = p.status ? STATUS_SHOPEE[p.status] : undefined;
  const logistica = logisticaDoPedido(p);
  return {
    id: p.orderSn,
    status: statusDeLeitura(p.status),
    date_created: p.criadoEm,
    paid_amount: valor,
    total_amount: valor,
    order_items: p.itens.map(i => ({
      quantity: i.quantidade,
      unit_price: i.precoComDesconto ?? i.precoOriginal,
      item: { id: i.itemId || null, title: i.modelo ? `${i.nome ?? ''} · ${i.modelo}` : i.nome, seller_sku: i.sku, variation_id: i.modelId },
    })),
    shipping: { id: null, logistic_type: logistica },
    conta: p.conta,
    canal: 'shopee',
    shopee: {
      statusOriginal: p.status,
      rotulo: def?.rotulo ?? 'Status não informado',
      venda: def?.venda ?? false,
      logistica,
      totalPago: p.totalPago,
      freteReal: p.freteReal,
      moeda: p.moeda,
      pagoEm: p.pagoEm,
      cancelamento: p.cancelamento,
    },
  };
}

// ── Publicação no snapshot da conta ───────────────────────────────────────

const K = { assinatura: (c: string) => `shp:leitura:assinatura:${c}`, status: (a: Alvo) => `orders:sync:status:${a}` };
const POR_CHUNK = 500;

export async function publicarLeitura(cache: Cache, opts: { agora?: Date; origem?: OrigemPublicacao; consultou: boolean; resultado: 'ok' | 'parcial' | 'erro_parcial' }): Promise<{ pedidos: boolean }> {
  const agora = opts.agora ?? new Date();
  // "Nunca lido" não é "zero pedidos": sem nenhuma janela concluída e sem
  // pedido gravado, nada é publicado e a tela diz "não pronto".
  const algumaJanela = (await cache.get('shp:pedidos:cursor')) !== null;
  const gravados = await lerColecao<PedidoShopee>(cache, 'pedidos');
  const pode = gravados.length > 0 || algumaJanela;
  const pedidos = gravados.map(projetarPedido).sort((a, b) => (b.date_created ?? '').localeCompare(a.date_created ?? ''));
  let publicou = false;
  for (const alvo of ['ativos', 'cancelados'] as const) {
    const lista = alvo === 'ativos' ? pedidos : pedidos.filter(p => p.shopee.statusOriginal === 'CANCELLED');
    if (pode && await trocouAssinatura(cache, `pedidos:${alvo}`, lista)) {
      await publicarPedidos(cache, alvo, lista, agora, opts.origem ?? 'incremental');
      publicou = true;
    }
    if (opts.consultou) {
      const man = await readManifest(cache, alvo);
      await cache.set(K.status(alvo), JSON.stringify({
        ultimaVersao: man?.versao ?? null, totalRegistros: man?.totalRegistros ?? 0, newestDate: man?.newestDate ?? null,
        lastSyncAt: agora.toISOString(), lastResult: opts.resultado, emAndamento: opts.resultado !== 'ok',
      }));
    }
  }
  return { pedidos: publicou };
}

async function trocouAssinatura(cache: Cache, nome: string, valor: unknown): Promise<boolean> {
  const h = createHash('sha256').update(JSON.stringify(valor)).digest('hex');
  if ((await cache.get(K.assinatura(nome))) === h) return false;
  await cache.set(K.assinatura(nome), h);
  return true;
}

async function publicarPedidos(cache: Cache, alvo: Alvo, lista: OrderSlim[], agora: Date, origem: OrigemPublicacao): Promise<void> {
  const atual = await readManifest(cache, alvo);
  const versao = (atual?.versao ?? 0) + 1;
  const chunks: string[] = [], counts: number[] = [];
  for (let i = 0; i * POR_CHUNK < lista.length; i++) {
    const parte = lista.slice(i * POR_CHUNK, (i + 1) * POR_CHUNK);
    chunks.push(await writeChunk(cache, alvo, versao, i, parte));
    counts.push(parte.length);
  }
  const datas = lista.map(p => p.date_created).filter((d): d is string => !!d).sort();
  const man: OrdersManifest = {
    versao, chunks, totalRegistros: lista.length,
    newestDate: datas[datas.length - 1] ?? null, oldestDate: datas[0] ?? null,
    chunkSize: POR_CHUNK, updatedAt: agora.toISOString(), origem, chunkCounts: counts,
  };
  await publishManifest(cache, alvo, man);
}

// ── Financeiro da conta no período (para métricas e consolidação) ─────────

export interface FinanceiroShopeeDoPeriodo {
  pedidos: { vendas: number; escrowFinal: number; escrowProvisorio: number; semEscrow: number };
  /** Bruto (valor dos produtos) só das vendas com escrow FINAL. */
  brutoComEscrowFinal: number;
  /** Repasse (escrow, depois de ajustes) das vendas com escrow final. É dinheiro da Shopee, não estimativa. */
  liquidoFinal: number;
  /** Repasse das vendas com escrow provisório (pode mudar). */
  liquidoProvisorio: number;
  /** Composição das vendas com escrow (final + provisório). Valores positivos = custo do vendedor. */
  custos: {
    comissao: number; taxaServico: number; taxaTransacao: number; comissaoAfiliados: number;
    cupomVendedor: number; freteVendedor: number; reembolsoDevolucao: number; ajustes: number; impostos: number;
  };
  /** Bancado pela Shopee (não sai do vendedor): cupom e desconto da Shopee, moedas, subsídio de frete. */
  bancadoPelaShopee: { cupomShopee: number; descontoShopee: number; moedas: number; subsidioFrete: number };
  /** Desconto do próprio vendedor no preço (já fora do bruto, que usa o preço com desconto). */
  descontoVendedor: number;
  devolucoes: { pedidos: number };
  /**
   * Repasses oficiais (Income Details). `lido: false` = a etapa de repasses
   * ainda não leu a Shopee: confirmado/a receber ficam null, nunca zero.
   */
  repasses: {
    lido: boolean;
    vendasLiberadas: number;
    vendasPendentes: number;
    vendasSemInformacao: number;
    /** Soma do que a Shopee LIBEROU para as vendas do período. */
    liquidoConfirmado: number | null;
    /** Bruto (valor dos produtos) das vendas com repasse liberado. */
    brutoConfirmado: number;
    /** Soma do que a Shopee ESTIMA repassar às vendas pendentes. Previsto, não recebido. */
    liquidoAReceber: number | null;
    /** Vendas pendentes sem valor estimado informado pela Shopee. */
    pendentesSemValor: number;
  };
  /** Líquido do período: só quando TODA venda tem repasse liberado e nenhuma está pendente. */
  liquidoCompleto: number | null;
  moeda: string | null;
}

export function financeiroShopeeDoPeriodo(
  vendas: ReadonlyArray<{ id: string | number; paid_amount: number | null }>,
  escrows: readonly EscrowShopee[],
  repasses: { liberados: readonly RepasseLiberado[]; pendentes: readonly RepassePendente[]; lidos: boolean } = { liberados: [], pendentes: [], lidos: false },
): FinanceiroShopeeDoPeriodo {
  const por = new Map(escrows.map(e => [e.orderSn, e]));
  const r: FinanceiroShopeeDoPeriodo = {
    pedidos: { vendas: vendas.length, escrowFinal: 0, escrowProvisorio: 0, semEscrow: 0 },
    brutoComEscrowFinal: 0, liquidoFinal: 0, liquidoProvisorio: 0,
    custos: { comissao: 0, taxaServico: 0, taxaTransacao: 0, comissaoAfiliados: 0, cupomVendedor: 0, freteVendedor: 0, reembolsoDevolucao: 0, ajustes: 0, impostos: 0 },
    bancadoPelaShopee: { cupomShopee: 0, descontoShopee: 0, moedas: 0, subsidioFrete: 0 },
    descontoVendedor: 0, devolucoes: { pedidos: 0 },
    repasses: { lido: repasses.lidos, vendasLiberadas: 0, vendasPendentes: 0, vendasSemInformacao: 0, liquidoConfirmado: null, brutoConfirmado: 0, liquidoAReceber: null, pendentesSemValor: 0 },
    liquidoCompleto: null, moeda: 'BRL',
  };
  const s = (v: number | null) => v ?? 0;
  for (const v of vendas) {
    const e = por.get(String(v.id));
    // Repasse = escrow_amount + ajustes posteriores. Não usa escrow_amount_after_adjustment
    // direto porque a Shopee pode devolvê-lo zerado quando não há ajuste.
    const repasse = e && e.escrowAmount !== null ? e.escrowAmount + s(e.totalAjustes) : null;
    if (!e || repasse === null) { r.pedidos.semEscrow++; continue; }
    if (e.final) { r.pedidos.escrowFinal++; r.liquidoFinal += repasse; r.brutoComEscrowFinal += s(v.paid_amount); }
    else { r.pedidos.escrowProvisorio++; r.liquidoProvisorio += repasse; }
    const c = r.custos;
    c.comissao += Math.abs(s(e.comissao)); c.taxaServico += Math.abs(s(e.taxaServico)); c.taxaTransacao += Math.abs(s(e.taxaTransacao));
    c.comissaoAfiliados += Math.abs(s(e.comissaoAfiliados)); c.cupomVendedor += Math.abs(s(e.cupomVendedor));
    // Frete que fica com o vendedor: frete real − pago pelo comprador − subsídio da Shopee (nunca negativo).
    if (e.freteReal !== null) c.freteVendedor += Math.max(0, e.freteReal - s(e.freteComprador) - s(e.subsidioFreteShopee)) + Math.abs(s(e.freteReverso));
    c.reembolsoDevolucao += Math.abs(s(e.reembolsoDevolucao)); c.ajustes += s(e.totalAjustes); c.impostos += Math.abs(s(e.impostos));
    const b = r.bancadoPelaShopee;
    b.cupomShopee += Math.abs(s(e.cupomShopee)); b.descontoShopee += Math.abs(s(e.descontoShopee)); b.moedas += Math.abs(s(e.moedas)); b.subsidioFrete += Math.abs(s(e.subsidioFreteShopee));
    r.descontoVendedor += Math.abs(s(e.descontoVendedor));
    if (e.devolucoes > 0 || s(e.reembolsoDevolucao) !== 0) r.devolucoes.pedidos++;
  }
  r.brutoComEscrowFinal = arred(r.brutoComEscrowFinal); r.liquidoFinal = arred(r.liquidoFinal); r.liquidoProvisorio = arred(r.liquidoProvisorio);
  for (const k of Object.keys(r.custos) as Array<keyof typeof r.custos>) r.custos[k] = arred(r.custos[k]);
  for (const k of Object.keys(r.bancadoPelaShopee) as Array<keyof typeof r.bancadoPelaShopee>) r.bancadoPelaShopee[k] = arred(r.bancadoPelaShopee[k]);
  r.descontoVendedor = arred(r.descontoVendedor);
  // Repasses oficiais: liberado (confirmado), pendente (a receber), ou nenhum.
  const lib = new Map<string, number>();
  for (const l of repasses.liberados) lib.set(l.orderSn, (lib.get(l.orderSn) ?? 0) + l.valor);
  const pend = new Map<string, number | null>();
  for (const p of repasses.pendentes) {
    const atual = pend.get(p.orderSn);
    pend.set(p.orderSn, p.estimado === null ? (atual ?? null) : (atual ?? 0) + p.estimado);
  }
  const rp = r.repasses;
  if (repasses.lidos) {
    let conf = 0, aRec = 0;
    for (const v of vendas) {
      const id = String(v.id);
      // Pendente vence: pedido com parte liberada e parte pendente ainda não está quitado.
      if (pend.has(id)) {
        rp.vendasPendentes++;
        const e = pend.get(id);
        if (e === null || e === undefined) rp.pendentesSemValor++; else aRec += e;
        if (lib.has(id)) conf += lib.get(id)!;
      } else if (lib.has(id)) { rp.vendasLiberadas++; conf += lib.get(id)!; rp.brutoConfirmado += s(v.paid_amount); }
      else rp.vendasSemInformacao++;
    }
    rp.liquidoConfirmado = arred(conf);
    rp.liquidoAReceber = arred(aRec);
    rp.brutoConfirmado = arred(rp.brutoConfirmado);
  }
  r.liquidoCompleto = vendas.length === 0 ? 0
    : repasses.lidos && rp.vendasLiberadas === vendas.length ? rp.liquidoConfirmado : null;
  return r;
}

const arred = (x: number) => Math.round(x * 100) / 100;
