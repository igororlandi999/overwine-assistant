/**
 * Shopee SIMULADA para os testes. Confere o que a Shopee real confere:
 * assinatura HMAC-SHA256 (pública e da loja), partner_id, access token e
 * shop_id; janela de get_order_list de no máximo 15 dias; 1 a 50 order_sn
 * no detalhe; campos de dado pessoal NUNCA pedidos. O refresh token é TROCADO
 * a cada renovação, como na Shopee real: o antigo deixa de valer.
 *
 * Tudo aqui é FICTÍCIO. Nenhum teste chama a Shopee de verdade.
 */
import { createHmac } from 'node:crypto';

export const PARTNER_ID = 1000001;
export const PARTNER_KEY = 'chave-de-parceiro-ficticia-para-teste-0001';
export const SHOP_ID = 987654321;
export const CONFIG_TESTE = {
  SHOPEE_PARTNER_ID: String(PARTNER_ID),
  SHOPEE_PARTNER_KEY: PARTNER_KEY,
  SHOPEE_REDIRECT_URL: 'https://overwine-assistant.vercel.app/api/auth/shopee-callback',
  SHOPEE_ADMIN_KEY: 'chave-admin-shopee-de-teste-com-mais-de-32-caracteres',
  SHOPEE_ALEMMAR_SHOP_ID: String(SHOP_ID),
};
export const TRAVA_SHOPEE = { SHOPEE_ALEMMAR_ENABLED: 'true' };

const assinar = (base: string) => createHmac('sha256', PARTNER_KEY).update(base).digest('hex');

export interface ItemApi { item_id: number; item_name: string; item_sku?: string; model_id?: number; model_name?: string; model_sku?: string; model_quantity_purchased: number; model_original_price: number; model_discounted_price: number }
export interface PedidoApi {
  order_sn: string; order_status: string; currency?: string; create_time: number; update_time: number; pay_time?: number;
  total_amount?: number; fulfillment_flag?: string; item_list: ItemApi[]; cancel_by?: string; cancel_reason?: string;
  /** Campos pessoais que a Shopee devolveria se pedidos: o código não pode pedi-los. */
  buyer_username?: string; recipient_address?: unknown;
}

export interface CenarioShopee {
  pedidos: PedidoApi[];
  escrow?: Record<string, Record<string, unknown>>;
  loja?: { shop_name: string; region: string };
  /** Income Details: repasses liberados (com data) e pendentes. */
  liberados?: Array<{ order_sn: string; released_amount: number; actual_payout_time: number; description?: string }>;
  pendentes?: Array<{ order_sn: string; estimated_escrow_amount: number | null; estimated_payout_time?: number }>;
  /** Força erro "too many request" nas próximas N chamadas de API da loja. */
  limite?: number;
  /** Próxima renovação de token é recusada. */
  recusarRefresh?: boolean;
}

export interface Chamada { caminho: string; params: Record<string, string>; corpo?: any }

export function pedidoApi(sn: string, criadoS: number, status: string, itens: Array<Partial<ItemApi>>, extra: Partial<PedidoApi> = {}): PedidoApi {
  return {
    order_sn: sn, order_status: status, currency: 'BRL', create_time: criadoS, update_time: criadoS + 60,
    pay_time: status === 'UNPAID' ? undefined : criadoS + 30,
    item_list: itens.map((i, k) => ({ item_id: 100 + k, item_name: 'Vinho Tinto Arcos do Convento 750ml', item_sku: '21004', model_quantity_purchased: 1, model_original_price: 120, model_discounted_price: 99.9, ...i })),
    buyer_username: 'comprador_ficticio', recipient_address: { name: 'Fulano', full_address: 'Rua Ficticia, 1' },
    ...extra,
  };
}

export function criarShopeeSimulada(c: CenarioShopee) {
  const chamadas: Chamada[] = [];
  let seq = 0;
  let access = '';
  let refresh = '';
  const codes = new Set<string>(['code-valido']);

  const resp = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });
  const erro = (e: string, status = 200) => resp(status, { request_id: 'r', error: e, message: 'simulado' });

  const emitir = () => { seq++; access = `acc-${seq}`; refresh = `ref-${seq}`; return { access_token: access, refresh_token: refresh, expire_in: 14400, request_id: 'r', error: '' }; };

  const fetch = (async (input: any, init?: any) => {
    const url = new URL(String(typeof input === 'string' ? input : input.url));
    if (!/shopee/.test(url.hostname)) throw new Error(`host inesperado: ${url.hostname}`);
    const caminho = url.pathname;
    const p = Object.fromEntries(url.searchParams.entries());
    const corpo = init?.body ? JSON.parse(String(init.body)) : undefined;
    chamadas.push({ caminho, params: p, corpo });
    if (Number(p.partner_id) !== PARTNER_ID) return erro('error_param');
    const ts = Number(p.timestamp);

    if (caminho === '/api/v2/auth/token/get' || caminho === '/api/v2/auth/access_token/get') {
      if (p.sign !== assinar(`${PARTNER_ID}${caminho}${ts}`)) return erro('error_sign');
      if (init?.method !== 'POST' || corpo?.partner_id !== PARTNER_ID || corpo?.shop_id !== SHOP_ID) return erro('error_param');
      if (caminho === '/api/v2/auth/token/get') {
        if (!codes.has(corpo.code)) return erro('error_auth');
        codes.delete(corpo.code);
        return resp(200, emitir());
      }
      if (c.recusarRefresh || corpo.refresh_token !== refresh) return erro('error_auth');
      return resp(200, emitir());
    }

    // API da loja: assinatura com token e shop.
    if (p.sign !== assinar(`${PARTNER_ID}${caminho}${ts}${p.access_token}${p.shop_id}`)) return erro('error_sign');
    if (Number(p.shop_id) !== SHOP_ID) return erro('error_shop');
    if (p.access_token !== access) return erro('invalid_acceess_token');
    if (c.limite && c.limite > 0) { c.limite--; return erro('error_too_many_request', 429); }

    if (caminho === '/api/v2/shop/get_shop_info') {
      return resp(200, { request_id: 'r', error: '', shop_name: c.loja?.shop_name ?? 'Overwine', region: c.loja?.region ?? 'BR', status: 'NORMAL', expire_time: 1830000000 });
    }
    if (caminho === '/api/v2/order/get_order_list') {
      const de = Number(p.time_from), ate = Number(p.time_to);
      if (p.time_range_field !== 'update_time' || !(ate > de) || ate - de > 15 * 86400) return erro('error_param');
      const ps = Number(p.page_size);
      if (!(ps >= 1 && ps <= 100)) return erro('error_param');
      const todos = c.pedidos.filter(o => o.update_time >= de && o.update_time <= ate).sort((a, b) => a.update_time - b.update_time);
      const ini = p.cursor ? Number(p.cursor) : 0;
      const pagina = todos.slice(ini, ini + ps);
      const mais = ini + ps < todos.length;
      return resp(200, { request_id: 'r', error: '', response: { more: mais, next_cursor: mais ? String(ini + ps) : '', order_list: pagina.map(o => ({ order_sn: o.order_sn })) } });
    }
    if (caminho === '/api/v2/order/get_order_detail') {
      const sns = (p.order_sn_list ?? '').split(',').filter(Boolean);
      if (sns.length < 1 || sns.length > 50) return erro('error_param');
      const campos = (p.response_optional_fields ?? '').split(',');
      for (const proibido of ['buyer_username', 'buyer_user_id', 'recipient_address', 'buyer_cpf_id']) if (campos.includes(proibido)) return erro('pii_pedido_no_teste');
      const lista = c.pedidos.filter(o => sns.includes(o.order_sn)).map(o => {
        const { buyer_username: _u, recipient_address: _a, ...resto } = o; // só devolve o que foi pedido
        return campos.includes('item_list') ? resto : { ...resto, item_list: undefined };
      });
      return resp(200, { request_id: 'r', error: '', response: { order_list: lista } });
    }
    if (caminho === '/api/v2/payment/get_income_detail') {
      const st = Number(p.income_status);
      const ps = Number(p.page_size);
      if (![1, 2].includes(st) || !(ps >= 1) || !/^\d{4}-\d{2}-\d{2}$/.test(p.date_from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(p.date_to ?? '')) return erro('error_param');
      const de = Date.parse(p.date_from + 'T00:00:00Z'), ate = Date.parse(p.date_to + 'T00:00:00Z');
      if (!(ate > de) || (ate - de) / 86400000 > 14) return erro('error_param');
      let todos: any[];
      if (st === 1) {
        // Loja local: Released filtrado pela data de liberação (dia inteiro de date_to incluído).
        todos = (c.liberados ?? []).filter(l => l.actual_payout_time * 1000 >= de && l.actual_payout_time * 1000 < ate + 86400000)
          .map(l => ({ order_sn: l.order_sn, description: l.description ?? 'Order Income', status: 'The payment has been successfully transferred.', currency: 'Brazilian Real', released_amount: l.released_amount, actual_payout_time: l.actual_payout_time }));
      } else {
        todos = (c.pendentes ?? []).map(x => ({ order_sn: x.order_sn, description: 'Order Income', currency: 'Brazilian Real', estimated_escrow_amount: x.estimated_escrow_amount ?? undefined, estimated_payout_time: x.estimated_payout_time }));
      }
      const ini = p.cursor ? Number(p.cursor) : 0;
      const pag = todos.slice(ini, ini + ps);
      const prox = ini + ps < todos.length ? String(ini + ps) : '';
      return resp(200, { request_id: 'r', error: '', response: { list: pag, ...(prox ? { next_page: { cursor: prox, page_size: ps } } : {}) } });
    }
    if (caminho === '/api/v2/payment/get_escrow_detail') {
      const e = c.escrow?.[p.order_sn];
      if (!e) return erro('order_not_found'); // como o sandbox v2 responde (HTTP 200)
      return resp(200, { request_id: 'r', error: '', response: { order_sn: p.order_sn, buyer_user_name: 'comprador_ficticio', return_order_sn_list: [], ...e } });
    }
    return erro('error_not_found', 404);
  }) as typeof globalThis.fetch;

  return { fetch, chamadas, tokenAtual: () => access, refreshAtual: () => refresh, novoCode: (k: string) => codes.add(k) };
}

/** Escrow fictício: valores coerentes com um pedido de R$ 99,90. */
export function escrowApi(oi: Record<string, number>, extra: Record<string, unknown> = {}) {
  return {
    order_income: {
      escrow_amount: 78.12, buyer_total_amount: 109.8, order_original_price: 120, order_discounted_price: 99.9,
      order_seller_discount: 20.1, voucher_from_seller: 0, voucher_from_shopee: 5, coins: 0,
      commission_fee: 13.99, service_fee: 5.99, seller_transaction_fee: 1.8, order_ams_commission_fee: 0,
      buyer_paid_shipping_fee: 9.9, actual_shipping_fee: 15, shopee_shipping_rebate: 5.1, reverse_shipping_fee: 0,
      seller_return_refund: 0, escrow_tax: 0, total_adjustment_amount: 0,
      ...oi,
    },
    ...extra,
  };
}
