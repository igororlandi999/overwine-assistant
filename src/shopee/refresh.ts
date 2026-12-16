/**
 * Atualização da Shopee pedida por uma ABA ABERTA do dashboard (mesmo papel
 * de src/amazon/refresh.ts): um passo curto de pedidos e escrow, com
 * intervalo mínimo por conta para várias abas não multiplicarem chamadas.
 * Nunca lança: erro vira resposta com motivo, e a leitura publicada continua
 * sendo servida.
 */
import type { Cache } from '../lib/cache/cache.js';
import type { Conta } from '../config/contas.js';
import { readManifest } from '../lib/orders-store.js';
import { executarPassoShopee, type ResultadoPassoShopee, type OpcoesPasso } from './sync.service.js';
import { estadoPedidos } from './pedidos.js';
import { estadoAutorizacao } from './auth.js';
import { estadoRepasses } from './repasses.js';

const K = { intervalo: 'shp:refresh:intervalo' };
export const INTERVALO_MINIMO_S = 120;

export type ResultadoRefreshShopee =
  | { acao: 'intervalo_minimo'; versao: number | null; proximaTentativaEm: string }
  | { acao: 'sincronizado'; publicou: boolean; versao: number | null; etapas: ResultadoPassoShopee['etapas'] }
  | { acao: 'sync_em_andamento'; versao: number | null }
  | { acao: 'erro'; motivo: string; versao: number | null };

export async function refrescarShopee(cache: Cache, conta: Conta, o: Pick<OpcoesPasso, 'cliente' | 'agora' | 'deps'> = {}): Promise<ResultadoRefreshShopee> {
  const agora = o.agora ?? Date.now;
  const versao = async () => (await readManifest(cache, 'ativos'))?.versao ?? null;
  try {
    if (!(await cache.setNX(K.intervalo, '1', INTERVALO_MINIMO_S))) {
      return { acao: 'intervalo_minimo', versao: await versao(), proximaTentativaEm: new Date(agora() + INTERVALO_MINIMO_S * 1000).toISOString() };
    }
    const antes = await versao();
    const r = await executarPassoShopee(cache, conta, { ...o, orcamentoMs: 12_000, origem: 'dashboard_refresh' });
    if (r.motivo === 'sync_em_andamento') return { acao: 'sync_em_andamento', versao: antes };
    if (!r.ok) return { acao: 'erro', motivo: r.motivo ?? 'falha', versao: antes };
    const depois = await versao();
    return { acao: 'sincronizado', publicou: depois !== antes, versao: depois, etapas: r.etapas };
  } catch (e) {
    return { acao: 'erro', motivo: e instanceof Error ? e.message.slice(0, 120) : 'erro', versao: await versao().catch(() => null) };
  }
}

/** Estado de atualização para a tela (barato: só cache). */
export async function estadoAtualizacaoShopee(cache: Cache, agora = Date.now()) {
  const ultimo = await cache.get('shp:sync:ultimo');
  const cob = await estadoPedidos(cache);
  const auth = await estadoAutorizacao(cache, agora);
  const rep = await estadoRepasses(cache);
  return {
    repassesLiberadosLidosAte: rep.liberadosLidosAte,
    repassesPendentesLidosEm: rep.pendentesLidosEm,
    ultimoPasso: ultimo ? JSON.parse(ultimo) as { em: string; ok: boolean; motivo: string | null; etapas: Record<string, string> } : null,
    pedidosLidosAte: cob.cobertoAte,
    cargaEmAndamento: cob.jobEmAndamento,
    autorizada: auth.autorizada,
    reautorizacaoNecessaria: auth.reautorizacaoNecessaria,
    refreshValidoAte: auth.refreshValidoAte,
  };
}
