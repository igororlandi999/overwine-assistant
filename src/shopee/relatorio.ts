/**
 * Relatório administrativo SÓ DE LEITURA da Shopee, para homologar os dados
 * reais contra o Seller Center enquanto a conta está fora de CONTAS_ATIVAS
 * (as rotas do dashboard recusam conta inativa, de propósito).
 *
 * Lê apenas o que a sincronização já gravou no Redis da conta; não chama a
 * Shopee. Sem dados pessoais (as coleções não os guardam). Mesmas regras do
 * dashboard: venda = contaComoVenda (status prefixado), período pela data de
 * criação do pedido em horário de Brasília, bruto = preço com desconto do
 * vendedor × quantidade (valorDosProdutos), financeiro por financeiroShopeeDoPeriodo.
 */
import type { Cache } from '../lib/cache/cache.js';
import { brtStartOfDay, brtEndOfDay, dentroDoPeriodo, ymdValido } from '../lib/datas-brt.js';
import { contaComoVenda } from '../lib/status-venda.js';
import { lerColecao } from './store.js';
import type { PedidoShopee } from './pedidos.js';
import type { EscrowShopee } from './financeiro.js';
import { lerRepasses } from './repasses.js';
import { projetarPedido, financeiroShopeeDoPeriodo } from './leitura.js';

const arred = (v: number) => Math.round(v * 100) / 100;

export class RelatorioInvalidoError extends Error {}

export async function montarRelatorioShopee(cache: Cache, de: unknown, ate: unknown, opts: { dados?: boolean } = {}) {
  if (typeof de !== 'string' || typeof ate !== 'string' || !ymdValido(de) || !ymdValido(ate) || de > ate) {
    throw new RelatorioInvalidoError('periodo_invalido: use "de" e "ate" em AAAA-MM-DD, de <= ate');
  }
  const ini = brtStartOfDay(de), fim = brtEndOfDay(ate);
  const [pedidos, escrows, repasses] = await Promise.all([
    lerColecao<PedidoShopee>(cache, 'pedidos'), lerColecao<EscrowShopee>(cache, 'escrow'), lerRepasses(cache),
  ]);
  const doPeriodo = pedidos.filter(p => dentroDoPeriodo(p.criadoEm, ini, fim)).map(projetarPedido);
  const porStatus: Record<string, number> = {};
  for (const p of doPeriodo) porStatus[p.shopee.statusOriginal ?? 'desconhecido'] = (porStatus[p.shopee.statusOriginal ?? 'desconhecido'] ?? 0) + 1;
  const vendas = doPeriodo.filter(p => contaComoVenda(p.status));
  const cancelados = doPeriodo.filter(p => p.shopee.statusOriginal === 'CANCELLED' || p.shopee.statusOriginal === 'IN_CANCEL');
  const bruto = arred(vendas.reduce((s, p) => s + (p.paid_amount ?? 0), 0));
  const unidades = vendas.reduce((s, p) => s + p.order_items.reduce((t, i) => t + (i.quantity ?? 0), 0), 0);
  // Ranking item a item (SKU; sem SKU, item|variação): mesma regra do dashboard da Shopee.
  const rank = new Map<string, { chave: string; titulo: string | null; pedidos: number; unidades: number; receita: number }>();
  for (const p of vendas) {
    const vistos = new Set<string>();
    for (const i of p.order_items) {
      const chave = i.item.seller_sku || `${i.item.id}|${i.item.variation_id ?? ''}`;
      const r = rank.get(chave) ?? { chave, titulo: i.item.title, pedidos: 0, unidades: 0, receita: 0 };
      if (!vistos.has(chave)) { r.pedidos++; vistos.add(chave); }
      r.unidades += i.quantity ?? 0;
      r.receita = arred(r.receita + (i.unit_price ?? 0) * (i.quantity ?? 0));
      rank.set(chave, r);
    }
  }
  const financeiro = financeiroShopeeDoPeriodo(vendas.map(v => ({ id: v.id, paid_amount: v.paid_amount })), escrows, repasses);
  const resposta = {
    periodo: { de, ate, fuso: 'America/Sao_Paulo', criterio: 'data de criação do pedido' },
    cobertura: { pedidosGravados: pedidos.length, escrowsGravados: escrows.length, repassesLiberados: repasses.liberados.length, repassesPendentes: repasses.pendentes.length, repassesLidos: repasses.lidos },
    pedidos: { total: doPeriodo.length, porStatus },
    vendas: { pedidos: vendas.length, unidades, bruto, ticketMedio: vendas.length ? arred(bruto / vendas.length) : null },
    cancelados: { pedidos: cancelados.length, valorProdutos: arred(cancelados.reduce((s, p) => s + (p.paid_amount ?? 0), 0)) },
    ranking: [...rank.values()].sort((a, b) => b.receita - a.receita || b.unidades - a.unidades),
    financeiro,
  };
  if (!opts.dados) return resposta;
  const sns = new Set(doPeriodo.map(p => p.id));
  return {
    ...resposta,
    dados: {
      pedidos: pedidos.filter(p => sns.has(p.orderSn)),
      escrows: escrows.filter(e => sns.has(e.orderSn)),
      repasses: { liberados: repasses.liberados.filter(l => sns.has(l.orderSn)), pendentes: repasses.pendentes.filter(l => sns.has(l.orderSn)) },
    },
  };
}
