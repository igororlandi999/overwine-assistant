/**
 * Repasses da Shopee por pedido — a MESMA informação da tela "Income Details"
 * do Seller Center, pela API oficial v2.payment.get_income_detail.
 *
 * É daqui, e só daqui, que sai a separação que o dashboard mostra:
 *   - LIBERADO (Released): dinheiro que a Shopee já repassou ao vendedor, com o
 *     valor efetivamente liberado (`released_amount`) e a data do repasse;
 *   - PENDENTE (Pending): repasse ainda não liberado, com o valor que a PRÓPRIA
 *     Shopee estima (`estimated_escrow_amount`) e a previsão de pagamento. É
 *     "a receber", nunca "recebido", e pode mudar (devolução, ajuste).
 * Nenhum valor é estimado aqui: o que a Shopee não informa fica sem valor.
 *
 * Sincronização:
 *   - liberados: incremental por DATA DE LIBERAÇÃO, janelas de até 14 dias
 *     (limite da API), retomável. Cada linha guardada tem chave própria
 *     (pedido + descrição + data + valor): reler uma janela não duplica, e um
 *     ajuste liberado depois soma ao pedido como linha nova.
 *   - pendentes: a lista INTEIRA de pendentes é relida a cada passo e só
 *     substitui a anterior quando lida até o fim (um pedido que saiu da lista
 *     foi liberado ou deixou de ser devido — nunca fica "a receber" velho).
 *
 * A documentação não diz se o método é GET; segue a convenção das APIs
 * "get_*" da v2. Se a primeira chamada real recusar, a etapa falha sozinha (as
 * demais seguem) e isso é ajustado na homologação.
 */
import type { Cache } from '../lib/cache/cache.js';
import type { ClienteShopee } from './cliente.js';
import { CAMINHOS, RENDA_STATUS, RENDA_JANELA_MAX_DIAS, RENDA_POR_PAGINA } from './contrato.js';
import { lerColecao, gravarColecao, mesclarColecao } from './store.js';

export interface RepasseLiberado {
  chave: string;
  orderSn: string;
  descricao: string | null;
  valor: number;
  pagoEm: string | null;
  moeda: string | null;
}
export interface RepassePendente {
  orderSn: string;
  descricao: string | null;
  estimado: number | null;
  previstoPara: string | null;
  moeda: string | null;
  lidoEm: string;
}

interface ItemApi {
  order_sn?: string; description?: string; status?: string; currency?: string;
  estimated_escrow_amount?: number; estimated_payout_time?: number;
  released_amount?: number; actual_payout_time?: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = (s: unknown): string | null => (typeof s === 'number' && s > 0 ? new Date(s * 1000).toISOString() : null);
const txt = (v: unknown, n = 80): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

/**
 * A API real (sandbox v2, 16/12/2026) devolve a lista em `list` e o cursor em
 * `next_page.cursor` (ausente na última página). A documentação fala em
 * `income_detail_list` (array ou objeto com `income_detail_list_item`); esses
 * formatos seguem aceitos como reserva.
 */
export function itensDaResposta(r: Record<string, unknown>): { itens: ItemApi[]; cursor: string } {
  const l = (Array.isArray(r.list) ? r.list : r.income_detail_list) as unknown;
  let itens: ItemApi[] = [];
  if (Array.isArray(l)) itens = l as ItemApi[];
  else if (l && typeof l === 'object') {
    const inner = (l as Record<string, unknown>).income_detail_list_item;
    if (Array.isArray(inner)) itens = inner as ItemApi[];
  }
  if (!itens.length && Array.isArray(r.income_detail_list_item)) itens = r.income_detail_list_item as ItemApi[];
  const np = r.next_page as { cursor?: unknown } | undefined;
  const cursor = typeof np?.cursor === 'string' ? np.cursor : '';
  return { itens: itens.filter(i => i && typeof i.order_sn === 'string' && i.order_sn), cursor };
}

export function normalizarLiberado(i: ItemApi): RepasseLiberado | null {
  const valor = num(i.released_amount);
  if (valor === null || !i.order_sn) return null;
  const pagoEm = iso(i.actual_payout_time);
  const descricao = txt(i.description);
  return { chave: `${i.order_sn}|${descricao ?? ''}|${pagoEm ?? ''}|${valor}`, orderSn: i.order_sn, descricao, valor, pagoEm, moeda: txt(i.currency, 20) };
}

export function normalizarPendente(i: ItemApi, agora: Date): RepassePendente | null {
  if (!i.order_sn) return null;
  return {
    orderSn: i.order_sn, descricao: txt(i.description), estimado: num(i.estimated_escrow_amount),
    previstoPara: iso(i.estimated_payout_time), moeda: txt(i.currency, 20), lidoEm: agora.toISOString(),
  };
}

const K = { cursor: 'shp:repasses:cursor', job: 'shp:repasses:job', pendJob: 'shp:repasses:pendentes:job', pendLidoEm: 'shp:repasses:pendentes:lidoEm' };
interface Cursor { ate: string }                // YYYY-MM-DD: liberados lidos até (inclusive)
interface Job { de: string; ate: string; janelaDe: string; pagina: string }
interface JobPend { pagina: string; lidos: RepassePendente[] }

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const maisDias = (d: string, n: number) => ymd(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000);

export interface ResultadoRepasses { concluido: boolean; chamadas: number; liberados: number; pendentes: number | null; liberadosAte: string | null }

export async function sincronizarRepasses(
  cache: Cache, cliente: ClienteShopee, o: { agora?: () => number; prazo?: number; maxChamadas?: number; cargaInicialDias?: number } = {},
): Promise<ResultadoRepasses> {
  const agora = o.agora ?? Date.now;
  const max = o.maxChamadas ?? 10;
  let chamadas = 0, liberados = 0;
  const cabe = () => chamadas < max && (o.prazo === undefined || agora() < o.prazo);

  // 1. Pendentes: lista inteira, publicada só quando lida até o fim.
  let pendentes: number | null = null;
  let jp = await lerJson<JobPend>(cache, K.pendJob) ?? { pagina: '', lidos: [] };
  while (cabe()) {
    const r = await cliente.get<Record<string, unknown>>(CAMINHOS.renda, {
      income_status: RENDA_STATUS.pendente, date_from: ymd(agora() - 86_400_000), date_to: ymd(agora()),
      cursor: jp.pagina, page_size: RENDA_POR_PAGINA,
    });
    chamadas++;
    const { itens, cursor } = itensDaResposta(r);
    jp = { pagina: cursor, lidos: [...jp.lidos, ...itens.map(i => normalizarPendente(i, new Date(agora()))).filter((x): x is RepassePendente => !!x)] };
    if (!cursor) {
      await gravarColecao(cache, 'repasses-pendentes', jp.lidos, new Date(agora()));
      await cache.set(K.pendLidoEm, new Date(agora()).toISOString());
      await cache.del(K.pendJob);
      pendentes = jp.lidos.length;
      break;
    }
    await cache.set(K.pendJob, JSON.stringify(jp), 3600);
  }

  // 2. Liberados: janelas de até 14 dias pela data de liberação.
  const cursor = await lerJson<Cursor>(cache, K.cursor);
  let job = await lerJson<Job>(cache, K.job);
  if (!job) {
    const hoje = ymd(agora());
    const de = cursor ? cursor.ate : ymd(agora() - (o.cargaInicialDias ?? 365) * 86_400_000);
    job = { de, ate: hoje, janelaDe: de, pagina: '' };
    await cache.set(K.job, JSON.stringify(job));
  }
  let concluidoLib = false;
  while (cabe()) {
    const fimJanela: string = maisDias(job.janelaDe, RENDA_JANELA_MAX_DIAS - 1);
    const janelaAte: string = fimJanela < job.ate ? fimJanela : job.ate;
    // A API exige date_to depois de date_from: janela de um dia só vai até o dia seguinte.
    const dateTo = janelaAte > job.janelaDe ? janelaAte : maisDias(job.janelaDe, 1);
    const r = await cliente.get<Record<string, unknown>>(CAMINHOS.renda, {
      income_status: RENDA_STATUS.liberado, date_from: job.janelaDe, date_to: dateTo, cursor: job.pagina, page_size: RENDA_POR_PAGINA,
    });
    chamadas++;
    const { itens, cursor: prox } = itensDaResposta(r);
    const linhas = itens.map(normalizarLiberado).filter((x): x is RepasseLiberado => !!x);
    if (linhas.length) await mesclarColecao(cache, 'repasses-liberados', linhas, x => x.chave, new Date(agora()));
    liberados += linhas.length;
    if (prox) { job = { ...job, pagina: prox }; }
    else if (janelaAte < job.ate) { job = { ...job, janelaDe: maisDias(janelaAte, 1), pagina: '' }; }
    else {
      // Fim: o cursor volta UM dia, para o dia de hoje (ainda aberto) ser relido no próximo passo.
      await cache.set(K.cursor, JSON.stringify({ ate: maisDias(job.ate, -1) } satisfies Cursor));
      await cache.del(K.job);
      concluidoLib = true;
      break;
    }
    await cache.set(K.job, JSON.stringify(job));
  }
  const cur = await lerJson<Cursor>(cache, K.cursor);
  return { concluido: concluidoLib && pendentes !== null, chamadas, liberados, pendentes, liberadosAte: cur?.ate ?? null };
}

export async function estadoRepasses(cache: Cache) {
  const [cur, pend] = await Promise.all([lerJson<Cursor>(cache, K.cursor), cache.get(K.pendLidoEm)]);
  return { liberadosLidosAte: cur?.ate ?? null, pendentesLidosEm: pend };
}

export async function lerRepasses(cache: Cache): Promise<{ liberados: RepasseLiberado[]; pendentes: RepassePendente[]; lidos: boolean }> {
  const [liberados, pendentes, est] = await Promise.all([
    lerColecao<RepasseLiberado>(cache, 'repasses-liberados'), lerColecao<RepassePendente>(cache, 'repasses-pendentes'), estadoRepasses(cache),
  ]);
  return { liberados, pendentes, lidos: est.liberadosLidosAte !== null && est.pendentesLidosEm !== null };
}

async function lerJson<T>(cache: Cache, k: string): Promise<T | null> {
  const raw = await cache.get(k);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}
