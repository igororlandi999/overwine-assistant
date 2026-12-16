# Dívida técnica

## DT-01 — Ranking por produto atribui o pedido inteiro ao 1º item (ML e Amazon)

Registrada em 16/12/2026, durante a integração da Shopee. Tarefa independente;
não faz parte da integração.

**Onde está a regra**
- Backend: `vendasPorItem` em `src/services/orders.service.ts` (vira
  `periodo.porItem` em `orders-metrics.service.ts`). Comentário de cabeçalho:
  "DIVERGÊNCIA LEGADA PRESERVADA".
- Dashboard (`ml-dashboard-overwine/index.html`): `fontePorItemPeriodo` e o
  bloco de pedidos de `loadPeriodoData` (`ordsByItem`). Comentário: "o quirk do
  1o item é uma regra financeira por produto preservada de propósito".

**O que faz:** só `order_items[0]` de cada pedido entra; ele recebe o
`paid_amount` do pedido inteiro (com frete) e só a quantidade dele.

**Efeito:** em pedidos com vários produtos, o 1º produto é inflado e os demais
somem de Receita por Produto, da aba Top Vendas, da conversão por anúncio e da
Qualidade. Afeta Mercado Livre e Amazon. A Shopee não é afetada: sozinha usa o
ranking item a item (`rankingProdutosShopee`); em seleção mista fica fora
dessas telas (catálogo não integrado) e a tela avisa "sem a Shopee".

**Correção proposta:** receita por item = `unit_price × quantity` de TODOS os
itens (mesma convenção de `product-ranking.service.ts`, usado pelo chat, e do
ranking da Shopee); pedido conta uma vez por produto distinto. Os agregados são
calculados na hora a partir dos pedidos, então o histórico se corrige sem
migração. Manter `porItem` atual até o dashboard trocar de fonte (campo novo
aditivo) e dizer na tela que a soma por produto não inclui frete nem descontos
do pedido (fica abaixo do faturamento).

**Antes de mudar:** medir a parcela de pedidos multi-item por canal e mostrar
o antes/depois dos 10 maiores produtos de cada conta para aprovação.

## DT-02 — Reconstrução do catálogo do Mercado Livre falhando (Overwine)

Registrada em 16/12/2026, durante a integração da Shopee. Tarefa independente;
não faz parte da integração e não foi alterada por ela.

**Sintoma:** o dashboard mostra "Catálogo Mercado Livre desatualizado (18:29)"
(última reconstrução completa em 15/12, 18h29) e o aviso "Dashboard carregado
com falhas: catálogo não atualizou (exibindo a última cópia)".

**Evidência (logs de produção, 16/12):**
- `[items-catalog] construcao incompleta motivos=lote_falhou` (aviso) a cada
  abertura do dashboard, já no deployment anterior `dpl_F7sP57…` (`ea8f809`) e
  no atual `dpl_3icgA5…` (`99e5c88`);
- `[items-catalog] falha na reconstrucao` (erro, exceção em
  `reconstruirCatalogo`) em 14:35:51 UTC.

**Onde:** `api/items/[resource].ts` → `catalogoDaConta` → `reconstruirCatalogo`
(lotes de itens do ML). Nenhum desses arquivos mudou no PR #16.

**Efeito:** o catálogo publicado não se perde (a rota serve a cópia anterior),
mas anúncios, estoque e status ficam congelados na foto de 15/12 18h29.

**Próximo passo sugerido:** logar o motivo do lote que falha (status HTTP do
ML, item/lote, sem dados sensíveis), reproduzir em preview e conferir limites
da API de itens do ML e a validade do token da conta Overwine.
