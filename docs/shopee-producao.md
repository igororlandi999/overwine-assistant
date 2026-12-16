# Shopee em produção — checklist operacional

Integração somente leitura da loja Overwine (Além Mar) na Shopee, app
**Overwine Dashboard** (ID 256984, Seller In House System). Este roteiro só
começa depois do e-mail da Shopee aprovando o Go-Live. Cada etapa tem um
critério de "pronto"; não avance com uma etapa pendente.

Isolamento: nada aqui toca OverHub, Overwine One nem a autorização da Control
(app de outra empresa, autorizado pela loja no Seller Center).

Responsáveis: **Igor** faz tudo o que envolve segredo, aprovação ou deploy.
O Claude prepara comandos, confere respostas e compara números.

## Situação em 16/12/2026

- **Go-Live aprovado** (visto no console em 16/12, ~11h): app "Online",
  Live Partner_id 2059955, Live API Partner Key válida até 14/06/2027 12:59.
  Anotar a data de troca da chave (ver "Validade da Partner Key").
- **Homologação no sandbox v2 concluída** (loja de teste 228061534, pedidos
  fictícios), só leitura pela integração real:
  - assinatura, troca de code, renovação com rotação do refresh, dados da loja;
  - pedidos com 1 e 3 produtos, quantidades 1 a 3, desconto do vendedor
    (preço 150 → 120), cancelamento pelo vendedor;
  - escrow: os 23 campos lidos existem; `items[].discounted_price` do escrow
    é TOTAL da linha (a integração não usa esse campo, usa os totais do pedido
    e o preço unitário do detalhe);
  - repasses pendentes: a lista vem em `response.list` (corrigido no commit
    2d02915; antes ficaria vazia), paginação por `next_page.cursor`, datas
    ignoradas para pendentes, status em texto ("Aguardando o pedido ser
    concluído");
  - sincronização incremental e sem duplicidade (rodada 1: 4 pedidos,
    rodada 2: +1, 5 únicos); bruto 950, 4 vendas, 9 unidades, ticket 237,50,
    a receber 950 — iguais aos valores da API.
- **Não reproduzível no sandbox BR** (ficam para a comparação com o Seller
  Center, etapa 7): despacho exige NF-e válida na SEFAZ, então nenhum pedido
  chega a enviado/concluído; sem isso não há repasse liberado, devolução nem
  reembolso. Comissão e taxas vêm zeradas no sandbox. A ferramenta Test Order
  não aplica cupom.
- Host do sandbox v2: `openplatform.sandbox.test-stable.shopee.sg` (o host
  antigo `partner.test-stable.shopeemobile.com` recusa a chave de teste).
- Prévia local com dados reais capturados: `PREVIA_SHOPEE=true
  PREVIA_SHOPEE_FIXTURE=<captura.json> npx vite-node e2e/previa.ts`.

## Homologação com dados reais (16/12/2026)

Relatório completo (Claude Docs, privado do Igor): "Homologação da integração
Shopee — Dashboard de Vendas Overwine".

- Loja real autorizada (shop_id 1782643363) e carga de 365 dias concluída:
  84 pedidos, 67 escrows, 22 repasses liberados, 38 pendentes, nenhuma janela
  recusada. Primeiro pedido da loja: 24/06/2026; o Seller Center lista os
  mesmos 84, então a cobertura é completa.
- Conciliação com o Seller Center pedido a pedido (ação somente leitura
  `shopee-relatorio`, PR #17): número, status, unidades e valor pago iguais
  nos 84; repasses iguais centavo a centavo (R$ 1.491,35 liberados, R$ 2.629,72
  a receber); bruto R$ 6.630,09, 60 vendas, 76 unidades, ticket R$ 110,50.
- Única divergência: descontos bancados pela Shopee em nov/2026, R$ 16,74
  (dashboard R$ 87,64 × Seller Center R$ 104,38). Causa provável: pedidos pagos
  e depois cancelados, cujo escrow vem zerado. Não entra em bruto, repasses,
  líquido, tarifas nem ticket; a tela sinaliza a limitação.
- Não validados diretamente (sem relatório equivalente no Seller Center):
  comissão e taxas por linha, e o ranking por produto. Validados de forma
  indireta (líquido e itens por pedido iguais).
- Ajustes de tela no frontend (PR #11 do ml-dashboard-overwine): última venda
  só de vendas válidas; ticket médio com uma fonte e centavos nas duas abas;
  motivo visível quando os cancelamentos estão indisponíveis; ressalva nos
  descontos bancados pela Shopee.

### Validades

| Credencial | Validade | Renovação |
| --- | --- | --- |
| Access token | 4 h | automática, no primeiro uso depois de vencer |
| Refresh token | 30 dias desde a última troca | automática a cada troca do access (sincronização) |
| Autorização da loja | 1 ano (16/12/2027) | manual: reautorizar (passos 4–5); lembrete agendado para 01/12/2027 |
| Live Partner Key | 180 dias (14/06/2027) | manual: reset no console + `SHOPEE_PARTNER_KEY` + Redeploy; lembrete agendado para 01/06/2027 |

### Consumo

Medido numa loja simulada do mesmo tamanho (`e2e/medir-consumo.ts`, fora do
Git): por passo de sincronização, 38 comandos no Redis, 2 chamadas à Shopee,
menos de 1 KB gravado; ~170 KB de dados da Shopee guardados. A agenda (8 por
dia) dá ~300 comandos/dia. Com o dashboard aberto, a tela pede atualização a
cada ~2 min (poll de 60 s + idade máxima de 110 s, e o backend aceita uma a
cada 120 s por conta): 30 passos/h, até ~9.100 comandos em 8 h. O Redis
(Upstash, integração da Vercel) está no plano **Pay As You Go** (US$ 0,20 por
100 mil comandos, sem limite mensal), não no gratuito.

## Fase 2 da integração Shopee (registrada, NÃO implementada)

Fora do escopo desta integração, que é de vendas e somente leitura. Cada item
exige escopo, permissões da API e aprovação próprios:

- catálogo de anúncios (ativos, pausados, preço);
- estoque;
- anúncios e desempenho por anúncio;
- publicidade (Shopee Ads);
- visitas e conversão;
- expedição (prazos, envio, etiquetas).

Até lá, esses indicadores aparecem como "indisponível" ou "não integrado",
nunca como zero.

---

## Publicação em produção (16/12/2026, ~15h20–15h35 BRT)

- **Renovação antecipada** (`shopee-renovar`, PR #18, deploy
  `dpl_EcrmT1N98TcJWXg6Jzz5xvA5FGdA`): access novo e refresh rotacionado;
  access válido até 16/12 22:23 UTC, refresh até 15/01/2027 18:23 UTC.
  Consulta real `get_order_list` ok (15 pedidos atualizados em 24 h) e a
  sincronização seguinte concluiu todas as etapas. Logs sem tokens.
- **Frontend**: PR #11 (`6a8d314`) mesclado em `main` como `addc79a`;
  GitHub Pages publicado (build `pages build and deployment` verde).
- **Ativação**: `CONTAS_ATIVAS` passou de `degustar-ml,alemmar-amazon` para
  `degustar-ml,alemmar-amazon,alemmar-shopee` (só produção) e o backend foi
  reimplantado (`dpl_3jcR15xsWLziEH4t9J6usaJWBh33`). Selecionáveis:
  overwine-ml, degustar-ml, alemmar-amazon, alemmar-shopee. Degustar segue
  só no Mercado Livre (Amazon e Shopee da Degustar inativas).
- **Sincronização manual**: workflow `orders-sync.yml` disparado com nenhuma
  outra execução em andamento (run 49872061457); todos os jobs verdes, o de
  `alemmar-shopee` concluiu pedidos, escrow e repasses em 1 passo.
- **Dashboard oficial, dezembro/2026 (mês atual, em 16/12)**:
  Shopee sozinha 46 vendas, bruto R$ 5.131,69, 57 unidades, ticket
  R$ 111,56, 10 repasses liberados (R$ 678,88) e 36 a receber
  (R$ 2.507,80 previstos), 12 cancelamentos; consolidado Overwine
  (ML + Amazon + Shopee) R$ 116.274, 887 transações; Overwine ML
  R$ 100.677; Degustar R$ 2.597 (inalterada). Indicadores sem fonte na
  Shopee aparecem como "indisponível".
- **Pendente**: conferir a renovação automática por vencimento depois da
  execução agendada das 00:17 UTC; rotacionar `SHOPEE_ADMIN_KEY` (Igor).

## 0. Antes de começar

- [ ] E-mail de aprovação do Go-Live recebido; no console, o app mostra o
      Live Partner_id e a Live API Partner Key.
      O resultado da revisão vai para o e-mail da CONTA DE DESENVOLVEDOR da
      Shopee (caixa comercial@ da Overwine), não para o Gmail pessoal —
      conferir também o spam. O console é a fonte definitiva: o aviso
      "Application to go live is under review" some e o App Status deixa de
      ser "Developing".
- [ ] Branch `feat/shopee-leitura` revisada nos dois repositórios
      (backend e dashboard), testes verdes (`npm test` e `node --test tests/*.mjs`).
- [ ] Ponto de rollback anotado: backend `ea8f809`, dashboard `99f1c95`
      (main antes da Shopee) e o ID do deployment de produção atual na Vercel.

## 1. Credenciais na Vercel (Igor)

Projeto `overwine-assistant`, ambiente **Production** (e Preview, se for
homologar lá primeiro). Copie direto do console da Shopee para a Vercel — nunca
por chat, e-mail, commit ou arquivo.

| variável | valor | segredo? |
|---|---|---|
| `SHOPEE_PARTNER_ID` | Live Partner_id | não |
| `SHOPEE_PARTNER_KEY` | Live API Partner Key | **sim** (marcar Sensitive) |
| `SHOPEE_REDIRECT_URL` | `https://overwine-assistant.vercel.app/api/auth/shopee-callback` | não |
| `SHOPEE_ADMIN_KEY` | `openssl rand -hex 32`, gerado na sua máquina | **sim** |
| `SHOPEE_ALEMMAR_SHOP_ID` | shop_id da loja Overwine (Seller Center) | não |
| `SHOPEE_ALEMMAR_ENABLED` | **não criar ainda** | — |
| `SHOPEE_HOST` | não criar (padrão `partner.shopeemobile.com`) | — |

- [ ] `SHOPEE_ADMIN_KEY` diferente da `ADMIN_KEY` (a integração recusa igual).
- [ ] `CONTAS_ATIVAS` **inalterada** (sem `alemmar-shopee`).

## 2. Deploy controlado do backend, integração DESLIGADA (Igor)

- [ ] Merge da branch do backend em `main` (ou deploy de Preview primeiro).
- [ ] Deploy concluído. Com a trava ausente, verificar que nada mudou:
  - `GET /api/orders/contas` → `alemmar-shopee` com `selecionavel: false`.
  - `POST /api/auth/shopee-iniciar` → **503** "Integração Shopee desativada".
  - Dashboard publicado (ainda o antigo) igual: Overwine ML, Degustar e
    Amazon com os mesmos números de antes.
- [ ] Workflow "Atualizar snapshot de pedidos": a entrada `alemmar-shopee`
      aparece como **pulada** (400 `conta_inativa`), sem vermelho.

## 3. Ligar só a trava, sem ativar a conta (Igor)

- [ ] Vercel: `SHOPEE_ALEMMAR_ENABLED=true`. **Atenção: variável nova ou
      alterada na Vercel só vale para deployments NOVOS** — fazer Redeploy do
      deployment de produção.
- [ ] Conferir: `POST /api/auth/shopee-status {"conta":"alemmar-shopee"}`
      (sessão + `X-Admin-Key: $SHOPEE_ADMIN_KEY`) responde 200, `ativa: null`,
      `credenciais.completas: true`.
- [ ] A conta continua fora do dashboard (não está em `CONTAS_ATIVAS`).

## Como as ações administrativas são feitas (sem arquivo de segredos)

Todas as ações da Shopee (`shopee-status`, `shopee-iniciar`, `shopee-confirmar`,
`shopee-sincronizar`) exigem uma **sessão do dashboard** + `X-Admin-Key:
$SHOPEE_ADMIN_KEY`. Nenhuma usa a `ADMIN_KEY` geral.

Por desenho (teste "o CORS não libera X-Admin-Key para navegador nenhum"), a
aba do dashboard no GitHub Pages NÃO pode enviar chave administrativa ao
backend. Por isso as chamadas saem de uma aba na **própria origem do backend**
(`https://overwine-assistant.vercel.app`), onde não há CORS:

1. O Claude abre no Chrome uma página do backend (por exemplo
   `/api/auth/session`) e cria nela um painel temporário com dois campos de
   senha: senha do dashboard e `SHOPEE_ADMIN_KEY`.
2. Igor digita os dois. O painel faz o login normal (`/api/auth/login`, sessão
   comum de 12 h) e guarda sessão e chave só na memória da página — somem ao
   recarregar ou fechar a aba. O Claude não lê nem devolve nenhum dos dois:
   só os resultados (link, estado sem tokens, contagens).
3. Ao final, o painel faz `logout` e a sessão é destruída no servidor.

## 4. Autorização da loja (Igor, com o Claude acompanhando)

O link vale **5 minutos** (timestamp do sign); o `code` devolvido vale 10
minutos e só uma vez.

- [ ] `POST /api/auth/shopee-iniciar {"conta":"alemmar-shopee"}` → `url`.
- [ ] Abrir o link logado no Seller Center da Overwine, escolher a validade
      da autorização (sugestão: 365 dias) e autorizar. Isso **não** altera a
      autorização da Control (é outro app).
- [ ] A página de retorno diz "Autorização recebida" com o nome da loja.
      Se disser "Loja não permitida", o `SHOPEE_ALEMMAR_SHOP_ID` não confere —
      nada foi gravado.

## 5. Confirmação da conta autorizada

- [ ] `shopee-status` → `pendente.loja`: shop_id igual ao da Overwine,
      região `BR`, nome da loja correto.
- [ ] `POST /api/auth/shopee-confirmar {"conta":"alemmar-shopee","id":"<pendente.id>","shop_id":"<shop_id>"}`
      — da **mesma sessão** que iniciou.
- [ ] `shopee-status` → `ativa` preenchida, `reautorizacaoNecessaria: false`,
      `autorizacaoDaLojaExpiraEm` anotada (a loja precisa reautorizar antes dela).

## 6. Carga histórica inicial (conta ainda inativa)

`POST /api/auth/shopee-sincronizar {"conta":"alemmar-shopee"}` (sessão +
`X-Admin-Key: $SHOPEE_ADMIN_KEY`, pelo painel na origem do backend), repetido até
`concluido: true`. Alternativa equivalente com a ADMIN_KEY geral:
`POST /api/admin/orders-sync {"conta":"alemmar-shopee","preparacao":true}`. Cada passo lê
até 20 s; o limite é 20 chamadas administrativas da Shopee / 10 min por IP (orders-sync: 10 / 10 min).

- [ ] Pedidos: janelas de 15 dias por `update_time`, 365 dias para trás.
- [ ] Escrow (composição financeira): até 15 pedidos por passo.
- [ ] Repasses: liberados em janelas de 14 dias + lista de pendentes.
- [ ] `{"acao":"estado"}` ao final: `historico.janelasRecusadas` — se for
      maior que zero, a Shopee não serviu parte do histórico; anotar
      `historico.primeiraJanelaAceita` (é a data a partir da qual há dados).
- [ ] `ultimoPasso.ok: true`, sem etapa `sem_permissao` ou `erro`. Se a etapa
      `repasses` falhar na primeira chamada real, parar aqui: o método/formato
      do `get_income_detail` precisa de ajuste (o restante segue funcionando).

Sobre os 365 dias: a documentação oficial de `get_order_list` limita **cada
consulta** a 15 dias e não declara limite de quanto tempo para trás. A carga
de 365 dias respeita os 15 dias por consulta; se a Shopee recusar janelas
antigas, a carga pula essas janelas (só as com mais de 30 dias), registra e
termina, sem travar.

## 7. Comparação financeira com o Seller Center

Para dois meses fechados (ex.: novembro) e o mês corrente:

- [ ] **Pedidos**: quantidade por status (Concluído, Enviado, Cancelado, Não
      pago) igual à de Minhas Vendas.
- [ ] **Faturamento bruto**: comparar o card com o "Vendas" do Seller Center
      (Central de dados). A regra atual é preço com desconto do vendedor ×
      quantidade, sem frete e sem cupons. Se o Seller Center usar outra base,
      decidir aqui a regra definitiva antes de ativar.
- [ ] **Líquido confirmado**: soma por pedido igual a "Minha Renda →
      Liberado" do mesmo período de pedidos.
- [ ] **A receber**: igual a "Minha Renda → A liberar/Pendente".
- [ ] **Comissão e taxa de serviço**: 3 pedidos conferidos um a um no
      detalhe de renda do pedido.
- [ ] Divergências anotadas com o pedido exemplo; nada é ajustado "na mão".

## 8. Validação dos pedidos

- [ ] 10 pedidos aleatórios: status, data, itens, SKU, quantidade e valores
      iguais ao Seller Center.
- [ ] Nenhum pedido duplicado (`totalRegistros` = pedidos distintos).
- [ ] Nenhum dado pessoal do comprador gravado (só `order_sn`, itens e valores).

## 9. Testes de regressão

- [ ] Overwine ML, Degustar ML e Além Mar Amazon: faturamento, pedidos,
      unidades e líquido do mês iguais aos anotados no passo 0.
- [ ] Consolidado Overwine ML + Amazon igual ao anterior.
- [ ] Proxy do ML continua recusando `alemmar-shopee` (400).

## 10. Ativação controlada da Shopee (Igor)

- [ ] Vercel: acrescentar `,alemmar-shopee` ao valor atual de
      `CONTAS_ATIVAS`, sem remover nenhuma conta + **Redeploy**.
- [ ] `/api/orders/contas` → `alemmar-shopee` selecionável.
- [ ] A partir daqui a reconciliação agendada (a cada 3 h) inclui a Shopee e
      mantém o refresh token vivo (vale 30 dias).

## 11. Publicação do frontend (Igor)

- [ ] Merge da branch do dashboard em `main` (GitHub Pages).
- [ ] No dashboard publicado: Marketplace → Shopee mostra bruto, líquido
      confirmado / a receber, tarifas, pedidos, Top Vendas e Receita por
      Produto; catálogo, estoque e visitas como "indisponível".
- [ ] Consolidado ML + Shopee: bruto = soma; líquido só como subtotal.

## 12. Monitoramento após publicação (primeiros 7 dias)

- [ ] Indicador do topo sem "autorização da loja precisa ser refeita".
- [ ] Workflow de reconciliação verde para `alemmar-shopee`; vermelho com 502
      `autorizacao_invalida` = reautorizar (passos 4–5).
- [ ] `shopee-status` diário: `refreshValidoAte` sempre no futuro.
- [ ] Console da Shopee → API Calls Statistics: volume compatível (dezenas a
      poucas centenas de chamadas por dia).
- [ ] Lembrete na agenda 15 dias antes de `autorizacaoDaLojaExpiraEm`.
- [ ] **Partner Key vale 180 dias** a partir da geração e NÃO é renovada
      automaticamente: vencida, as chamadas são bloqueadas. Lembrete na agenda
      15 dias antes; o reset é feito por Igor no Console (App List → Overwine
      Dashboard). Na troca, a chave antiga pode continuar valendo por até 72 h:
      atualizar `SHOPEE_PARTNER_KEY` na Vercel + Redeploy dentro desse prazo.
      O reset não exige nova autorização da loja.

## 13. Rollback

Do mais leve ao mais completo. **Toda mudança de variável na Vercel exige
Redeploy para valer.**

1. **Esconder a Shopee do dashboard**: tirar `alemmar-shopee` de
   `CONTAS_ATIVAS` + Redeploy. Verificar: `/api/orders/contas` →
   `selecionavel: false`; o seletor deixa de oferecer a Shopee.
2. **Desligar a integração**: remover `SHOPEE_ALEMMAR_ENABLED` (ou qualquer
   valor diferente de `true`) + Redeploy. Verificar: `shopee-iniciar` → 503 e
   `orders-sync` com a conta → 400 `conta_inativa`. Nenhuma chamada sai para
   a Shopee (a trava é conferida antes de qualquer token).
3. **Voltar o código**: Vercel → Instant Rollback para o deployment anterior
   ao merge, ou revert do merge para `ea8f809`; GitHub Pages: revert para
   `99f1c95`.
4. **Revogar a autorização** (só se necessário): Seller Center → Apps
   autorizados → Overwine Dashboard → cancelar. Não afeta a Control.

Os dados já lidos ficam no Redis com prefixo `c:alemmar-shopee:` e não são
lidos por nenhuma outra conta; podem ficar ou ser apagados depois, com
aprovação.
