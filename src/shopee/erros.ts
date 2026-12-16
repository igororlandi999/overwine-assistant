/**
 * Erros da integração Shopee. Mensagens NUNCA contêm token, code, partner key
 * nem corpo de resposta: podem ir para log e para o chamador.
 */
export class ShopeeErro extends Error {
  constructor(msg: string, readonly codigo: string) {
    super(msg);
    this.name = new.target.name;
  }
}

/** Trava desligada: nenhuma chamada foi feita. */
export class ShopeeDesativadaError extends ShopeeErro {
  constructor(conta = '') { super(`integração Shopee desativada${conta ? ` para ${conta}` : ''}`, 'shopee_desativada'); }
}

/** Variável de ambiente ausente ou inválida (só NOMES na mensagem). */
export class ShopeeConfiguracaoError extends ShopeeErro {
  constructor(msg: string) { super(msg, 'shopee_configuracao'); }
}

/** Cadeia de tokens ausente ou recusada: alguém precisa autorizar a loja de novo. */
export class ShopeeAutorizacaoError extends ShopeeErro {
  constructor(msg: string) { super(msg, 'shopee_autorizacao'); }
}

/** Limite atingido (Shopee ou teto local). `ate` = quando tentar de novo (epoch ms), se conhecido. */
export class ShopeeLimiteError extends ShopeeErro {
  constructor(msg: string, readonly ate?: number) { super(msg, 'shopee_limite'); }
}

/** App sem permissão para a API (função não liberada no app). */
export class ShopeePermissaoError extends ShopeeErro {
  constructor(msg: string) { super(msg, 'shopee_permissao'); }
}

/** Erro HTTP/negócio não recuperável, ou indisponibilidade após retentativa. */
export class ShopeeHttpError extends ShopeeErro {
  constructor(msg: string, readonly status: number, readonly tipo?: string) { super(msg, 'shopee_http'); }
}
