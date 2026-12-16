/**
 * Configuração da integração Shopee, lida direto do ambiente (não por
 * getEnv): exigir variáveis da Shopee ali derrubaria o backend inteiro
 * enquanto a integração não estiver configurada. Mesmo critério do Bling e
 * da Amazon.
 *
 * Do APP (um só app, "Overwine Dashboard", Seller In House System):
 *   SHOPEE_PARTNER_ID     partner_id do app (número). Não é segredo.
 *   SHOPEE_PARTNER_KEY    partner key do app. SEGREDO: nunca sai do servidor.
 *   SHOPEE_HOST           OPCIONAL. Host da API, entre os de HOSTS_SHOPEE.
 *                         Ausente = partner.shopeemobile.com. Qualquer outro
 *                         valor é erro (nunca cai em outro host).
 *   SHOPEE_REDIRECT_URL   URL de retorno da autorização, no domínio
 *                         cadastrado no app. Precisa ser https e terminar em
 *                         /api/auth/shopee-callback.
 *   SHOPEE_ADMIN_KEY      Chave das ações administrativas shopee-* (cabeçalho
 *                         X-Admin-Key). Mínimo 32 caracteres e diferente da
 *                         ADMIN_KEY. OBRIGATÓRIA: sem ela as ações admin
 *                         falham fechadas (não há fallback para a ADMIN_KEY).
 *   SHOPEE_MAX_REQ_DIA    OPCIONAL. Teto local diário de chamadas (padrão 20.000).
 *
 * Da CONTA (base declarada no registro, ex.: SHOPEE_ALEMMAR):
 *   <BASE>_ENABLED        TRAVA. Só o valor exato "true" liga a conta.
 *   <BASE>_SHOP_ID        shop_id da loja que PODE ser conectada a esta
 *                         conta. Autorização de outra loja é recusada no
 *                         callback, e a conta não é usada sem ele.
 *
 * Nenhum valor sai deste módulo para resposta HTTP ou log: só NOMES ausentes.
 */
import type { Conta } from '../config/contas.js';
import { HOSTS_SHOPEE, HOST_PADRAO, type HostShopee } from './contrato.js';
import { ShopeeConfiguracaoError, ShopeeDesativadaError } from './erros.js';

const DO_APP = ['SHOPEE_PARTNER_ID', 'SHOPEE_PARTNER_KEY', 'SHOPEE_REDIRECT_URL'] as const;
const MAX_REQ_DIA_PADRAO = 20_000;
export const MIN_SHOPEE_ADMIN_KEY = 32;

export interface ConfigApp {
  partnerId: number;
  partnerKey: string;
  host: HostShopee;
  redirectUrl: string;
  maxReqDia: number;
}

type ContaShopee = Pick<Conta, 'id' | 'canal'> & { shopee?: { credenciaisEnv: string } };

export function nomeDaTrava(conta: ContaShopee): string | null {
  return conta.shopee ? `${conta.shopee.credenciaisEnv}_ENABLED` : null;
}
export function nomeDoShopId(conta: ContaShopee): string | null {
  return conta.shopee ? `${conta.shopee.credenciaisEnv}_SHOP_ID` : null;
}

/** A trava da conta está ligada? Só o valor exato "true" liga. */
export function shopeeHabilitada(conta: ContaShopee): boolean {
  const n = nomeDaTrava(conta);
  return n !== null && process.env[n] === 'true';
}

/** NOMES das variáveis (do app e da conta) que faltam. Vazio = completo. */
export function variaveisAusentes(conta: ContaShopee): string[] {
  if (!conta.shopee) return ['shopee (bloco ausente no registro)'];
  const nomes = [...DO_APP, nomeDoShopId(conta)!];
  return nomes.filter(n => !(process.env[n] ?? '').trim());
}

/** shop_id esperado da conta (só dígitos). */
export function shopIdEsperado(conta: ContaShopee): number {
  const n = nomeDoShopId(conta);
  const v = n ? (process.env[n] ?? '').trim() : '';
  if (!/^\d{1,15}$/.test(v)) throw new ShopeeConfiguracaoError(`${n ?? 'SHOP_ID'} ausente ou inválido para ${conta.id}`);
  return Number(v);
}

export function lerConfigApp(): ConfigApp {
  const faltam = DO_APP.filter(n => !(process.env[n] ?? '').trim());
  if (faltam.length) throw new ShopeeConfiguracaoError(`credenciais Shopee incompletas: ${faltam.join(', ')}`);
  const pid = process.env.SHOPEE_PARTNER_ID!.trim();
  if (!/^\d{1,12}$/.test(pid)) throw new ShopeeConfiguracaoError('SHOPEE_PARTNER_ID inválido');
  const hostBruto = (process.env.SHOPEE_HOST ?? '').trim();
  const host = (hostBruto || HOST_PADRAO) as HostShopee;
  if (!(host in HOSTS_SHOPEE)) throw new ShopeeConfiguracaoError('SHOPEE_HOST fora da lista permitida');
  const redirectUrl = process.env.SHOPEE_REDIRECT_URL!.trim();
  let u: URL;
  try { u = new URL(redirectUrl); } catch { throw new ShopeeConfiguracaoError('SHOPEE_REDIRECT_URL inválida'); }
  if (u.protocol !== 'https:' || u.pathname !== '/api/auth/shopee-callback' || u.search || u.hash) {
    throw new ShopeeConfiguracaoError('SHOPEE_REDIRECT_URL deve ser https://<backend>/api/auth/shopee-callback, sem parâmetros');
  }
  const bruto = (process.env.SHOPEE_MAX_REQ_DIA ?? '').trim();
  const maxReqDia = bruto ? Number(bruto) : MAX_REQ_DIA_PADRAO;
  if (!Number.isInteger(maxReqDia) || maxReqDia <= 0) throw new ShopeeConfiguracaoError('SHOPEE_MAX_REQ_DIA inválido');
  return { partnerId: Number(pid), partnerKey: process.env.SHOPEE_PARTNER_KEY!.trim(), host, redirectUrl, maxReqDia };
}

/**
 * Configuração para usar UMA conta: trava ligada e tudo presente. Lança antes
 * de qualquer chamada de rede.
 */
export function lerConfigConta(conta: ContaShopee): ConfigApp & { shopId: number } {
  if (conta.canal !== 'shopee' || !conta.shopee) throw new ShopeeConfiguracaoError(`conta ${conta.id} não é da Shopee`);
  if (!shopeeHabilitada(conta)) throw new ShopeeDesativadaError(conta.id);
  return { ...lerConfigApp(), shopId: shopIdEsperado(conta) };
}

/**
 * Chave das ações administrativas shopee-*. Sem fallback: ausente, curta ou
 * igual à ADMIN_KEY dos workflows, falha fechada. Devolve o valor só para a
 * comparação em tempo constante; nunca vai para log ou resposta.
 */
export function chaveAdminShopee(adminKeyLegada: string): string {
  const chave = (process.env.SHOPEE_ADMIN_KEY ?? '').trim();
  if (!chave) throw new ShopeeConfiguracaoError('SHOPEE_ADMIN_KEY ausente');
  if (chave.length < MIN_SHOPEE_ADMIN_KEY) throw new ShopeeConfiguracaoError(`SHOPEE_ADMIN_KEY inválida (mínimo ${MIN_SHOPEE_ADMIN_KEY} caracteres)`);
  if (chave === adminKeyLegada.trim()) throw new ShopeeConfiguracaoError('SHOPEE_ADMIN_KEY inválida (deve ser diferente da ADMIN_KEY)');
  return chave;
}
