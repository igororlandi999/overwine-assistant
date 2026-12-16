/**
 * contas — o registro de CONTAS (empresa × canal) e as regras de resolução.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * POR QUE EXISTE
 *
 * Até a etapa 0 do plano multi-conta, o backend inteiro conhecia UMA conta:
 * o vendedor Overwine no Mercado Livre, com credenciais em variáveis fixas e
 * chaves Redis sem espaço de nomes. Este módulo introduz a noção de conta
 * sem mudar o comportamento de nada que exista: a conta legada continua a
 * única ativa, com prefixo vazio no Redis, e toda rota que não recebe conta
 * continua atendendo essa mesma conta — de forma EXPLÍCITA e LIMITADA aos
 * consumidores atuais (dashboard, GitHub Actions, scripts de operação).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * TRÊS REGRAS QUE NÃO SE NEGOCIAM
 *
 * 1. Conta AUSENTE no pedido = conta legada. É a compatibilidade da transição.
 * 2. Conta PRESENTE e desconhecida, inativa ou não habilitada = ERRO 400. Um
 *    id errado nunca cai na legada em silêncio: seria a receita para uma
 *    conta ler ou escrever os dados de outra.
 * 3. Enquanto MULTI_CONTA_ENABLED não for "true", só a legada é aceita, e só
 *    uma por vez. A flag existe para que o código multi-conta possa ir para
 *    produção desligado, sem exercer nenhum caminho novo.
 *
 * Leituras aceitam LISTA (`contas=a,b`, para a consolidação da etapa 4);
 * ações (refresh, sync, seed, proxy do ML) exigem UMA conta (`conta=a`).
 */
import registro from './contas.json' with { type: 'json' };
import { amazonHabilitada, variaveisAusentes } from '../amazon/credenciais.js';
import { shopeeHabilitada, variaveisAusentes as variaveisAusentesShopee } from '../shopee/config.js';

export type Canal = 'ml' | 'amazon' | 'shopee' | 'loja';

export interface Conta {
  id: string;
  empresa: string;
  empresaRotulo: string;
  canal: Canal;
  canalRotulo: string;
  rotulo: string;
  ativo: boolean;
  legada: boolean;
  /** Prefixo de toda chave Redis da conta. Vazio SÓ na legada. */
  prefixo: string;
  /**
   * Perfil FINANCEIRO da conta: qual conjunto de custos de aquisição
   * (`custos.json`) e de tarifas médias (`taxas.json`) vale para ela. Hoje só
   * existe o da Overwine no Mercado Livre, e ele é DELA: foi informado pelo
   * proprietário da Overwine a partir dos pedidos da Overwine. Conta sem
   * perfil não tem margem, custo, tarifa estimada nem líquido — esses campos
   * saem `null` com o motivo declarado, nunca zero e nunca o número de outra
   * empresa. Ausente no registro = sem perfil.
   */
  perfilFinanceiro?: string | null;
  ml?: { userIdEnv: string };
  amazon?: { marketplaceId: string; credenciaisEnv: string };
  /** Shopee: base das variáveis da conta (<BASE>_ENABLED, <BASE>_SHOP_ID). Ver src/shopee/config.ts. */
  shopee?: { credenciaisEnv: string };
}

export type MotivoContaInvalida =
  | 'conta_invalida'            // id desconhecido
  | 'conta_inativa'             // existe no registro, mas ativo: false
  | 'conta_nao_habilitada'      // MULTI_CONTA_ENABLED desligada e não é a legada (ou lista com mais de uma)
  | 'conta_sem_suporte'         // canal sem adaptador implementado (amazon, shopee, loja — etapas 2+)
  | 'conta_sem_credencial'      // conta ML cuja variável de user_id não está configurada
  | 'consolidacao_indisponivel' // recurso que não consolida recebeu mais de uma conta
  | 'conta_unica';              // ação recebeu lista

export class ContaInvalidaError extends Error {
  constructor(public readonly motivo: MotivoContaInvalida, public readonly conta: string) {
    super(`${motivo}: ${conta}`);
    this.name = 'ContaInvalidaError';
  }
}

interface Registro {
  versao: number;
  legada: string;
  contas: Array<Omit<Conta, 'legada' | 'canal' | 'perfilFinanceiro'> & { legada?: boolean; canal: string; perfilFinanceiro?: string | null }>;
}

const REG = registro as unknown as Registro;

const DECLARADAS: readonly Conta[] = REG.contas.map(c => ({
  ...c,
  canal: c.canal as Canal,
  legada: c.legada === true,
  perfilFinanceiro: typeof c.perfilFinanceiro === 'string' && c.perfilFinanceiro ? c.perfilFinanceiro : null,
}));

/**
 * Ativação por AMBIENTE: `CONTAS_ATIVAS=degustar-ml,alemmar-amazon` liga
 * contas declaradas no registro sem mudar código nem redeploy do JSON. É o
 * interruptor de produção: a Degustar fica declarada aqui desde a etapa 1 e
 * só passa a existir para as rotas quando a variável a nomear — depois da
 * autorização do vendedor e da semeadura dos tokens. Só ids do registro
 * contam; um id desconhecido na variável é ignorado (e apontado em
 * `listarContas`, para diagnóstico).
 */
function ativasPorAmbiente(): Set<string> {
  const v = process.env.CONTAS_ATIVAS ?? '';
  return new Set(v.split(',').map(s => s.trim()).filter(Boolean));
}
function comAtivacao(c: Conta): Conta {
  // Amazon: além do registro e de CONTAS_ATIVAS, exige a trava explícita
  // <BASE>_ENABLED=true (ex.: AMZ_ALEMMAR_ENABLED). Sem ela a conta é INATIVA
  // em todas as rotas, listas e no seletor, qualquer que seja o resto.
  if (c.canal === 'amazon' && !amazonHabilitada(c)) return c.ativo ? { ...c, ativo: false } : c;
  // Shopee: mesma regra, com a trava <BASE>_ENABLED (ex.: SHOPEE_ALEMMAR_ENABLED).
  if (c.canal === 'shopee' && !shopeeHabilitada(c)) return c.ativo ? { ...c, ativo: false } : c;
  return c.ativo || !ativasPorAmbiente().has(c.id) ? c : { ...c, ativo: true };
}
/** Visão atual (JSON + ambiente). Recalculada a cada chamada: o ambiente pode mudar nos testes. */
function contasAtuais(): Conta[] {
  return DECLARADAS.map(comAtivacao);
}
const CONTAS = DECLARADAS;

function validarRegistro(): void {
  const ids = new Set<string>();
  const prefixos = new Set<string>();
  let legadas = 0;
  for (const c of CONTAS) {
    if (!/^[a-z0-9-]{3,40}$/.test(c.id)) throw new Error(`contas.json: id inválido "${c.id}"`);
    if (ids.has(c.id)) throw new Error(`contas.json: id duplicado "${c.id}"`);
    ids.add(c.id);
    if (prefixos.has(c.prefixo)) throw new Error(`contas.json: prefixo duplicado "${c.prefixo}"`);
    prefixos.add(c.prefixo);
    if (c.legada) legadas++;
    if (c.legada && c.prefixo !== '') throw new Error('contas.json: a conta legada precisa ter prefixo vazio');
    if (!c.legada && c.prefixo === '') throw new Error(`contas.json: "${c.id}" sem prefixo — só a legada pode usar o espaço sem prefixo`);
    if (!c.legada && !c.prefixo.endsWith(':')) throw new Error(`contas.json: prefixo de "${c.id}" precisa terminar em ":"`);
  }
  if (legadas !== 1) throw new Error('contas.json: precisa haver exatamente uma conta legada');
  if (!ids.has(REG.legada)) throw new Error(`contas.json: legada "${REG.legada}" não está na lista`);
}
validarRegistro();

/** Todas as contas do registro, com a ativação do ambiente aplicada (para painel e diagnóstico). */
export function listarContas(): readonly Conta[] {
  return contasAtuais();
}

export function contaLegada(): Conta {
  return contasAtuais().find(c => c.legada)!;
}

export function contaPorId(id: string): Conta | null {
  return contasAtuais().find(c => c.id === id) ?? null;
}

/** Contas ATIVAS agora — o que a reconciliação e o diagnóstico percorrem. */
export function contasAtivas(): Conta[] {
  return contasAtuais().filter(c => c.ativo);
}

/** MULTI_CONTA_ENABLED — lida direto do ambiente para não acoplar ao getEnv() de cada rota. */
export function multiContaHabilitada(): boolean {
  return process.env.MULTI_CONTA_ENABLED === 'true';
}

function normalizarLista(param: unknown): string[] | null {
  if (param === undefined || param === null) return null;
  if (Array.isArray(param)) {
    const flat = param.flatMap(p => normalizarLista(p) ?? []);
    return flat.length ? Array.from(new Set(flat)) : null;
  }
  if (typeof param !== 'string') throw new ContaInvalidaError('conta_invalida', String(param));
  const ids = param.split(',').map(s => s.trim()).filter(Boolean);
  return ids.length ? Array.from(new Set(ids)) : null;
}

/**
 * Uma conta só pode ser USADA quando tudo o que ela precisa existe: está
 * ativa, a flag permite, o canal tem adaptador e a credencial está
 * configurada. Qualquer lacuna é erro explícito — nunca um 500 no meio de
 * uma sincronização, nunca a legada por baixo dos panos. Exportada para que
 * o teste exercite os casos com contas fabricadas, já que hoje nenhuma conta
 * não legada está ativa.
 */
export function validarContaParaUso(c: Conta): Conta {
  if (!c.ativo) throw new ContaInvalidaError('conta_inativa', c.id);
  if (!multiContaHabilitada() && !c.legada) throw new ContaInvalidaError('conta_nao_habilitada', c.id);
  // Amazon: leitura das telas pela camada src/amazon/leitura.ts. Mesmas
  // exigências: ativa, flag, e as variáveis de credencial presentes.
  if (c.canal === 'amazon') {
    if (variaveisAusentes(c).length) throw new ContaInvalidaError('conta_sem_credencial', c.id);
    return c;
  }
  // Shopee: leitura pela camada src/shopee/leitura.ts. Exige o app e o shop_id configurados.
  if (c.canal === 'shopee') {
    if (variaveisAusentesShopee(c).length) throw new ContaInvalidaError('conta_sem_credencial', c.id);
    return c;
  }
  if (c.canal !== 'ml') throw new ContaInvalidaError('conta_sem_suporte', c.id);
  if (!c.ml || !process.env[c.ml.userIdEnv]) throw new ContaInvalidaError('conta_sem_credencial', c.id);
  return c;
}

function validarUma(id: string): Conta {
  const c = contaPorId(id);
  if (!c) throw new ContaInvalidaError('conta_invalida', id);
  return validarContaParaUso(c);
}

/**
 * Leitura: `contas` ausente → [legada]; lista → cada id validado. Com a flag
 * desligada, só a legada, e só uma. Lança ContaInvalidaError; a rota traduz
 * para 400.
 */
export function resolverContasDeLeitura(param: unknown): Conta[] {
  const ids = normalizarLista(param);
  if (ids === null) return [contaLegada()];
  const contas = ids.map(validarUma);
  if (!multiContaHabilitada() && contas.length > 1) {
    throw new ContaInvalidaError('conta_nao_habilitada', ids.join(','));
  }
  return contas;
}

/**
 * Leitura de UMA conta: como `resolverContasDeLeitura`, mas uma lista com
 * mais de uma conta é `consolidacao_indisponivel`, com a flag ligada ou não.
 * É o que as rotas de leitura usam até a etapa 4 existir: nenhuma rota pode
 * receber duas contas e responder, em silêncio, só pela primeira.
 */
export function resolverContaUnicaDeLeitura(param: unknown): Conta {
  const contas = resolverContasDeLeitura(param);
  if (contas.length > 1) throw new ContaInvalidaError('consolidacao_indisponivel', contas.map(c => c.id).join(','));
  return contas[0];
}

/**
 * Ação (escrita, sincronização, proxy, semeadura): `conta` ausente → legada
 * (compatibilidade da transição); lista → erro `conta_unica`; id → validado.
 *
 * `preparacao: true` é o modo das rotas de ADMIN (semeadura, carga inicial,
 * envios), protegidas por ADMIN_KEY: aceita uma conta declarada e AINDA
 * INATIVA, desde que seja do Mercado Livre e tenha a credencial de identidade
 * configurada. É o que permite semear os tokens e carregar o histórico da
 * Degustar ANTES de ligá-la — ligar uma conta sem tokens prontos deixaria o
 * dashboard e o webhook batendo numa conta vazia. Leituras, refresh do
 * dashboard, proxy e webhook nunca usam este modo.
 */
export function resolverContaDeAcao(param: unknown, opts: { preparacao?: boolean; canais?: readonly Canal[] } = {}): Conta {
  const ids = normalizarLista(param);
  if (ids === null) return contaLegada();
  if (ids.length > 1) throw new ContaInvalidaError('conta_unica', ids.join(','));
  const amazon = contaPorId(ids[0]);
  if (amazon?.canal === 'amazon') {
    // Só as rotas que declaram o canal (sincronização de admin e refresh do
    // dashboard) aceitam a Amazon. Proxy do ML, semeadura e envios, nunca.
    if (!(opts.canais ?? ['ml']).includes('amazon')) throw new ContaInvalidaError('conta_sem_suporte', amazon.id);
    return validarAmazonParaAcao(amazon, opts.preparacao === true);
  }
  if (amazon?.canal === 'shopee') {
    // Só rotas que declaram o canal (sincronização de admin e refresh do dashboard).
    if (!(opts.canais ?? ['ml']).includes('shopee')) throw new ContaInvalidaError('conta_sem_suporte', amazon.id);
    return validarShopeeParaAcao(amazon, opts.preparacao === true);
  }
  if (!opts.preparacao) return validarUma(ids[0]);
  const c = contaPorId(ids[0]);
  if (!c) throw new ContaInvalidaError('conta_invalida', ids[0]);
  if (c.canal !== 'ml') throw new ContaInvalidaError('conta_sem_suporte', c.id);
  if (!c.ml || !process.env[c.ml.userIdEnv]) throw new ContaInvalidaError('conta_sem_credencial', c.id);
  return c;
}

/**
 * Conta Amazon numa AÇÃO (só a sincronização da rota de admin pede o canal
 * `amazon`; nenhuma outra rota o aceita). Mesmas exigências de uma conta ML:
 * ativa (ou preparação deliberada pela admin), flag multi-conta, e as quatro
 * variáveis de credencial presentes. A LEITURA (dashboard, seletor) continua
 * recusando a Amazon com `conta_sem_suporte` até a etapa de leitura existir —
 * ver validarContaParaUso.
 */
function validarAmazonParaAcao(c: Conta, preparacao: boolean): Conta {
  // A trava vale também no modo preparação: sem AMZ_<...>_ENABLED=true, nada sincroniza.
  if (!amazonHabilitada(c)) throw new ContaInvalidaError('conta_inativa', c.id);
  if (!preparacao && !c.ativo) throw new ContaInvalidaError('conta_inativa', c.id);
  if (!multiContaHabilitada()) throw new ContaInvalidaError('conta_nao_habilitada', c.id);
  if (variaveisAusentes(c).length) throw new ContaInvalidaError('conta_sem_credencial', c.id);
  return c;
}

/** Conta Shopee numa AÇÃO: trava, ativa (ou preparação), flag multi-conta e configuração completa. */
function validarShopeeParaAcao(c: Conta, preparacao: boolean): Conta {
  if (!shopeeHabilitada(c)) throw new ContaInvalidaError('conta_inativa', c.id);
  if (!preparacao && !c.ativo) throw new ContaInvalidaError('conta_inativa', c.id);
  if (!multiContaHabilitada()) throw new ContaInvalidaError('conta_nao_habilitada', c.id);
  if (variaveisAusentesShopee(c).length) throw new ContaInvalidaError('conta_sem_credencial', c.id);
  return c;
}

/** Conta ML cujo `user_id` (do ML) é este. `null` se nenhuma conta ativa o tem. */
export function contaPorMlUserId(userId: string | number): Conta | null {
  const alvo = String(userId);
  for (const c of contasAtuais()) {
    if (!c.ativo || c.canal !== 'ml' || !c.ml) continue;
    const v = process.env[c.ml.userIdEnv];
    if (v && String(v) === alvo) return c;
  }
  return null;
}

/** `user_id` do Mercado Livre da conta, lido da variável de ambiente que ela referencia. */
export function mlUserIdDaConta(conta: Conta): string {
  if (conta.canal !== 'ml' || !conta.ml) throw new Error(`conta ${conta.id} não é do Mercado Livre`);
  const v = process.env[conta.ml.userIdEnv];
  if (!v || !/^\d+$/.test(v)) throw new Error(`variável ${conta.ml.userIdEnv} ausente ou inválida para a conta ${conta.id}`);
  return v;
}

/** Único perfil financeiro implementado: `custos.json` + `taxas.json`. */
export const PERFIL_FINANCEIRO_OVERWINE = 'overwine-ml';

/** A conta tem custos e tarifas PRÓPRIOS configurados? */
export function contaTemFinanceiro(c: Pick<Conta, 'perfilFinanceiro'>): boolean {
  return c.perfilFinanceiro === PERFIL_FINANCEIRO_OVERWINE;
}

export const MOTIVO_SEM_FINANCEIRO = 'perfil_financeiro_nao_configurado';

/**
 * Projeção pública das contas para o seletor do dashboard. Só rótulos e
 * capacidades: nenhum user_id, nome de variável, prefixo Redis ou credencial.
 * `selecionavel` é a MESMA regra de `validarContaParaUso`, para a tela nunca
 * oferecer uma conta que a rota recusaria.
 */
export interface ContaPublica {
  id: string;
  empresa: string;
  empresaRotulo: string;
  canal: Canal;
  canalRotulo: string;
  rotulo: string;
  legada: boolean;
  selecionavel: boolean;
  motivoIndisponivel: MotivoContaInvalida | null;
  financeiro: boolean;
}

export function descreverContas(): { multiConta: boolean; contas: ContaPublica[] } {
  const contas = contasAtuais().map((c): ContaPublica => {
    let motivo: MotivoContaInvalida | null = null;
    try { validarContaParaUso(c); } catch (e) {
      if (e instanceof ContaInvalidaError) motivo = e.motivo; else throw e;
    }
    return {
      id: c.id, empresa: c.empresa, empresaRotulo: c.empresaRotulo,
      canal: c.canal, canalRotulo: c.canalRotulo, rotulo: c.rotulo,
      legada: c.legada, selecionavel: motivo === null, motivoIndisponivel: motivo,
      financeiro: contaTemFinanceiro(c),
    };
  });
  return { multiConta: multiContaHabilitada(), contas };
}

/** Corpo padrão de erro 400 para as rotas. Nunca ecoa mais que o id pedido. */
export function erroContaParaHttp(e: ContaInvalidaError): { error: MotivoContaInvalida; conta: string } {
  return { error: e.motivo, conta: e.conta.slice(0, 80) };
}
