/**
 * Um PASSO de sincronização da Shopee para UMA conta: pedidos (incremental por
 * update_time) e escrow (financeiro por pedido), até onde o orçamento de
 * tempo deixar. Retomável. Publica a leitura no fim.
 *
 * Quem chama: a rota de admin (/api/admin/orders-sync, reconciliação do
 * GitHub Actions) e o refresh de uma aba aberta (refresh.ts). A Shopee tem
 * push (webhook), mas exige endpoint e cadastro próprios; nesta etapa não é
 * usado.
 *
 * Saúde: o resultado de cada passo fica em `shp:sync:ultimo` (só status e
 * motivos, sem dado de pedido) e é exposto pelo estado.
 */
import { randomBytes } from 'node:crypto';
import type { Cache } from '../lib/cache/cache.js';
import type { Conta } from '../config/contas.js';
import { lerConfigConta, shopeeHabilitada, variaveisAusentes } from './config.js';
import { criarClienteShopee, type ClienteShopee } from './cliente.js';
import { estadoAutorizacao, type DepsShopee } from './auth.js';
import { sincronizarPedidos, estadoPedidos } from './pedidos.js';
import { sincronizarEscrow } from './financeiro.js';
import { sincronizarRepasses, estadoRepasses } from './repasses.js';
import { lerManifesto } from './store.js';
import { publicarLeitura } from './leitura.js';
import { ShopeeAutorizacaoError, ShopeeErro, ShopeeLimiteError, ShopeePermissaoError } from './erros.js';

export type EtapaShopee = 'pedidos' | 'escrow' | 'repasses';
export const ETAPAS_SHOPEE: readonly EtapaShopee[] = ['pedidos', 'escrow', 'repasses'];

export type ResultadoEtapa =
  | { status: 'concluida' | 'parcial'; detalhe: Record<string, unknown> }
  | { status: 'aguardando_limite'; ate: string | null }
  | { status: 'sem_permissao' | 'erro'; motivo: string }
  | { status: 'nao_executada'; motivo: 'orcamento_de_tempo' | 'autorizacao' };

export interface ResultadoPassoShopee {
  ok: boolean;
  conta: string;
  motivo?: 'sync_em_andamento' | 'autorizacao_invalida' | 'credenciais_ausentes' | 'shopee_desabilitada';
  concluido: boolean;
  etapas: Partial<Record<EtapaShopee, ResultadoEtapa>>;
  leitura?: { pedidos: boolean };
}

const K = { lock: 'shp:sync:lock', ultimo: 'shp:sync:ultimo' };

export interface OpcoesPasso {
  etapas?: readonly EtapaShopee[];
  agora?: () => number;
  orcamentoMs?: number;
  cliente?: ClienteShopee;
  deps?: DepsShopee;
  cargaInicialDias?: number;
  origem?: 'incremental' | 'dashboard_refresh';
}

export async function executarPassoShopee(cache: Cache, conta: Conta, o: OpcoesPasso = {}): Promise<ResultadoPassoShopee> {
  if (conta.canal !== 'shopee') throw new Error(`conta ${conta.id} não é da Shopee`);
  if (!shopeeHabilitada(conta)) return { ok: false, conta: conta.id, motivo: 'shopee_desabilitada', concluido: false, etapas: {} };
  if (variaveisAusentes(conta).length && !o.cliente) return { ok: false, conta: conta.id, motivo: 'credenciais_ausentes', concluido: false, etapas: {} };

  const dono = randomBytes(8).toString('hex');
  if (!(await cache.setNX(K.lock, dono, 120))) return { ok: false, conta: conta.id, motivo: 'sync_em_andamento', concluido: false, etapas: {} };
  const agora = o.agora ?? Date.now;
  const inicio = agora();
  const orcamento = o.orcamentoMs ?? 20_000;
  const prazo = inicio + orcamento;
  const etapas = o.etapas ?? ETAPAS_SHOPEE;
  const res: ResultadoPassoShopee = { ok: true, conta: conta.id, concluido: false, etapas: {} };
  try {
    const cliente = o.cliente ?? criarClienteShopee(cache, lerConfigConta(conta), { ...o.deps, agora });
    for (const etapa of etapas) {
      if (agora() >= prazo) { res.etapas[etapa] = { status: 'nao_executada', motivo: 'orcamento_de_tempo' }; continue; }
      try {
        if (etapa === 'pedidos') {
          const r = await sincronizarPedidos(cache, cliente, { conta: conta.id, agora, prazo, cargaInicialDias: o.cargaInicialDias });
          res.etapas.pedidos = { status: r.concluido ? 'concluida' : 'parcial', detalhe: { ...r } };
        } else if (etapa === 'escrow') {
          const r = await sincronizarEscrow(cache, cliente, { agora, prazo });
          res.etapas.escrow = { status: r.concluido ? 'concluida' : 'parcial', detalhe: { ...r } };
        } else {
          const r = await sincronizarRepasses(cache, cliente, { agora, prazo, cargaInicialDias: o.cargaInicialDias });
          res.etapas.repasses = { status: r.concluido ? 'concluida' : 'parcial', detalhe: { ...r } };
        }
      } catch (e) {
        if (e instanceof ShopeeAutorizacaoError) {
          res.ok = false; res.motivo = 'autorizacao_invalida';
          for (const x of etapas) if (!res.etapas[x]) res.etapas[x] = { status: 'nao_executada', motivo: 'autorizacao' };
          break;
        }
        if (e instanceof ShopeeLimiteError) { res.etapas[etapa] = { status: 'aguardando_limite', ate: e.ate ? new Date(e.ate).toISOString() : null }; continue; }
        if (e instanceof ShopeePermissaoError) { res.etapas[etapa] = { status: 'sem_permissao', motivo: e.message }; continue; }
        res.etapas[etapa] = { status: 'erro', motivo: e instanceof ShopeeErro || e instanceof Error ? e.message.slice(0, 200) : 'erro' };
      }
    }
    res.concluido = res.ok && etapas.every(x => res.etapas[x]?.status === 'concluida');
    const consultou = Object.values(res.etapas).some(e => e && (e.status === 'concluida' || e.status === 'parcial'));
    const ep = res.etapas.pedidos?.status;
    res.leitura = await publicarLeitura(cache, {
      agora: new Date(agora()), origem: o.origem ?? 'incremental', consultou,
      resultado: ep === 'concluida' ? 'ok' : ep === 'erro' || ep === 'sem_permissao' ? 'erro_parcial' : 'parcial',
    });
    await cache.set(K.ultimo, JSON.stringify({
      em: new Date(agora()).toISOString(), ok: res.ok, motivo: res.motivo ?? null,
      etapas: Object.fromEntries(Object.entries(res.etapas).map(([k, v]) => [k, v?.status])),
    }));
    return res;
  } finally {
    await cache.delIfEquals(K.lock, dono);
  }
}

/** Saúde da integração para diagnóstico e para a tela. Só cache, sem chamar a Shopee, sem segredo. */
export async function estadoShopee(cache: Cache, conta: Conta, agora = Date.now()) {
  const [pedidos, escrow, cob, ultimo, auth, rep] = await Promise.all([
    lerManifesto(cache, 'pedidos'), lerManifesto(cache, 'escrow'), estadoPedidos(cache), cache.get(K.ultimo), estadoAutorizacao(cache, agora), estadoRepasses(cache),
  ]);
  return {
    conta: conta.id,
    ativa: conta.ativo,
    habilitada: shopeeHabilitada(conta),
    credenciais: { completas: variaveisAusentes(conta).length === 0, ausentes: variaveisAusentes(conta) },
    autorizacao: auth,
    pedidos: { total: pedidos?.total ?? 0, atualizadoEm: pedidos?.atualizadoEm ?? null, cobertoAte: cob.cobertoAte, jobEmAndamento: cob.jobEmAndamento, lidoAteAgora: cob.lidoAteAgora },
    escrow: { total: escrow?.total ?? 0, atualizadoEm: escrow?.atualizadoEm ?? null },
    repasses: rep,
    historico: { janelasRecusadas: cob.janelasRecusadas, primeiraJanelaAceita: cob.primeiraJanelaAceita },
    ultimoPasso: ultimo ? JSON.parse(ultimo) as unknown : null,
  };
}
