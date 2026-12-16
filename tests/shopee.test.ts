/**
 * Integração Shopee (somente leitura) — tudo contra a Shopee SIMULADA
 * (tests/shopee-simulada.ts). Nenhum teste chama a Shopee real; os números
 * aqui são fictícios e servem para travar REGRAS, não para validar dados.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { FakeCache, TEST_ENV } from './fake-cache.js';
import { setCacheForTests } from '../src/lib/cache/cache.js';
import { resetEnvForTests } from '../src/config/env.js';
import { createSession } from '../src/lib/session.js';
import { contaPorId, descreverContas, resolverContaDeAcao, ContaInvalidaError, type Conta } from '../src/config/contas.js';
import { cacheDaConta } from '../src/lib/cache/conta-cache.js';
import { type OrdersManifest, writeChunk, publishManifest } from '../src/lib/orders-store.js';
import type { OrderSlim } from '../src/services/orders.service.js';
import { contaComoVenda, contaComoVendaShopee, STATUS_VENDA_SHOPEE } from '../src/lib/status-venda.js';
import { STATUS_SHOPEE, CAMINHOS } from '../src/shopee/contrato.js';
import { lerConfigApp, chaveAdminShopee, shopeeHabilitada } from '../src/shopee/config.js';
import { assinar, baseAssinatura, classificarErro } from '../src/shopee/http.js';
import { criarClienteShopee } from '../src/shopee/cliente.js';
import { K as KT, obterAccessToken, parseCadeia } from '../src/shopee/auth.js';
import { normalizarPedido } from '../src/shopee/pedidos.js';
import { fila, normalizarEscrow } from '../src/shopee/financeiro.js';
import { projetarPedido, financeiroShopeeDoPeriodo, valorDosProdutos } from '../src/shopee/leitura.js';
import { lerColecao } from '../src/shopee/store.js';
import { itensDaResposta, normalizarPendente } from '../src/shopee/repasses.js';
import { executarPassoShopee } from '../src/shopee/sync.service.js';
import { ShopeeAutorizacaoError, ShopeeHttpError, ShopeeLimiteError } from '../src/shopee/erros.js';
import {
  CONFIG_TESTE, TRAVA_SHOPEE, PARTNER_KEY, PARTNER_ID, SHOP_ID, criarShopeeSimulada, pedidoApi, escrowApi, type CenarioShopee,
} from './shopee-simulada.js';
import authHandler from '../api/auth/[action].js';
import syncHandler from '../api/admin/orders-sync.js';
import ordersHandler from '../api/orders/[resource].js';
import refreshHandler from '../api/orders/refresh.js';
import itemsHandler from '../api/items/[resource].js';
import mlHandler from '../api/ml/[op].js';

const AGORA = Date.parse('2026-12-10T15:00:00.000Z');
const S = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function mockReq(o: Partial<{ method: string; headers: Record<string, unknown>; query: Record<string, unknown>; body: unknown }> = {}) {
  return { method: 'GET', headers: {}, query: {}, body: undefined, socket: { remoteAddress: '10.0.0.9' }, ...o } as any;
}
function mockRes() {
  const r: any = { statusCode: 0, headers: {} as Record<string, string>, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.setHeader = (k: string, v: string) => { r.headers[k.toLowerCase()] = v; return r; };
  r.send = (b: any) => { r.body = b; return r; };
  r.end = () => r;
  r.json = () => JSON.parse(r.body);
  return r;
}
async function chamar(h: (req: any, res: any) => unknown, o: Parameters<typeof mockReq>[0]) { const r = mockRes(); await h(mockReq(o), r); return r; }

let cache: FakeCache;
let sessao: string;
let conta: Conta;
const fetchOriginal = globalThis.fetch;
const auth = () => ({ authorization: `Bearer ${sessao}` });
const adminShopee = () => ({ ...auth(), 'x-admin-key': CONFIG_TESTE.SHOPEE_ADMIN_KEY, 'content-type': 'application/json' });
const adminSync = () => ({ 'x-admin-key': TEST_ENV.ADMIN_KEY, 'content-type': 'application/json' });
const cc = () => cacheDaConta(cache, contaPorId('alemmar-shopee')!);

function usarShopee(cen: CenarioShopee) {
  const shp = criarShopeeSimulada(cen);
  const ml: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(typeof input === 'string' ? input : input.url ?? input);
    const host = new URL(url).hostname;
    const doDominio = (d: string) => host === d || host.endsWith('.' + d);
    if (doDominio('mercadolibre.com') || doDominio('mercadolivre.com.br') || doDominio('amazon.com') || doDominio('amazonaws.com')) { ml.push(url); throw new Error('ML/Amazon não podem ser chamados'); }
    return shp.fetch(input, init);
  }) as typeof fetch;
  return Object.assign(shp, { ml });
}

const LIGAR = { ...TEST_ENV, ...CONFIG_TESTE, ...TRAVA_SHOPEE, MULTI_CONTA_ENABLED: 'true', CONTAS_ATIVAS: 'alemmar-shopee' };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AGORA);
  cache = new FakeCache();
  setCacheForTests(cache);
  Object.assign(process.env, LIGAR);
  resetEnvForTests();
  conta = contaPorId('alemmar-shopee')!;
  for (const m of ['info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  sessao = (await createSession(cache)).id;
});
afterEach(() => {
  globalThis.fetch = fetchOriginal;
  for (const k of [...Object.keys(CONFIG_TESTE), ...Object.keys(TRAVA_SHOPEE), 'MULTI_CONTA_ENABLED', 'CONTAS_ATIVAS', 'SHOPEE_HOST']) delete process.env[k];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Autoriza a loja pelo fluxo administrativo completo (iniciar → callback → confirmar). */
async function autorizar(shp: ReturnType<typeof usarShopee>) {
  const ini = await chamar(authHandler, { method: 'POST', query: { action: 'shopee-iniciar' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } });
  expect(ini.statusCode, ini.body).toBe(200);
  const url = new URL(ini.json().url);
  const st = new URL(url.searchParams.get('redirect')!).searchParams.get('st')!;
  const cb = await chamar(authHandler, { query: { action: 'shopee-callback', st, code: 'code-valido', shop_id: String(SHOP_ID) } });
  expect(cb.statusCode).toBe(303);
  const status = (await chamar(authHandler, { method: 'POST', query: { action: 'shopee-status' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } })).json();
  expect(status.pendente).toBeTruthy();
  const conf = await chamar(authHandler, { method: 'POST', query: { action: 'shopee-confirmar' }, headers: adminShopee(), body: { conta: 'alemmar-shopee', id: status.pendente.id, shop_id: String(SHOP_ID) } });
  expect(conf.statusCode, conf.body).toBe(200);
  return shp;
}

async function sincronizarAteConcluir() {
  for (let i = 0; i < 10; i++) {
    const r = await chamar(syncHandler, { method: 'POST', headers: adminSync(), body: { conta: 'alemmar-shopee' } });
    expect(r.statusCode, r.body).toBe(200);
    if (r.json().concluido) return r.json();
  }
  throw new Error('sincronização não concluiu');
}

// Cenário: dezembro de 2026, quatro status relevantes e um pedido multi-item.
function cenario(): CenarioShopee {
  return {
    pedidos: [
      pedidoApi('2612A', S('2026-12-02T13:00:00Z'), 'COMPLETED', [{}], { fulfillment_flag: 'fulfilled_by_shopee', total_amount: 109.8 }),
      pedidoApi('2612B', S('2026-12-04T13:00:00Z'), 'SHIPPED', [{}, { item_id: 200, model_quantity_purchased: 2, model_discounted_price: 50, model_original_price: 60, item_sku: '21003' }]),
      pedidoApi('2612C', S('2026-12-05T13:00:00Z'), 'CANCELLED', [{}], { cancel_by: 'buyer', cancel_reason: 'Need to change delivery address' }),
      pedidoApi('2612D', S('2026-12-06T13:00:00Z'), 'UNPAID', [{}]),
      pedidoApi('2612E', S('2026-12-07T13:00:00Z'), 'READY_TO_SHIP', [{}]),
      pedidoApi('2511Z', S('2026-11-15T13:00:00Z'), 'COMPLETED', [{}]),
    ],
    escrow: {
      '2612A': escrowApi({}),
      '2612B': escrowApi({ escrow_amount: 160.5, order_discounted_price: 199.9 }),
      '2511Z': escrowApi({ escrow_amount: 70, total_adjustment_amount: -2 }),
    },
    // Income Details: A e Z liberados (Z com ajuste em linha separada), B pendente, E sem nada.
    liberados: [
      { order_sn: '2612A', released_amount: 78.12, actual_payout_time: S('2026-12-09T12:00:00Z') },
      { order_sn: '2511Z', released_amount: 70, actual_payout_time: S('2026-11-25T12:00:00Z') },
      { order_sn: '2511Z', released_amount: -2, actual_payout_time: S('2026-11-28T12:00:00Z'), description: 'Adjustment' },
    ],
    pendentes: [{ order_sn: '2612B', estimated_escrow_amount: 160.5, estimated_payout_time: S('2026-12-20T12:00:00Z') }],
  };
}

// ── Configuração e travas ──────────────────────────────────────────────────

describe('configuração e travas', () => {
  it('a conta nasce INATIVA: sem a trava, nada é selecionável nem sincroniza', () => {
    delete process.env.SHOPEE_ALEMMAR_ENABLED;
    expect(contaPorId('alemmar-shopee')!.ativo).toBe(false);
    const pub = descreverContas().contas.find(c => c.id === 'alemmar-shopee')!;
    expect(pub.selecionavel).toBe(false);
    expect(() => resolverContaDeAcao('alemmar-shopee', { canais: ['ml', 'amazon', 'shopee'] })).toThrow(ContaInvalidaError);
  });

  it.each(['TRUE', ' true', '1', 'yes', ''])('trava com valor %j não liga', v => {
    process.env.SHOPEE_ALEMMAR_ENABLED = v;
    expect(shopeeHabilitada(contaPorId('alemmar-shopee')!)).toBe(false);
  });

  it('Degustar · Shopee nunca liga (sem bloco no registro), mesmo listada em CONTAS_ATIVAS', () => {
    process.env.CONTAS_ATIVAS = 'alemmar-shopee,degustar-shopee';
    expect(contaPorId('degustar-shopee')!.ativo).toBe(false);
  });

  it('ligada e configurada: selecionável; rotas de ML (proxy) continuam recusando a conta', () => {
    expect(descreverContas().contas.find(c => c.id === 'alemmar-shopee')!.selecionavel).toBe(true);
    expect(() => resolverContaDeAcao('alemmar-shopee')).toThrow(/conta_sem_suporte/);
  });

  it('falta de credencial cita só NOMES', () => {
    delete process.env.SHOPEE_PARTNER_KEY;
    expect(descreverContas().contas.find(c => c.id === 'alemmar-shopee')!.motivoIndisponivel).toBe('conta_sem_credencial');
    expect(() => lerConfigApp()).toThrow(/SHOPEE_PARTNER_KEY/);
    try { lerConfigApp(); } catch (e: any) { expect(e.message).not.toContain(PARTNER_KEY); }
  });

  it('host fora da lista e redirect fora do padrão são recusados', () => {
    process.env.SHOPEE_HOST = 'evil.example.com';
    expect(() => lerConfigApp()).toThrow(/SHOPEE_HOST/);
    process.env.SHOPEE_HOST = 'openplatform.shopee.com.br';
    expect(lerConfigApp().host).toBe('openplatform.shopee.com.br');
    process.env.SHOPEE_REDIRECT_URL = 'http://overwine-assistant.vercel.app/api/auth/shopee-callback';
    expect(() => lerConfigApp()).toThrow(/REDIRECT/);
  });

  it('chave admin: obrigatória, mínimo 32 e diferente da ADMIN_KEY', () => {
    expect(chaveAdminShopee(TEST_ENV.ADMIN_KEY)).toBe(CONFIG_TESTE.SHOPEE_ADMIN_KEY);
    process.env.SHOPEE_ADMIN_KEY = 'curta';
    expect(() => chaveAdminShopee(TEST_ENV.ADMIN_KEY)).toThrow(/mínimo/);
    process.env.SHOPEE_ADMIN_KEY = 'x'.repeat(40);
    expect(() => chaveAdminShopee('x'.repeat(40))).toThrow(/diferente/);
    delete process.env.SHOPEE_ADMIN_KEY;
    expect(() => chaveAdminShopee(TEST_ENV.ADMIN_KEY)).toThrow(/ausente/);
  });
});

// ── Regras de venda ────────────────────────────────────────────────────────

describe('o que conta como venda', () => {
  it('lista de permissão = STATUS_SHOPEE[*].venda; desconhecido fica fora', () => {
    const doContrato = Object.entries(STATUS_SHOPEE).filter(([, v]) => v.venda).map(([k]) => `shopee:${k.toLowerCase()}`).sort();
    expect([...STATUS_VENDA_SHOPEE].sort()).toEqual(doContrato);
    for (const s of ['shopee:unpaid', 'shopee:in_cancel', 'shopee:cancelled', 'shopee:pending', 'shopee:desconhecido', 'shopee:novo_status']) expect(contaComoVenda(s)).toBe(false);
    expect(contaComoVendaShopee('shopee:to_return')).toBe(true);
  });
  it('ML e Amazon não mudam', () => {
    expect(contaComoVenda('paid')).toBe(true);
    expect(contaComoVenda('cancelled')).toBe(false);
    expect(contaComoVenda('amazon:pending')).toBe(true);
    expect(contaComoVenda('shipped')).toBe(false); // status "solto" sem prefixo nunca vira venda Shopee
  });
});

// ── Assinatura, cliente e tokens ───────────────────────────────────────────

describe('assinatura e cliente', () => {
  it('base de assinatura v2: pública e da loja', () => {
    expect(baseAssinatura(1, '/api/v2/x', 100)).toBe('1/api/v2/x100');
    expect(baseAssinatura(1, '/api/v2/x', 100, 'tok', 9)).toBe('1/api/v2/x100tok9');
    expect(assinar('k', 'abc')).toBe(createHmac('sha256', 'k').update('abc').digest('hex'));
  });

  it('classificação de erros da Shopee', () => {
    expect(classificarErro(200, 'invalid_acceess_token')).toBe('auth');
    expect(classificarErro(429, 'error_too_many_request')).toBe('limite');
    expect(classificarErro(200, 'error_permission')).toBe('permissao');
    expect(classificarErro(200, 'error_param')).toBe('parametro');
    expect(classificarErro(503, '')).toBe('indisponivel');
  });

  it('somente leitura: caminho fora da lista é recusado antes da rede', async () => {
    const shp = usarShopee(cenario());
    const cli = criarClienteShopee(cc(), { ...lerConfigApp(), shopId: SHOP_ID });
    await expect(cli.get('/api/v2/product/update_price' as any)).rejects.toBeInstanceOf(ShopeeHttpError);
    expect(shp.chamadas).toHaveLength(0);
  });

  it('access token vencido é renovado; o refresh é TROCADO e a cadeia antiga não volta', async () => {
    const shp = await autorizar(usarShopee(cenario()));
    const antes = parseCadeia(await cc().get(KT.cadeia))!;
    vi.setSystemTime(AGORA + 4 * 3600_000);
    const t = await obterAccessToken(cc(), { ...lerConfigApp(), shopId: SHOP_ID });
    const depois = parseCadeia(await cc().get(KT.cadeia))!;
    expect(t.token).toBe(shp.tokenAtual());
    expect(depois.refresh).not.toBe(antes.refresh);
    expect(depois.loja.shopId).toBe(SHOP_ID);
  });

  it('renovação recusada: marca a cadeia e para de chamar o endpoint de token', async () => {
    const cen = cenario();
    const shp = await autorizar(usarShopee(cen));
    cen.recusarRefresh = true;
    vi.setSystemTime(AGORA + 5 * 3600_000);
    const cfg = { ...lerConfigApp(), shopId: SHOP_ID };
    await expect(obterAccessToken(cc(), cfg)).rejects.toBeInstanceOf(ShopeeAutorizacaoError);
    const n = shp.chamadas.length;
    await expect(obterAccessToken(cc(), cfg)).rejects.toBeInstanceOf(ShopeeAutorizacaoError);
    expect(shp.chamadas.length).toBe(n);
  });

  it('limite da Shopee: pausa gravada e a próxima chamada nem sai', async () => {
    const cen = cenario();
    const shp = await autorizar(usarShopee(cen));
    cen.limite = 1;
    const cli = criarClienteShopee(cc(), { ...lerConfigApp(), shopId: SHOP_ID });
    await expect(cli.get(CAMINHOS.loja)).rejects.toBeInstanceOf(ShopeeLimiteError);
    const n = shp.chamadas.length;
    await expect(cli.get(CAMINHOS.loja)).rejects.toBeInstanceOf(ShopeeLimiteError);
    expect(shp.chamadas.length).toBe(n);
  });
});

// ── Autorização administrativa ─────────────────────────────────────────────

describe('autorização da loja', () => {
  it('sem chave admin, ou com a ADMIN_KEY dos workflows: 403', async () => {
    const sem = await chamar(authHandler, { method: 'POST', query: { action: 'shopee-iniciar' }, headers: { ...auth(), 'content-type': 'application/json' }, body: { conta: 'alemmar-shopee' } });
    expect(sem.statusCode).toBe(403);
    const legada = await chamar(authHandler, { method: 'POST', query: { action: 'shopee-iniciar' }, headers: { ...auth(), 'x-admin-key': TEST_ENV.ADMIN_KEY, 'content-type': 'application/json' }, body: { conta: 'alemmar-shopee' } });
    expect(legada.statusCode).toBe(403);
  });

  it('link: assinado, com redirect para o callback com state; nenhuma chamada à Shopee', async () => {
    const shp = usarShopee(cenario());
    const r = (await chamar(authHandler, { method: 'POST', query: { action: 'shopee-iniciar' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } })).json();
    const u = new URL(r.url);
    expect(u.pathname).toBe('/api/v2/shop/auth_partner');
    const ts = Number(u.searchParams.get('timestamp'));
    expect(u.searchParams.get('sign')).toBe(createHmac('sha256', PARTNER_KEY).update(`${PARTNER_ID}/api/v2/shop/auth_partner${ts}`).digest('hex'));
    expect(u.searchParams.get('redirect')).toMatch(/^https:\/\/overwine-assistant\.vercel\.app\/api\/auth\/shopee-callback\?st=[a-f0-9]{48}$/);
    expect(r.url).not.toContain(PARTNER_KEY);
    expect(shp.chamadas).toHaveLength(0);
  });

  it('loja diferente da esperada é recusada ANTES de trocar o code; nada é gravado', async () => {
    const shp = usarShopee(cenario());
    const r = (await chamar(authHandler, { method: 'POST', query: { action: 'shopee-iniciar' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } })).json();
    const st = new URL(new URL(r.url).searchParams.get('redirect')!).searchParams.get('st')!;
    const cb = await chamar(authHandler, { query: { action: 'shopee-callback', st, code: 'code-valido', shop_id: '111' } });
    expect(cb.statusCode).toBe(303);
    const pag = await chamar(authHandler, { query: { action: 'shopee-callback', r: cb.headers.location.split('r=')[1] } });
    expect(pag.statusCode).toBe(403);
    expect(pag.body).not.toContain('code-valido');
    expect(shp.chamadas).toHaveLength(0);
    expect(await cc().get('shp:autorizacao_pendente')).toBeNull();
  });

  it('state usado duas vezes é inválido; confirmação exige mesma sessão e shop_id', async () => {
    usarShopee(cenario());
    const r = (await chamar(authHandler, { method: 'POST', query: { action: 'shopee-iniciar' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } })).json();
    const st = new URL(new URL(r.url).searchParams.get('redirect')!).searchParams.get('st')!;
    await chamar(authHandler, { query: { action: 'shopee-callback', st, code: 'code-valido', shop_id: String(SHOP_ID) } });
    const de_novo = await chamar(authHandler, { query: { action: 'shopee-callback', st, code: 'code-valido', shop_id: String(SHOP_ID) } });
    const pag = await chamar(authHandler, { query: { action: 'shopee-callback', r: de_novo.headers.location.split('r=')[1] } });
    expect(pag.statusCode).toBe(400);
    const pend = (await chamar(authHandler, { method: 'POST', query: { action: 'shopee-status' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } })).json().pendente;
    expect(pend.loja).toMatchObject({ shopId: SHOP_ID, regiao: 'BR' });
    const outraSessao = (await createSession(cache)).id;
    const c1 = await chamar(authHandler, { method: 'POST', query: { action: 'shopee-confirmar' }, headers: { ...adminShopee(), authorization: `Bearer ${outraSessao}` }, body: { conta: 'alemmar-shopee', id: pend.id, shop_id: String(SHOP_ID) } });
    expect(c1.statusCode).toBe(403);
    const c2 = await chamar(authHandler, { method: 'POST', query: { action: 'shopee-confirmar' }, headers: adminShopee(), body: { conta: 'alemmar-shopee', id: pend.id, shop_id: '1' } });
    expect(c2.statusCode).toBe(409);
    expect(await cc().get(KT.cadeia)).toBeNull();
  });

  it('nenhuma resposta administrativa expõe token', async () => {
    const shp = await autorizar(usarShopee(cenario()));
    const st = await chamar(authHandler, { method: 'POST', query: { action: 'shopee-status' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } });
    expect(st.body).not.toContain(shp.tokenAtual());
    expect(st.body).not.toContain(shp.refreshAtual());
    expect(st.json().ativa.loja.shopId).toBe(SHOP_ID);
  });
});

// ── Sincronização, leitura e financeiro ────────────────────────────────────

describe('sincronização', () => {
  it('janelas de até 15 dias, nenhum dado pessoal gravado, nenhum pedido duplicado', async () => {
    const shp = await autorizar(usarShopee(cenario()));
    await sincronizarAteConcluir();
    const pedidos = await lerColecao<any>(cc(), 'pedidos');
    expect(pedidos.map(p => p.orderSn).sort()).toEqual(['2511Z', '2612A', '2612B', '2612C', '2612D', '2612E']);
    const bruto = JSON.stringify([...cache.store.entries()]);
    expect(bruto).not.toContain('comprador_ficticio');
    expect(bruto).not.toContain('Rua Ficticia');
    for (const c of shp.chamadas.filter(c => c.caminho === CAMINHOS.listaPedidos)) {
      expect(Number(c.params.time_to) - Number(c.params.time_from)).toBeLessThanOrEqual(15 * 86400);
    }
    // Segunda rodada: lê de novo o que mudou e substitui, não duplica.
    vi.setSystemTime(AGORA + 3600_000);
    await sincronizarAteConcluir();
    expect((await lerColecao<any>(cc(), 'pedidos')).length).toBe(6);
    expect(shp.ml).toEqual([]);
  });

  it('escrow: só status elegíveis; final em COMPLETED; sem escrow não repete a cada passo', () => {
    const p = (sn: string, status: string) => normalizarPedido(pedidoApi(sn, S('2026-12-01T00:00:00Z'), status, [{}]) as any, 'alemmar-shopee');
    const ped = [p('A', 'COMPLETED'), p('B', 'UNPAID'), p('C', 'READY_TO_SHIP'), p('D', 'SHIPPED')];
    expect(fila(ped, new Map(), AGORA).map(x => x.orderSn).sort()).toEqual(['A', 'D']);
    const eA = normalizarEscrow('A', escrowApi({}), 'COMPLETED', new Date(AGORA));
    expect(eA.final).toBe(true);
    const eD = { ...normalizarEscrow('D', {}, 'SHIPPED', new Date(AGORA)), final: false };
    expect(fila(ped, new Map([['A', eA], ['D', eD]]), AGORA + 3600_000).map(x => x.orderSn)).toEqual([]);
    expect(fila(ped, new Map([['A', eA], ['D', eD]]), AGORA + 13 * 3600_000).map(x => x.orderSn)).toEqual(['D']);
  });
});

describe('repasses e histórico', () => {
  it('lê a renda no formato real do sandbox (list + next_page) e no documentado', () => {
    // Formato capturado no sandbox v2 em 16/12/2026 (valores trocados).
    const real = { list: [{ currency: 'BRL', estimated_escrow_amount: 300, estimated_payout_time: 0, order_sn: 'SN1', payment_method: 'Pix', status: 'Aguardando o pedido ser concluído' }], next_page: { cursor: 'c2', page_size: 1 } };
    expect(itensDaResposta(real)).toEqual({ itens: real.list, cursor: 'c2' });
    expect(itensDaResposta({ list: real.list }).cursor).toBe('');
    expect(itensDaResposta({}).itens).toEqual([]);
    expect(itensDaResposta({ income_detail_list: real.list }).itens).toHaveLength(1);
    const p = normalizarPendente(real.list[0], new Date('2026-12-16T00:00:00Z'));
    expect(p).toMatchObject({ orderSn: 'SN1', estimado: 300, previstoPara: null, moeda: 'BRL' });
  });

  it('liberados em janelas de até 14 dias, sem duplicar ao reler; pendentes trocados por inteiro', async () => {
    const cen = cenario();
    const shp = await autorizar(usarShopee(cen));
    await sincronizarAteConcluir();
    const chamadasRenda = shp.chamadas.filter(c => c.caminho === CAMINHOS.renda);
    expect(chamadasRenda.length).toBeGreaterThan(0);
    for (const c of chamadasRenda.filter(c => c.params.income_status === '1')) {
      expect((Date.parse(c.params.date_to) - Date.parse(c.params.date_from)) / 86400000).toBeLessThanOrEqual(14);
    }
    expect((await lerColecao<any>(cc(), 'repasses-liberados')).length).toBe(3);
    expect((await lerColecao<any>(cc(), 'repasses-pendentes')).map((x: any) => x.orderSn)).toEqual(['2612B']);
    // B é liberado depois: sai dos pendentes, entra nos liberados; nada duplica.
    cen.pendentes = [];
    cen.liberados!.push({ order_sn: '2612B', released_amount: 160.5, actual_payout_time: S('2026-12-10T14:00:00Z') });
    vi.setSystemTime(AGORA + 3600_000);
    await sincronizarAteConcluir();
    expect((await lerColecao<any>(cc(), 'repasses-liberados')).length).toBe(4);
    expect(await lerColecao<any>(cc(), 'repasses-pendentes')).toEqual([]);
  });

  it('janela antiga recusada pela API é pulada e registrada; a carga não trava', async () => {
    const cen = cenario();
    const shp = await autorizar(usarShopee(cen));
    const real = globalThis.fetch;
    const corte = S('2026-06-01T00:00:00Z');
    globalThis.fetch = (async (input: any, init?: any) => {
      const u = new URL(String(typeof input === 'string' ? input : input.url));
      if (u.pathname === CAMINHOS.listaPedidos && Number(u.searchParams.get('time_to')) < corte) {
        return new Response(JSON.stringify({ request_id: 'r', error: 'error_param', message: 'time range too old' }), { status: 200 });
      }
      return real(input, init);
    }) as typeof fetch;
    const r = await sincronizarAteConcluir();
    expect(r.concluido).toBe(true);
    const est = (await chamar(syncHandler, { method: 'POST', headers: adminSync(), body: { conta: 'alemmar-shopee', acao: 'estado' } })).json();
    expect(est.historico.janelasRecusadas).toBeGreaterThan(0);
    expect(est.historico.primeiraJanelaAceita).toBeTruthy();
    expect((await lerColecao<any>(cc(), 'pedidos')).length).toBe(6);
    void shp;
  });

  it('link de autorização declara 5 minutos de validade', async () => {
    usarShopee(cenario());
    const r = (await chamar(authHandler, { method: 'POST', query: { action: 'shopee-iniciar' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } })).json();
    expect(r.expira_em_s).toBe(300);
  });
});

describe('leitura e indicadores', () => {
  it('projeção: status prefixado, bruto = preço com desconto × quantidade, Full preservado', () => {
    const o = projetarPedido(normalizarPedido(cenario().pedidos[1] as any, 'alemmar-shopee'));
    expect(o.status).toBe('shopee:shipped');
    expect(o.paid_amount).toBeCloseTo(99.9 + 2 * 50, 2);
    const full = projetarPedido(normalizarPedido(cenario().pedidos[0] as any, 'alemmar-shopee'));
    expect(full.shipping!.logistic_type).toBe('shopee_full');
    expect(valorDosProdutos(normalizarPedido({ ...cenario().pedidos[0], item_list: [{ item_id: 1, item_name: 'x', model_quantity_purchased: 1 } as any] } as any, 'c'))).toBeNull();
  });

  it('financeiro do período: líquido só com todo escrow final; composição de taxas', () => {
    const vendas = [{ id: 'A', paid_amount: 99.9 }, { id: 'B', paid_amount: 199.9 }];
    const eA = normalizarEscrow('A', escrowApi({}), 'COMPLETED', new Date(AGORA));
    const eB = normalizarEscrow('B', escrowApi({ escrow_amount: 160.5 }), 'SHIPPED', new Date(AGORA));
    const f = financeiroShopeeDoPeriodo(vendas, [eA, eB]);
    expect(f.pedidos).toEqual({ vendas: 2, escrowFinal: 1, escrowProvisorio: 1, semEscrow: 0 });
    expect(f.liquidoFinal).toBeCloseTo(78.12, 2);
    expect(f.liquidoProvisorio).toBeCloseTo(160.5, 2);
    expect(f.liquidoCompleto).toBeNull();
    expect(f.repasses).toMatchObject({ lido: false, liquidoConfirmado: null, liquidoAReceber: null });
    expect(f.custos.comissao).toBeCloseTo(27.98, 2);
    expect(f.custos.freteVendedor).toBeCloseTo(0, 2); // 15 − 9,90 − 5,10
    expect(f.bancadoPelaShopee.cupomShopee).toBeCloseTo(10, 2);
    // Escrow final SEM repasse liberado não fecha o líquido: só a Shopee dizendo que liberou.
    expect(financeiroShopeeDoPeriodo([vendas[0]], [eA]).liquidoCompleto).toBeNull();
  });

  it('repasses: confirmado, a receber e sem informação nunca se misturam', () => {
    const vendas = [{ id: 'A', paid_amount: 99.9 }, { id: 'B', paid_amount: 199.9 }, { id: 'C', paid_amount: 50 }, { id: 'D', paid_amount: 10 }];
    const rep = {
      lidos: true,
      liberados: [
        { chave: 'a1', orderSn: 'A', descricao: null, valor: 80, pagoEm: null, moeda: null },
        { chave: 'a2', orderSn: 'A', descricao: 'Adjustment', valor: -1.88, pagoEm: null, moeda: null },
        { chave: 'd1', orderSn: 'D', descricao: null, valor: 3, pagoEm: null, moeda: null },
      ],
      pendentes: [
        { orderSn: 'B', descricao: null, estimado: 160.5, previstoPara: null, moeda: null, lidoEm: '' },
        { orderSn: 'D', descricao: 'Adjustment', estimado: null, previstoPara: null, moeda: null, lidoEm: '' },
      ],
    };
    const f = financeiroShopeeDoPeriodo(vendas, [], rep);
    // D: parte liberada e parte pendente → conta como PENDENTE (não quitado), sem valor estimado.
    expect(f.repasses).toEqual({ lido: true, vendasLiberadas: 1, vendasPendentes: 2, vendasSemInformacao: 1, liquidoConfirmado: 81.12, brutoConfirmado: 99.9, liquidoAReceber: 160.5, pendentesSemValor: 1 });
    expect(f.liquidoCompleto).toBeNull();
    const tudo = financeiroShopeeDoPeriodo([vendas[0]], [], rep);
    expect(tudo.liquidoCompleto).toBeCloseTo(78.12, 2);
    expect(financeiroShopeeDoPeriodo([], [], rep).liquidoCompleto).toBe(0);
  });

  it('produção controlada: trava ligada e conta FORA de CONTAS_ATIVAS — admin autoriza e sincroniza com preparação; o dashboard não vê a Shopee', async () => {
    process.env.CONTAS_ATIVAS = 'overwine-ml';
    resetEnvForTests();
    const shp = await autorizar(usarShopee(cenario()));
    // Sincronização sem preparação: recusada (conta inativa).
    const sem = await chamar(syncHandler, { method: 'POST', headers: adminSync(), body: { conta: 'alemmar-shopee' } });
    expect(sem.statusCode).not.toBe(200);
    // Com preparação (carga inicial controlada): roda até o fim.
    let fim: any = null;
    for (let i = 0; i < 10 && !fim; i++) {
      const r = await chamar(syncHandler, { method: 'POST', headers: adminSync(), body: { conta: 'alemmar-shopee', preparacao: true } });
      expect(r.statusCode, r.body).toBe(200);
      if (r.json().concluido) fim = r.json();
    }
    expect(fim).toBeTruthy();
    expect((await lerColecao<any>(cc(), 'pedidos')).length).toBe(6);
    // Leitura do dashboard (sessão comum): a conta inativa não é servida.
    const st = await chamar(ordersHandler, { query: { resource: 'status', alvo: 'ativos', contas: 'alemmar-shopee' }, headers: auth() });
    expect(st.statusCode).not.toBe(200);
    const m = await chamar(ordersHandler, { query: { resource: 'metrics', contas: 'alemmar-shopee', from: '2026-12-01', to: '2026-12-31' }, headers: auth() });
    expect(m.statusCode).not.toBe(200);
    // Estado administrativo continua acessível, sem token.
    const adm = await chamar(authHandler, { method: 'POST', query: { action: 'shopee-status' }, headers: adminShopee(), body: { conta: 'alemmar-shopee' } });
    expect(adm.statusCode).toBe(200);
    const cadeia = JSON.parse((await cc().get('shp:tokens'))!);
    expect(adm.body).not.toContain(cadeia.access);
    expect(adm.body).not.toContain(cadeia.refresh);
    expect(adm.json().saude).toMatchObject({ ativa: false, habilitada: true });
    expect(shp.ml).toEqual([]);
  });

  it('shopee-sincronizar: carga controlada com sessão + SHOPEE_ADMIN_KEY, sem a ADMIN_KEY geral; só a Shopee', async () => {
    process.env.CONTAS_ATIVAS = 'overwine-ml';
    resetEnvForTests();
    const shp = await autorizar(usarShopee(cenario()));
    const sinc = (headers: Record<string, string>, body: unknown = { conta: 'alemmar-shopee' }) =>
      chamar(authHandler, { method: 'POST', query: { action: 'shopee-sincronizar' }, headers, body });
    // Sem sessão: 401. Com a ADMIN_KEY geral no lugar da Shopee: 403.
    expect((await sinc({ 'x-admin-key': CONFIG_TESTE.SHOPEE_ADMIN_KEY, 'content-type': 'application/json' })).statusCode).toBe(401);
    expect((await sinc({ ...auth(), 'x-admin-key': TEST_ENV.ADMIN_KEY, 'content-type': 'application/json' })).statusCode).toBe(403);
    // Conta de outro canal: recusada.
    expect((await sinc(adminShopee(), { conta: 'overwine-ml' })).statusCode).toBe(400);
    expect((await sinc(adminShopee(), { conta: 'alemmar-shopee', etapas: ['estoque'] })).statusCode).toBe(400);
    let fim: any = null;
    for (let i = 0; i < 10 && !fim; i++) {
      const r = await sinc(adminShopee());
      expect(r.statusCode, r.body).toBe(200);
      if (r.json().concluido) fim = r.json();
    }
    expect(fim).toMatchObject({ ok: true, concluido: true, retomavel: false });
    expect((await lerColecao<any>(cc(), 'pedidos')).length).toBe(6);
    // Trava desligada: 503, nada roda.
    delete process.env.SHOPEE_ALEMMAR_ENABLED;
    resetEnvForTests();
    expect((await sinc(adminShopee())).statusCode).toBe(503);
    expect(shp.ml).toEqual([]);
  });

  it('shopee-renovar: renovação antecipada pelo caminho normal, rotação do refresh, consulta real e nenhum token na resposta', async () => {
    const shp = await autorizar(usarShopee(cenario()));
    const antes = parseCadeia(await cc().get(KT.cadeia))!;
    vi.setSystemTime(AGORA + 3600_000);   // 1 h depois: access ainda válido, renovação antecipada
    const ren = (h: Record<string, string>) => chamar(authHandler, { method: 'POST', query: { action: 'shopee-renovar' }, headers: h, body: { conta: 'alemmar-shopee' } });
    expect((await ren({ ...auth(), 'x-admin-key': TEST_ENV.ADMIN_KEY, 'content-type': 'application/json' })).statusCode).toBe(403);
    const r = await ren(adminShopee());
    expect(r.statusCode, r.body).toBe(200);
    const j = r.json();
    const depois = parseCadeia(await cc().get(KT.cadeia))!;
    expect(depois.access).not.toBe(antes.access);
    expect(depois.refresh).not.toBe(antes.refresh);
    expect(depois.expiresAt).toBeGreaterThan(antes.expiresAt);
    expect(j).toMatchObject({ ok: true, accessNovo: true, refreshRotacionado: true, consulta: { ok: true, caminho: CAMINHOS.listaPedidos } });
    expect(typeof j.consulta.pedidosAtualizados24h).toBe('number');
    expect(Date.parse(j.depois.accessValidoAte)).toBeGreaterThan(Date.parse(j.antes.accessValidoAte));
    expect(shp.chamadas.filter(c => c.caminho === '/api/v2/auth/access_token/get')).toHaveLength(1);
    expect(shp.chamadas.at(-1)!.caminho).toBe(CAMINHOS.listaPedidos);
    for (const t of [antes.access, antes.refresh, depois.access, depois.refresh]) expect(r.body).not.toContain(t);
    // O refresh antigo não serve mais (rotação real), e o novo segue funcionando.
    const r2 = await ren(adminShopee());
    expect(r2.statusCode, r2.body).toBe(200);
    // Trava desligada: 503, nada é chamado.
    delete process.env.SHOPEE_ALEMMAR_ENABLED; resetEnvForTests();
    const n = shp.chamadas.length;
    expect((await ren(adminShopee())).statusCode).toBe(503);
    expect(shp.chamadas.length).toBe(n);
  });

  it('shopee-relatorio: leitura administrativa do período com a conta fora do dashboard, mesmos números das métricas', async () => {
    const shp = await autorizar(usarShopee(cenario()));
    await sincronizarAteConcluir();
    const m = (await chamar(ordersHandler, { query: { resource: 'metrics', contas: 'alemmar-shopee', from: '2026-12-01', to: '2026-12-31' }, headers: auth() })).json();
    process.env.CONTAS_ATIVAS = 'overwine-ml';
    resetEnvForTests();
    const rel = (h: Record<string, string>, body: unknown) => chamar(authHandler, { method: 'POST', query: { action: 'shopee-relatorio' }, headers: h, body });
    expect((await rel({ ...auth(), 'x-admin-key': TEST_ENV.ADMIN_KEY, 'content-type': 'application/json' }, { conta: 'alemmar-shopee', de: '2026-12-01', ate: '2026-12-31' })).statusCode).toBe(403);
    expect((await rel(adminShopee(), { conta: 'alemmar-shopee', de: '2026-12-31', ate: '2026-12-01' })).statusCode).toBe(400);
    const r = await rel(adminShopee(), { conta: 'alemmar-shopee', de: '2026-12-01', ate: '2026-12-31', dados: true });
    expect(r.statusCode, r.body).toBe(200);
    const j = r.json();
    expect(j.vendas.bruto).toBeCloseTo(m.periodo.faturamento.bruto, 2);
    expect(j.vendas.pedidos).toBe(m.periodo.pedidos);
    expect(j.vendas.unidades).toBe(m.periodo.unidades);
    expect(j.financeiro.repasses).toEqual(m.financeiro.porConta['alemmar-shopee'].shopee.repasses);
    expect(j.ranking.reduce((s: number, x: any) => s + x.unidades, 0)).toBe(j.vendas.unidades);
    // Campos pessoais da Shopee nunca aparecem (motivo de cancelamento é categoria, não dado pessoal).
    expect(r.body).not.toMatch(/"(buyer_username|buyer_user_id|buyer_user_name|recipient_address|buyer_cpf_id|phone|access_token|refresh_token)"/);
    // Trava desligada: 503, nada é lido.
    delete process.env.SHOPEE_ALEMMAR_ENABLED;
    resetEnvForTests();
    expect((await rel(adminShopee(), { conta: 'alemmar-shopee', de: '2026-12-01', ate: '2026-12-31' })).statusCode).toBe(503);
    // Conta de outro canal é recusada: a ação só lê o namespace da conta Shopee.
    expect((await rel(adminShopee(), { conta: 'overwine-ml', de: '2026-12-01', ate: '2026-12-31' })).statusCode).toBe(400);
    expect(shp.ml).toEqual([]);
  });

  it('rotas existentes servem a Shopee: status, lista, métricas e catálogo declarado; ML nunca chamado', async () => {
    const shp = await autorizar(usarShopee(cenario()));
    await sincronizarAteConcluir();
    const st = (await chamar(ordersHandler, { query: { resource: 'status', alvo: 'ativos', contas: 'alemmar-shopee' }, headers: auth() })).json();
    expect(st).toMatchObject({ conta: 'alemmar-shopee', canal: 'shopee', totalRegistros: 6 });
    expect(st.shopee).toMatchObject({ autorizada: true, reautorizacaoNecessaria: false });
    const m = (await chamar(ordersHandler, { query: { resource: 'metrics', contas: 'alemmar-shopee', from: '2026-12-01', to: '2026-12-31' }, headers: auth() })).json();
    // Dez: A (99,90, COMPLETED) + B (199,90, SHIPPED) + E (99,90, READY_TO_SHIP). C cancelado e D não pago ficam fora.
    expect(m.periodo.faturamento.bruto).toBeCloseTo(399.7, 2);
    expect(m.periodo.faturamento).toMatchObject({ tarifaML: null, tarifaEnv: null, liquido: null, fonte: 'escrow_shopee' });
    const f = m.financeiro.porConta['alemmar-shopee'];
    expect(f.shopee.pedidos).toEqual({ vendas: 3, escrowFinal: 1, escrowProvisorio: 1, semEscrow: 1 });
    expect(f.shopee.liquidoFinal).toBeCloseTo(78.12, 2);
    expect(f.shopee.repasses).toMatchObject({ lido: true, vendasLiberadas: 1, vendasPendentes: 1, vendasSemInformacao: 1, liquidoConfirmado: 78.12, liquidoAReceber: 160.5 });
    // O conhecido da seleção recebe só o confirmado, nunca o a receber.
    expect(m.financeiro.conhecido.liquido.valor).toBeCloseTo(78.12, 2);
    const nov = (await chamar(ordersHandler, { query: { resource: 'metrics', contas: 'alemmar-shopee', from: '2026-11-01', to: '2026-11-30' }, headers: auth() })).json();
    // Novembro: a única venda (Z) foi liberada em duas linhas (70 − 2) → líquido fechado.
    expect(nov.periodo.faturamento.liquido).toBeCloseTo(68, 2);
    const cat = (await chamar(itemsHandler, { query: { resource: 'catalog', contas: 'alemmar-shopee' }, headers: auth() })).json();
    expect(cat.items).toEqual([]);
    expect(JSON.stringify(cat)).toContain('shopee_catalogo_nao_integrado');
    const inv = await chamar(itemsHandler, { query: { resource: 'inventory', contas: 'alemmar-shopee' }, headers: auth() });
    expect(inv.statusCode).toBe(400);
    const proxy = await chamar(mlHandler, { query: { op: 'reputation', conta: 'alemmar-shopee' }, headers: auth() });
    expect(proxy.statusCode).toBe(400);
    expect(shp.ml).toEqual([]);
  });

  it('consolidado Overwine (ML) + Shopee: bruto é a soma; ML sozinho não muda', async () => {
    const pedidosML: OrderSlim[] = [
      { id: 1, status: 'paid', date_created: '2026-12-03T10:00:00.000-03:00', paid_amount: 100, total_amount: 100, order_items: [{ quantity: 1, unit_price: 100, item: { id: 'MLB1', title: 'Vinho ML', seller_sku: '21004', variation_id: null } }] },
    ];
    const k = await writeChunk(cache, 'ativos', 1, 0, pedidosML);
    const man: OrdersManifest = { versao: 1, chunks: [k], totalRegistros: 1, newestDate: pedidosML[0].date_created, oldestDate: pedidosML[0].date_created, chunkSize: 500, updatedAt: new Date(AGORA).toISOString(), origem: 'full', chunkCounts: [1] };
    await publishManifest(cache, 'ativos', man);
    await cache.set('orders:sync:status:ativos', JSON.stringify({ ultimaVersao: 1, totalRegistros: 1, newestDate: man.newestDate, lastSyncAt: new Date(AGORA).toISOString(), lastResult: 'ok', emAndamento: false }));
    const antes = (await chamar(ordersHandler, { query: { resource: 'metrics', from: '2026-12-01', to: '2026-12-31' }, headers: auth() })).json();
    await autorizar(usarShopee(cenario()));
    await sincronizarAteConcluir();
    const depois = (await chamar(ordersHandler, { query: { resource: 'metrics', from: '2026-12-01', to: '2026-12-31' }, headers: auth() })).json();
    expect(depois).toEqual(antes);
    const cons = (await chamar(ordersHandler, { query: { resource: 'metrics', contas: 'overwine-ml,alemmar-shopee', from: '2026-12-01', to: '2026-12-31' }, headers: auth() })).json();
    expect(cons.periodo.faturamento.bruto).toBeCloseTo(antes.periodo.faturamento.bruto + 399.7, 2);
    expect(cons.financeiro.porConta['alemmar-shopee'].metodo).toBe('escrow_shopee');
    const stc = (await chamar(ordersHandler, { query: { resource: 'status', alvo: 'ativos', contas: 'overwine-ml,alemmar-shopee' }, headers: auth() })).json();
    expect(Object.keys(stc.shopee)).toEqual(['alemmar-shopee']);
    expect(stc).not.toHaveProperty('amazon');
  });

  it('refresh da aba: passo curto; segundo pedido em menos de 2 min respeita o intervalo', async () => {
    await autorizar(usarShopee(cenario()));
    const r1 = (await chamar(refreshHandler, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: { conta: 'alemmar-shopee' } })).json();
    expect(r1).toMatchObject({ canal: 'shopee', conta: 'alemmar-shopee' });
    expect(['sincronizado', 'erro']).toContain(r1.acao);
    const r2 = (await chamar(refreshHandler, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: { conta: 'alemmar-shopee' } })).json();
    expect(r2.acao).toBe('intervalo_minimo');
  });

  it('autorização perdida: o passo para com motivo, e a leitura anterior continua servida', async () => {
    const cen = cenario();
    await autorizar(usarShopee(cen));
    await sincronizarAteConcluir();
    await cc().del(KT.cadeia);
    vi.setSystemTime(AGORA + 3600_000); // há janela nova a ler: o passo precisa da Shopee
    const r = await executarPassoShopee(cc(), conta);
    expect(r).toMatchObject({ ok: false, motivo: 'autorizacao_invalida' });
    const st = (await chamar(ordersHandler, { query: { resource: 'status', alvo: 'ativos', contas: 'alemmar-shopee' }, headers: auth() })).json();
    expect(st.totalRegistros).toBe(6);
    expect(st.shopee.reautorizacaoNecessaria).toBe(true);
  });
});
