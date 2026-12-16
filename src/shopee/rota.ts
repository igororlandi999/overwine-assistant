/**
 * Ações HTTP da Shopee, servidas pela rota existente api/auth/[action].ts
 * (nenhuma função serverless nova — limite do plano da Vercel):
 *
 *   POST /api/auth/shopee-iniciar    admin { conta } → { url, expira_em_s }
 *   GET  /api/auth/shopee-callback   público (retorno da Shopee) → 303 para ?r=<recibo>
 *   GET  /api/auth/shopee-callback?r= público → página curta com o desfecho
 *   POST /api/auth/shopee-status     admin { conta } → conexão ativa/pendente + saúde, sem tokens
 *   POST /api/auth/shopee-confirmar  admin { conta, id, shop_id, substituir? } → ativa a pendente
 *
 * "admin" = sessão válida do dashboard (Bearer sess_...) E cabeçalho
 * X-Admin-Key igual à SHOPEE_ADMIN_KEY, comparado em tempo constante. A chave
 * nunca é aceita na URL. Mesmas proteções de CSRF, recibo e Referrer-Policy
 * das ações bling-* (ver src/bling/rota.ts).
 *
 * Com a trava da conta desligada, iniciar/confirmar respondem 503 sem chamar
 * a Shopee. Nenhuma ação aqui escreve na Shopee.
 */
import { randomBytes } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { Cache } from '../lib/cache/cache.js';
import { getEnv } from '../config/env.js';
import { validateSession } from '../lib/session.js';
import { safeEquals, rateLimitOk, readBearer, clientIp, maskIp, json } from '../lib/http.js';
import { cacheDaConta } from '../lib/cache/conta-cache.js';
import { contaPorId } from '../config/contas.js';
import { chaveAdminShopee, lerConfigConta } from './config.js';
import { iniciarAutorizacao, concluirAutorizacao, confirmarPendente, estadoAdministrativo, ConfirmacaoError, type ResultadoCallback } from './autorizacao.js';
import { estadoShopee, executarPassoShopee, ETAPAS_SHOPEE, type EtapaShopee } from './sync.service.js';
import { K as KAuth, estadoAutorizacao, impressao, obterAccessToken, parseCadeia, type DepsShopee } from './auth.js';
import { criarClienteShopee } from './cliente.js';
import { CAMINHOS } from './contrato.js';
import { montarRelatorioShopee, RelatorioInvalidoError } from './relatorio.js';
import { ShopeeErro, ShopeeDesativadaError, ShopeeConfiguracaoError } from './erros.js';

export const ACOES_SHOPEE = ['shopee-iniciar', 'shopee-callback', 'shopee-status', 'shopee-confirmar', 'shopee-sincronizar', 'shopee-relatorio', 'shopee-renovar'] as const;
type AcaoShopee = typeof ACOES_SHOPEE[number];
const METODO: Record<AcaoShopee, 'GET' | 'POST'> = {
  'shopee-iniciar': 'POST', 'shopee-callback': 'GET', 'shopee-status': 'POST', 'shopee-confirmar': 'POST', 'shopee-sincronizar': 'POST', 'shopee-relatorio': 'POST', 'shopee-renovar': 'POST',
};

export function ehAcaoShopee(a: string): a is AcaoShopee {
  return (ACOES_SHOPEE as readonly string[]).includes(a);
}

function seguros(res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

async function exigirAdmin(req: VercelRequest, res: VercelResponse, cache: Cache, acao: string): Promise<string | null> {
  const ip = clientIp(req);
  if (Object.keys(req.query || {}).some(k => k !== 'action')) {
    json(res, 400, { error: 'Parâmetros na URL não são aceitos nesta ação.' });
    return null;
  }
  if (!String(req.headers['content-type'] || '').includes('application/json')) {
    json(res, 415, { error: 'Content-Type deve ser application/json.' });
    return null;
  }
  if (!(await rateLimitOk(cache, `shopee-admin:${ip}`, 20, 600))) { json(res, 429, { error: 'Muitas tentativas. Aguarde.' }); return null; }
  const sess = await validateSession(cache, readBearer(req));
  if (!sess) { json(res, 401, { error: 'Sessão inválida ou expirada. Faça login.' }); return null; }
  let esperada: string;
  try { esperada = chaveAdminShopee(getEnv().ADMIN_KEY); } catch (e) {
    console.error(`[shopee:${acao}] ${e instanceof Error ? e.message : 'config'}`);
    json(res, 500, { error: 'Configuração administrativa da Shopee inválida.', codigo: 'shopee_configuracao' });
    return null;
  }
  const chave = req.headers['x-admin-key'];
  if (typeof chave !== 'string' || !chave || !safeEquals(chave, esperada)) {
    console.warn(`[shopee:${acao}] chave administrativa inválida ip=${maskIp(ip)}`);
    json(res, 403, { error: 'Acesso restrito a administradores.' });
    return null;
  }
  return sess.id;
}

const escapar = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

type ResultadoPagina = ResultadoCallback | { resultado: 'recibo_desconhecido' };
export function mensagemCallback(r: ResultadoPagina): { status: number; titulo: string; texto: string } {
  switch (r.resultado) {
    case 'pendente':
      return { status: 200, titulo: 'Autorização recebida', texto: `Loja ${r.loja.nome || r.loja.shopId} (shop_id ${r.loja.shopId}) autorizada para ${r.conta}. Ela só será usada depois da confirmação de um administrador.` };
    case 'recusada_loja':
      return { status: 403, titulo: 'Loja não permitida', texto: `A loja autorizada${r.shopId ? ` (shop_id ${r.shopId})` : ''} não é a esperada para ${r.conta}. Nada foi gravado.` };
    case 'state_invalido':
      return { status: 400, titulo: 'Link inválido', texto: 'Link de autorização inválido, expirado ou já utilizado. Gere um novo.' };
    case 'recibo_desconhecido':
      return { status: 404, titulo: 'Resultado indisponível', texto: 'Este resultado expirou. Consulte o estado pela ação shopee-status.' };
    case 'falha':
      return { status: 502, titulo: 'Autorização não concluída', texto: `Não foi possível concluir a autorização (${r.codigo}). A conexão anterior, se houver, foi preservada.` };
  }
}

const RECIBO_TTL_S = 300;
const FORMATO_RECIBO = /^[a-f0-9]{32}$/;
const chaveRecibo = (id: string) => `shopee:callback_resultado:${id}`;

function pagina(res: VercelResponse, r: ResultadoPagina) {
  const m = mensagemCallback(r);
  res.status(m.status);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  seguros(res);
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  res.send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapar(m.titulo)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#222}</style></head><body><h1>${escapar(m.titulo)}</h1><p>${escapar(m.texto)}</p></body></html>`);
}

function contaDoCorpo(req: VercelRequest): string {
  const c = (req.body ?? {}) as { conta?: unknown };
  return typeof c.conta === 'string' ? c.conta.slice(0, 40) : '';
}

export async function tratarAcaoShopee(req: VercelRequest, res: VercelResponse, acao: AcaoShopee, cache: Cache, deps: DepsShopee = {}): Promise<void> {
  if (req.method !== METODO[acao]) return json(res, 405, { error: `Use ${METODO[acao]}` });
  seguros(res);
  try {
    if (acao === 'shopee-callback') {
      if (!(await rateLimitOk(cache, `shopee-callback:${clientIp(req)}`, 30, 600))) return json(res, 429, { error: 'Muitas tentativas. Aguarde.' });
      const q = req.query || {};
      const um = (v: unknown) => (Array.isArray(v) ? undefined : v);
      if (q.r !== undefined && q.code === undefined && q.st === undefined) {
        const id = um(q.r);
        const raw = typeof id === 'string' && FORMATO_RECIBO.test(id) ? await cache.get(chaveRecibo(id)) : null;
        let r: ResultadoPagina = { resultado: 'recibo_desconhecido' };
        try { if (raw) r = JSON.parse(raw) as ResultadoCallback; } catch { /* corrompido */ }
        return pagina(res, r);
      }
      const r = await concluirAutorizacao(cache, { st: um(q.st), code: um(q.code), shop_id: um(q.shop_id) }, deps);
      console.info(`[shopee:callback] resultado=${r.resultado}${r.resultado === 'falha' ? ` codigo=${r.codigo}` : ''}`);
      const recibo = randomBytes(16).toString('hex');
      await cache.set(chaveRecibo(recibo), JSON.stringify(r), RECIBO_TTL_S);
      res.setHeader('Location', `/api/auth/shopee-callback?r=${recibo}`);
      res.status(303);
      return void res.end();
    }

    const sessaoId = await exigirAdmin(req, res, cache, acao);
    if (!sessaoId) return;
    const idConta = contaDoCorpo(req);
    const conta = contaPorId(idConta);
    if (!conta || conta.canal !== 'shopee') return json(res, 400, { error: 'conta_invalida', conta: idConta });

    if (acao === 'shopee-iniciar') {
      const r = await iniciarAutorizacao(cache, conta.id, { sessaoId });
      return json(res, 200, { url: r.url, expira_em_s: r.expiraEmS });
    }
    if (acao === 'shopee-status') {
      return json(res, 200, { ...(await estadoAdministrativo(cache, conta.id)), saude: await estadoShopee(cacheDaConta(cache, conta), conta) });
    }
    if (acao === 'shopee-relatorio') {
      // Leitura administrativa do que já foi sincronizado (não chama a Shopee),
      // para homologar contra o Seller Center com a conta fora de CONTAS_ATIVAS.
      lerConfigConta(conta); // trava desligada (ou ambiente sem credenciais, como o preview) → 503, nada é lido
      const br = (req.body ?? {}) as { de?: unknown; ate?: unknown; dados?: unknown };
      try {
        return json(res, 200, await montarRelatorioShopee(cacheDaConta(cache, conta), br.de, br.ate, { dados: br.dados === true }));
      } catch (e) {
        if (e instanceof RelatorioInvalidoError) return json(res, 400, { error: e.message });
        throw e;
      }
    }
    if (acao === 'shopee-renovar') {
      // Renovação ANTECIPADA do access token, pelo MESMO caminho da renovação por
      // recusa (obterAccessToken com o access atual marcado como inutilizável):
      // mesmo lock, mesmo compare-and-set, mesmo registro de recusa. Não mexe em
      // datas: a Shopee devolve o novo par e as novas validades. Depois, uma
      // leitura real (lista de pedidos) com o token novo. Nada de token na resposta.
      const cfg = lerConfigConta(conta);
      const cc = cacheDaConta(cache, conta);
      const anterior = parseCadeia(await cc.get(KAuth.cadeia));
      if (!anterior) return json(res, 409, { error: 'nao_autorizada' });
      const antes = await estadoAutorizacao(cc);
      await obterAccessToken(cc, cfg, deps, { rejeitado: anterior.access });
      const nova = parseCadeia(await cc.get(KAuth.cadeia));
      const depois = await estadoAutorizacao(cc);
      // Consulta real com o token novo: lista de pedidos das últimas 24 h (mesma chamada da sincronização).
      const agoraS = Math.floor(Date.now() / 1000);
      const lista = await criarClienteShopee(cc, cfg, deps).get<{ order_list?: unknown[]; more?: boolean }>(CAMINHOS.listaPedidos, {
        time_range_field: 'update_time', time_from: agoraS - 86_400, time_to: agoraS, page_size: 50,
      });
      console.info(`[shopee:renovar] conta=${conta.id} ok`);
      return json(res, 200, {
        ok: true, antes, depois,
        accessNovo: !!nova && impressao(nova.access) !== impressao(anterior.access),
        refreshRotacionado: !!nova && impressao(nova.refresh) !== impressao(anterior.refresh),
        consulta: { caminho: CAMINHOS.listaPedidos, ok: true, pedidosAtualizados24h: Array.isArray(lista.order_list) ? lista.order_list.length : null, mais: lista.more === true },
      });
    }
    if (acao === 'shopee-sincronizar') {
      // Carga controlada SÓ da Shopee, com a sessão do dashboard + SHOPEE_ADMIN_KEY:
      // dispensa a ADMIN_KEY geral (que abre o orders-sync de todas as contas).
      // Vale com a conta fora de CONTAS_ATIVAS (é preparação deliberada); exige
      // a trava e as credenciais, como as demais ações.
      lerConfigConta(conta);
      const bs = (req.body ?? {}) as { etapas?: unknown };
      const pedidas = Array.isArray(bs.etapas) ? bs.etapas.filter((e): e is EtapaShopee => ETAPAS_SHOPEE.includes(e as EtapaShopee)) : undefined;
      if (Array.isArray(bs.etapas) && (!pedidas || pedidas.length !== bs.etapas.length)) return json(res, 400, { error: 'etapa_invalida', validas: ETAPAS_SHOPEE });
      console.info(`[shopee:sincronizar] conta=${conta.id} etapas=${(pedidas ?? ETAPAS_SHOPEE).join(',')}`);
      const r = await executarPassoShopee(cacheDaConta(cache, conta), conta, { etapas: pedidas });
      const emAndamento = r.motivo === 'sync_em_andamento';
      return json(res, r.ok || emAndamento ? 200 : 502, { ...r, ok: r.ok || emAndamento, retomavel: emAndamento || (r.ok && !r.concluido) });
    }
    const b = (req.body ?? {}) as { id?: unknown; shop_id?: unknown; substituir?: unknown };
    const r = await confirmarPendente(cache, conta.id, { sessaoId }, b);
    console.info(`[shopee:confirmar] conta=${conta.id} ativada substituiu=${r.substituiu}`);
    return json(res, 200, r);
  } catch (e) {
    if (e instanceof ConfirmacaoError) return json(res, e.status, { error: e.message, codigo: e.codigo });
    if (e instanceof ShopeeDesativadaError) return json(res, 503, { error: 'Integração Shopee desativada para esta conta.' });
    if (e instanceof ShopeeConfiguracaoError) return json(res, 500, { error: e.message, codigo: e.codigo });
    if (e instanceof ShopeeErro) return json(res, 502, { error: e.message, codigo: e.codigo });
    console.error(`[shopee:${acao}]`, e instanceof Error ? e.name : 'erro');
    return json(res, 500, { error: 'Erro interno.' });
  }
}
