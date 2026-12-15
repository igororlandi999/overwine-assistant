/**
 * Contrato da Shopee Open Platform v2 usado por esta integração (SOMENTE
 * LEITURA). Tudo o que depende da documentação da Shopee fica aqui, para ser
 * revisado num lugar só. Conferido na documentação oficial em 15/12/2026.
 *
 * Assinatura (HMAC-SHA256 com a partner key, hex minúsculo):
 *   pública (auth):  partner_id + caminho + timestamp
 *   da loja:         partner_id + caminho + timestamp + access_token + shop_id
 *
 * Tokens: access_token vale 4 h (expire_in); refresh_token vale 30 dias e é
 * TROCADO a cada renovação (o antigo deixa de valer). Por isso a cadeia é
 * gravada com compare-and-set, como a do Bling.
 */

/** Hosts aceitos. Qualquer outro valor em SHOPEE_HOST é erro de configuração. */
export const HOSTS_SHOPEE = {
  'partner.shopeemobile.com': 'producao',
  'openplatform.shopee.com.br': 'producao_br',
  'partner.test-stable.shopeemobile.com': 'sandbox',
  'openplatform.sandbox.test-stable.shopee.sg': 'sandbox',
} as const;
export type HostShopee = keyof typeof HOSTS_SHOPEE;
export const HOST_PADRAO: HostShopee = 'partner.shopeemobile.com';

export const CAMINHOS = {
  autorizar: '/api/v2/shop/auth_partner',
  tokenObter: '/api/v2/auth/token/get',
  tokenRenovar: '/api/v2/auth/access_token/get',
  loja: '/api/v2/shop/get_shop_info',
  listaPedidos: '/api/v2/order/get_order_list',
  detalhePedidos: '/api/v2/order/get_order_detail',
  escrow: '/api/v2/payment/get_escrow_detail',
  /** Repasses por pedido na visão "Income Details" do Seller Center (liberado / pendente). */
  renda: '/api/v2/payment/get_income_detail',
} as const;
export type CaminhoShopee = typeof CAMINHOS[keyof typeof CAMINHOS];

/**
 * ÚNICOS caminhos que o cliente aceita chamar. São todos de LEITURA: nenhum
 * endpoint de preço, estoque, anúncio, pedido ou logística que escreva está
 * aqui, e o cliente recusa qualquer caminho fora desta lista antes da rede.
 */
export const CAMINHOS_LEITURA: ReadonlySet<string> = new Set([
  CAMINHOS.loja, CAMINHOS.listaPedidos, CAMINHOS.detalhePedidos, CAMINHOS.escrow, CAMINHOS.renda,
]);

/**
 * get_income_detail (lançada pela Shopee em 14/10/2025; documentação conferida
 * em 15/12/2026). Loja LOCAL (Brasil): income_status 1 = Released (liberado),
 * 2 = Pending (pendente). Para Released, date_from/date_to (YYYY-MM-DD) são a
 * data de liberação do repasse, com no máximo 14 dias; para Pending, a Shopee
 * devolve tudo o que está pendente agora e ignora as datas.
 */
export const RENDA_STATUS = { liberado: 1, pendente: 2 } as const;
export const RENDA_JANELA_MAX_DIAS = 14;
export const RENDA_POR_PAGINA = 50;

/** O link de autorização (sign com timestamp) vale 5 minutos (Developer Guide, Autorização). */
export const LINK_AUTORIZACAO_TTL_S = 300;

/** get_order_list aceita no máximo 15 dias por consulta. */
export const JANELA_MAX_S = 15 * 86_400;
export const PEDIDOS_POR_PAGINA = 100;
/** get_order_detail aceita de 1 a 50 order_sn por chamada. */
export const DETALHE_POR_CHAMADA = 50;

/**
 * Campos opcionais pedidos no detalhe. De propósito SEM dados pessoais do
 * comprador (nome, usuário, endereço, CPF, telefone): o dashboard não precisa
 * deles e eles não entram no Redis.
 */
export const CAMPOS_DETALHE = [
  'item_list', 'pay_time', 'total_amount', 'cancel_by', 'cancel_reason', 'buyer_cancel_reason',
  'fulfillment_flag', 'estimated_shipping_fee', 'actual_shipping_fee', 'shipping_carrier', 'payment_method',
].join(',');

export const ACCESS_TTL_PADRAO_S = 4 * 3600;
export const REFRESH_TTL_S = 30 * 86_400;

/** Status de pedido da Shopee (order_status). */
export const STATUS_SHOPEE: Record<string, { rotulo: string; venda: boolean; motivo: string }> = {
  UNPAID: { rotulo: 'Aguardando pagamento', venda: false, motivo: 'pagamento ainda não confirmado' },
  PENDING: { rotulo: 'Pendente', venda: false, motivo: 'pedido em análise pela Shopee' },
  READY_TO_SHIP: { rotulo: 'A enviar', venda: true, motivo: 'pago; aguardando envio' },
  PROCESSED: { rotulo: 'Processado', venda: true, motivo: 'pago; etiqueta gerada' },
  RETRY_SHIP: { rotulo: 'Reenvio', venda: true, motivo: 'pago; nova tentativa de envio' },
  SHIPPED: { rotulo: 'Enviado', venda: true, motivo: 'pago e enviado' },
  TO_CONFIRM_RECEIVE: { rotulo: 'Entregue (a confirmar)', venda: true, motivo: 'entregue; aguardando confirmação do comprador' },
  COMPLETED: { rotulo: 'Concluído', venda: true, motivo: 'concluído; repasse liberado' },
  TO_RETURN: { rotulo: 'Em devolução', venda: true, motivo: 'pago; devolução em andamento (o reembolso aparece no escrow)' },
  IN_CANCEL: { rotulo: 'Cancelamento solicitado', venda: false, motivo: 'cancelamento em análise' },
  CANCELLED: { rotulo: 'Cancelado', venda: false, motivo: 'cancelado' },
};

/**
 * Status em que o escrow já existe e vale consultar. Em COMPLETED e CANCELLED
 * o valor é considerado FINAL (ajustes posteriores aparecem em
 * total_adjustment_amount numa reconsulta pedida pela admin).
 */
export const STATUS_COM_ESCROW: ReadonlySet<string> = new Set([
  'SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED', 'TO_RETURN', 'CANCELLED',
]);
export const STATUS_ESCROW_FINAL: ReadonlySet<string> = new Set(['COMPLETED', 'CANCELLED']);
