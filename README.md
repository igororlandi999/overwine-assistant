# overwine-assistant

Backend da Overwine: camada de serviços entre o Mercado Livre e os consumidores
(dashboard, assistente e futuras integrações). Nenhuma credencial do ML sai
deste backend — o navegador nunca recebe tokens.

A regra que organiza o projeto: **quem lê, lê snapshot; quem escreve snapshot,
fala com o Mercado Livre.** As rotas de leitura nunca chamam a API do ML, e por
isso abrem rápido, não estouram rate limit e servem o mesmo número para todos os
consumidores.

## Endpoints (10 funções Vercel)

### Leitura — só sessão, nunca chamam o Mercado Livre

| Rota | Método | Função |
|---|---|---|
| `/api/orders/status?alvo=ativos\|cancelados` | GET | cobertura do snapshot de pedidos |
| `/api/orders/list?alvo=&cursor=&pageSize=` | GET | pedidos paginados por cursor |
| `/api/orders/metrics?dias=\|from=&to=` | GET | agregados do período (sem pedido bruto) |
| `/api/orders/margin?dias=\|from=&to=` | GET | margem do período, total e por SKU |
| `/api/orders/logistics` | GET | mapa envio → tipo de logística, agrupado |
| `/api/items/inventory?dias=&modo=&escopo=` | GET | estoque próprio × Full, deduplicado |

`margin` existe para que só haja UMA resposta para "qual foi a margem": o
dashboard tinha uma segunda conta que ignorava frete, embalagem e kits e
reportava ~6 pontos percentuais a mais. Não inclui publicidade — o corpo declara
`antesDePublicidade: true` e o consumidor subtrai por cima.

`inventory` expõe o `inventory.service`: dedup de saldo físico entre o anúncio
próprio e o espelho Full, classificação por velocidade de venda (ruptura,
alerta, ok, excesso, sem venda). Modo padrão `seguro` (saldo negativo
normalizado); `modo=legado` reproduz o dashboard antigo.

Atenção ao período: **em `inventory`, `dias=N` são N dias civis terminando
hoje**, e não os N+1 de `metrics` e `margin`. As rotas de vendas mantêm a
paridade com o dashboard legado; estoque não tem esse legado e usa a mesma
janela que o assistente, para que a mesma pergunta não receba duas velocidades
diferentes. A resposta declara `periodo.dias`.

### Auto-refresh do dashboard — sessão, escreve snapshot

| Rota | Método | Função |
|---|---|---|
| `/api/orders/refresh` | POST | um passo rápido (ou profundo), se o snapshot estiver velho |

Existe porque as duas fontes de atualização falharam ao mesmo tempo: o
agendador do GitHub Actions **descarta a maioria dos ticks** (4 a 5 execuções
por dia contra 24 esperadas, em setembro/2026) e a notificação do ML **chega
mas é recusada** — o segredo da URL registrada no painel não bate com
`ML_WEBHOOK_SECRET` (ver `tempoReal.ultimoMotivoRejeicao: 'segredo_invalido'`).
A aba aberta é o único componente vivo em todos os cenários, então virou o
**piso de confiabilidade** — e o piso precisa bastar sozinho.

Autorização é a **sessão normal do dashboard**; `ADMIN_KEY` nunca vai ao
navegador, e o navegador nunca fala com o Mercado Livre.

**A idade é medida por `lastSyncAt` (quando CHECAMOS), não por `updatedAt`
(quando MUDOU).** `updatedAt` só avança quando uma versão é publicada, então num
dia sem vendas ele fica parado para sempre — usá-lo como gatilho faria o
dashboard pedir sincronização eternamente, para nunca achar nada. O dashboard
mede a idade por `idadeCheckSegundos`, calculada **com o relógio do servidor**:
o relógio do PC do operador não decide nada.

Dois passos, com papéis diferentes:

- **rápido** (`orders-recent-sync.service`, o comum): lê **uma** página do ML
  (os 50 pedidos mais recentes) e compara com a assinatura SHA-256 da última
  página vista (`orders:sync:head`, válida para uma `versao`). Igual → nada
  mudou, nenhum chunk lido. Diferente → aplica só o que mudou, pedido a pedido,
  com o mesmo `upsertPedido` do webhook (1 chunk lido, 1 escrito), e publica.
  Uma checagem sem venda custa 1 chamada ao ML; uma venda custa 1 chamada mais o
  upsert daquela venda — trabalho proporcional ao pedido novo;
- **profundo** (`runSyncStep` incremental): 5 páginas, revisita os 250
  conhecidos mais recentes, captura mudança de status fora da primeira página.
  Roda a cada `ORDERS_REFRESH_REVISAO_S` (10 min), ou sempre que há um passo
  parcial pendente para terminar. É o que dispensa o GitHub Actions como fonte
  de consistência. Com um pedido novo ele não cabe em 5 páginas e termina
  `parcial`; a chamada seguinte o termina. Antes desta fase esse era o **único**
  passo do auto-refresh — 5 chamadas por checagem, e duas checagens para uma
  venda aparecer.

Duas travas, com papéis distintos:

- **cooldown global** (`ORDERS_REFRESH_COOLDOWN_S`, 15 s; 120 s após um 429 do
  ML): dez abas abertas produzem **uma** sincronização. As outras nove recebem
  `cooldown` e não tocam no ML;
- **o mesmo lock** de `orders-sync` e do dreno de notificações: impede
  concorrência real de escrita. Os dois passos o adquirem por conta própria e
  devolvem `sync_em_andamento` sem publicar nada.

A resposta carrega `versao`, `modo`, `publicou`, `chamadasML` e `duracaoMs`.
Quando `publicou` é true, o dashboard **recarrega no ato** em vez de esperar a
próxima rodada do poll. Nunca reconstrói o histórico; sem manifesto base
responde `sem_snapshot` e deixa a carga inicial para o endpoint admin. Erro do
ML devolve `200 { ok: false }` — o snapshot anterior continua válido e servido.

Latência esperada com uma aba visível: poll de 15 s, checagem no ML a cada
~30 s, recarga imediata ao publicar — **uma venda aparece em ~15 s na média e
~35 s no pior caso**. Custo: ~120 chamadas ao ML por hora enquanto houver aba
aberta (uma por checagem), mais ~30/h da revisão profunda.

Diferente da callback do ML, esta rota **aguarda** o passo em vez de agendar em
segundo plano: aqui não há orçamento de 500 ms, quem chama é o poll, e em troca
de alguns segundos a resposta carrega o resultado real e o trabalho não depende
de o runtime honrar `waitUntil`.

### Leitura com reconstrução

| Rota | Método | Função |
|---|---|---|
| `/api/items/catalog` | GET | catálogo de anúncios (snapshot) |
| `/api/items/catalog?refresh=1` | GET | reconstrução explícita, com cooldown e lock |

Um catálogo incompleto **nunca** é publicado nem devolvido: se a reconstrução
falha, serve o snapshot completo anterior com `source: 'fallback_stale'`.

### Escrita de snapshot — `X-Admin-Key`, chamam o Mercado Livre

| Rota | Método | Função |
|---|---|---|
| `/api/admin/orders-sync` | POST | um passo retomável do snapshot de pedidos |
| `/api/admin/orders-sync` `{"acao":"drenar"}` | POST | drena a fila de notificações |
| `/api/admin/shipping-sync` | POST | resolve logística e frete real por envio |
| `/api/admin/seed` | POST | semeia a cadeia de tokens (`SEED_ENABLED=false` bloqueia) |

Os passos de sincronização são **retomáveis**: processam um lote por invocação e
devolvem o ponto de retomada. Quem os chama de hora em hora é o GitHub Actions
(`.github/workflows/orders-sync.yml`), não o Vercel Cron — o projeto fica no
plano gratuito de propósito.

### Notificações do Mercado Livre — sem sessão, segredo na URL

| Rota | Método | Função |
|---|---|---|
| `/api/notifications/ml?k=<segredo>` | POST | callback de notificações do ML |

### Sessão, proxy e diagnóstico

| Rota | Método | Auth | Função |
|---|---|---|---|
| `/api/health` | GET | — (detalhe com `X-Admin-Key`) | `{ ok: true }` |
| `/api/auth/login` | POST | senha (+ `persistent`) | cria sessão opaca `sess_...` (12h deslizante, máx 24h; com `persistent: true`, 30 dias deslizantes, máx 90) |
| `/api/auth/logout` | POST | Bearer sess | destrói a sessão |
| `/api/auth/session` | GET | Bearer sess | valida e renova a sessão |
| `/api/chat` | POST | Bearer sess | assistente de vendas |
| `/api/ml/<op>` | GET/POST/DELETE | Bearer sess | proxy com allowlist (19 operações) |

## Pedidos em tempo real

**A varredura de hora em hora deixou de ser o caminho de atualização e virou
reconciliação.** O caminho normal agora é:

```
venda no Mercado Livre
  → notificação (tópico orders_v2) em POST /api/notifications/ml
  → validação + fila no Redis, com HTTP 200 em poucas dezenas de ms
  → dreno: GET /orders/{id} com o token do backend
  → toSlim → upsert de UM pedido → manifesto novo
  → o dashboard vê a versão nova no próximo poll
```

Latência ponta a ponta: **poucos segundos no backend**, mais o poll de 45 s do
dashboard. Antes eram até 60 minutos de cron mais até 30 minutos de refresh.

### O upsert é incremental de verdade

O manifesto lista as chaves dos chunks explicitamente, então a versão nova
**reusa as chaves dos chunks que não mudaram** e aponta para uma chave nova só
no chunk tocado. Uma venda custa 1 GET + 1 SET, não a reescrita dos ~8 chunks
do histórico.

O preço disso é que os chunks deixam de ter tamanho uniforme. Por isso o
manifesto passou a declarar `chunkCounts`, e a paginação anda pelos tamanhos
reais em vez de derivar a posição de `chunkSize`. Manifesto antigo, sem o campo,
continua sendo lido pela conta antiga.

### O orçamento de 500 ms é inviolável

Nada no caminho da resposta é **aguardado**: nem chamada ao ML, nem leitura de
chunk, nem publicação de manifesto. O dreno começa e a resposta sai sem esperar
por ele.

Quem mantém a instância viva é o `waitUntil` de **`@vercel/functions`** — o
mecanismo público da plataforma. Uma versão anterior lia o contexto de
requisição direto de `Symbol.for('@vercel/request-context')`; era API interna,
e uma mudança de formato ali derrubaria o tempo real em silêncio, porque o ACK
continuaria respondendo 200.

`waitUntil` devolve `void` e não informa se a extensão foi aceita, e o pacote
não exporta `getContext` — então não existe sonda de capacidade honesta. Em vez
de fingir uma, medimos o resultado: `tempoReal.ultimoDrenoPedidoEm` (quando a
rota pediu) contra `tempoReal.ultimoDrenoEm` (quando o dreno terminou). O
primeiro avançando, o segundo não, e `pendentes` acima de zero significa
trabalho de fundo que não está sobrevivendo à resposta.

### Janela de perda conhecida: LPOP não é lease

A fila usa LPOP. O evento sai dela atomicamente e passa a existir só na memória
da função. **Se a função morrer entre o LPOP e a conclusão, aquele evento
some.** É escolha consciente, e custa o seguinte:

- **o que se perde**: nada de dado — o evento carrega só um id. Perde-se a
  atualização *rápida* daquele pedido;
- **quando**: instância congelada antes de o trabalho terminar, maxDuration
  estourado, falta de memória, troca de deploy no meio do voo. A janela é de
  ~300 ms a 1 s por lote;
- **pior caso de latência**: até a próxima reconciliação publicar — cron de hora
  em hora, mais o atraso do agendador do GitHub Actions, mais a execução, mais
  os 45 s do poll. Na prática **60 a 90 minutos**, e só para o pedido que caiu
  na janela;
- **cobertura**: a reconciliação recupera tanto pedido novo quanto mudança de
  status perdida. Há teste para os dois — a documentação não fica sozinha.

**Vale uma fila com lease no futuro?** A correção clássica é LMOVE para uma
lista `processing` com LREM na conclusão e um varredor devolvendo o que passou
do prazo, ou Redis Streams com consumer group. Qualquer uma exige métodos novos
na interface `Cache`, um gatilho novo para varrer leases vencidos e uma decisão
de prazo. É infraestrutura de fila de verdade para proteger uma janela de
sub-segundo cujo pior caso a reconciliação já cobre — não agora. O gatilho para
revisitar é medido: pedidos aparecendo só na reconciliação de forma recorrente,
ou um teto de latência exigido mesmo em falha.

### Idempotência

O evento carrega **só o id do pedido**. O estado vem sempre de uma busca nova em
`GET /orders/{id}`. Daí saem as duas garantias: o mesmo evento duas vezes não
duplica nada (na segunda o pedido está idêntico e nem publicamos versão nova), e
um evento fora de ordem não regride estado, porque o conteúdo do evento nunca é
aplicado. A deduplicação por `_id` da notificação é economia de chamada, não a
garantia de correção.

O upsert segura o **mesmo lock** da sincronização periódica. Um dreno que não
pega o lock de primeira espera até 1,2 s (3 tentativas) antes de desistir: duas
vendas no mesmo segundo geram dois drenos, e sem essa espera o evento da segunda
cairia no job de hora em hora. A espera é gratuita porque o dreno roda em
segundo plano — o ACK já foi dado e o orçamento de 500 ms não vale ali. Ela não
tenta vencer uma reconciliação, que segura o lock por muito mais tempo; nesse
caso o evento fica na fila mesmo, e não é erro.

### Reconciliação continua existindo

O workflow de hora em hora não mudou de papel — mudou de nome. Ele recupera
notificação que nunca chegou, mudança de status fora da janela de eventos e
qualquer inconsistência; e republica o snapshot em chunks uniformes. Um job novo
(`notificacoes`) drena a fila ao final, para o caso de o dreno em tempo real ter
esbarrado no lock ou falhado.

### O que precisa ser configurado no painel do Mercado Livre

Nada disso funciona só com o deploy. É preciso, em
`https://developers.mercadolivre.com.br` → sua aplicação → **Notificações**:

1. **URL de callback**, com o segredo **no path** — o campo do painel recusa
   query string ("O endereço deve ser válido"):
   `https://overwine-assistant.vercel.app/api/notifications/ml/<ML_WEBHOOK_SECRET>`
   (um rewrite em `vercel.json` a transforma em `?k=`, sem função nova; a
   forma `?k=` continua aceita para testes)
2. **Tópico**: marque **somente `orders_v2`**. Ele cobre o ciclo inteiro —
   criação, pagamento, cancelamento, reembolso. `created_orders` é aceito pelo
   backend por compatibilidade, mas nada depende dele: só dispara na criação, e
   marcá-lo sozinho faria a mudança de status parar de chegar.
3. **Variável** `ML_WEBHOOK_SECRET` no projeto Vercel, com o mesmo valor que
   está na URL, mínimo de 16 caracteres.

O ML **não assina** as notificações: não há HMAC, header de assinatura nem lista
de IPs publicada. O segredo na URL é o único mecanismo disponível, e por isso a
URL registrada no painel é uma credencial.

Sobre ele vêm mais três camadas, nenhuma com fonte de verdade nova:

- **`user_id`** conferido contra `ML_USER_ID`;
- **`application_id`** conferido contra `ML_CLIENT_ID` — no Mercado Livre o
  `application_id` da notificação **é** o `client_id` da aplicação, então não há
  variável nova nem valor duplicado;
- o endpoint **nunca acredita no corpo**: do payload só atravessam o id do
  pedido e o `sent` (usado apenas para medir latência). O estado vem sempre de
  um `GET /orders/{id}` novo.

Os dois primeiros usam a mesma regra defensiva: campo **ausente** não reprova (o
corpo do ML varia por tópico e por versão), campo **presente e divergente**
reprova. Nunca degradam para "aceita qualquer coisa": o `resource` ainda precisa
casar com `/orders/{dígitos}` e o segredo da URL já foi conferido antes.

Sem `ML_WEBHOOK_SECRET` o endpoint responde `503 notificacoes_desabilitadas` e
**nada mais muda** — a reconciliação de hora em hora continua sendo a fonte de
atualização, exatamente como antes.

### Observabilidade

`GET /api/orders/status?alvo=ativos` devolve, além do que já devolvia:

- `idadeSegundos` — idade do snapshot publicado;
- `sincronizacao` — telemetria unificada da sincronização (falhas, conclusões).

O bloco `tempoReal` abaixo é **diagnóstico** e só vem com
`GET /api/orders/status?alvo=ativos&diagnostico=1` (10/2026): ele custa 3
comandos Redis por conta e o poll de 60 s do dashboard não o usa. Sem o
parâmetro, o status é um único MGET (manifesto + status + telemetria).

- `tempoReal.habilitado` — se as notificações estão configuradas;
- `tempoReal.ultimaNotificacaoEm` / `ultimaNotificacaoPedido` / `ultimaNotificacaoTopico`;
- `tempoReal.ultimoPedidoAtualizadoId` / `ultimoPedidoAtualizadoEm` / `ultimaAcao`;
- `tempoReal.ultimaNotificacaoSent` — o `sent` do ML, para medir latência;
- `tempoReal.ultimoAckMs` — milissegundos do caminho da resposta. O ML exige
  HTTP 200 em menos de 500 ms; é aqui que se confere o orçamento;
- `tempoReal.ultimoDrenoPedidoEm` — quando a rota pediu o dreno de fundo.
  Compare com `ultimoDrenoEm`: divergência persistente com `pendentes > 0`
  significa que o trabalho de fundo não sobrevive à resposta;
- `tempoReal.ultimaVersaoPublicada` — versão publicada pelo último upsert;
- `tempoReal.ultimaLatenciaTotalMs` — do `sent` do ML até a publicação;
- `tempoReal.pendentes` — eventos na fila (persistentemente > 0 é problema);
- `tempoReal.rejeitadas` / `ultimoMotivoRejeicao` / `ultimaRejeicaoEm` — uma
  recusa é invisível do lado do ML, que recebe 200 e considera a entrega boa.
  **`ultimoMotivoRejeicao: 'application_id_divergente'` com `recebidas: 0` é o
  sintoma de `ML_CLIENT_ID` errado**, e é a primeira coisa a conferir se o
  tempo real não der sinal de vida;
- `tempoReal.falhas` / `ultimoErro` / `ultimoErroEm`;
- `lastSyncAt` / `lastResult` — de **qualquer** passo que checou o ML
  (reconciliação, auto-refresh rápido ou profundo); `ultimaRevisaoEm` é só da
  revisão profunda;
- `agora` (relógio do servidor) e `idadeCheckSegundos` — a idade do último
  check, já calculada do lado de cá;
- `sincronizacao` — telemetria **unificada** de todos os caminhos, para
  responder "por que a tela parou?" em uma leitura: `ultimoSyncTentadoEm`,
  `ultimoSyncConcluidoEm`, `ultimaOrigem` (`dashboard_refresh`,
  `reconciliation`, `webhook`), `ultimoModo` (`rapido`, `incremental`, `full`,
  `dreno`), `ultimaDuracaoMs`, `ultimasChamadasML`, `ultimosPedidosNovos`,
  `ultimoPedidoNovoEm`, `ultimaVersaoPublicada` / `Em` / `Origem`,
  `ultimaFalhaEm` / `Motivo` / `Origem`, contadores e `lockOcupado` /
  `cooldown` com a última ocorrência. Best-effort, como os blobs de tempo real.

**Diagnóstico em 30 segundos** (`GET /api/orders/status?alvo=ativos`):

| Sintoma | Causa |
|---|---|
| `idadeCheckSegundos` cresce sem parar, `sincronizacao.ultimoSyncTentadoEm` parado | nenhuma aba visível está sondando (poll parado, aba em segundo plano) |
| `ultimoSyncTentadoEm` avança, `ultimoSyncConcluidoEm` não, `ultimaFalhaMotivo` preenchido | o Mercado Livre está falhando (429, 5xx, timeout) |
| `lockOcupado` subindo | reconciliação ou dreno segurando o lock; normal por alguns segundos |
| `tempoReal.ultimoMotivoRejeicao: 'segredo_invalido'` com `recebidas: 0` | a URL de callback no painel do ML não bate com `ML_WEBHOOK_SECRET` |
| `updatedAt` parado mas `idadeCheckSegundos` baixo | não houve venda — o mecanismo está saudável |

`updatedAt` só avança quando uma versão é publicada. Um `updatedAt` de horas
atrás pode significar "nada vendeu" ou "a atualização parou" — quem separa os
dois é `lastSyncAt` (a reconciliação rodou) junto de `tempoReal`.

## Contas (empresa × canal) — etapa 0 do plano multi-conta

O backend passou a ter a noção de **conta** (`src/config/contas.json`,
`src/config/contas.ts`), sem mudar o comportamento de nada que existe:

- a conta **legada** é `overwine-ml` (Overwine no Mercado Livre). É a única
  ativa e a única com **prefixo vazio** no Redis: snapshot, catálogo, mapa de
  envios, fila, locks, cooldown, telemetria e tokens continuam nas chaves e
  nos formatos de sempre — nenhuma migração;
- toda conta nova (`degustar-ml`, `alemmar-amazon`, …) está declarada
  **inativa** e recebe um prefixo próprio (`c:<id>:`) aplicado por
  `cacheDaConta` (`src/lib/cache/conta-cache.ts`) a **toda** a interface
  `Cache` — inclusive `setNX`, o compare-and-delete atômico, `incr` e a fila;
- **rotas de leitura** (`orders/*`, `items/*`) aceitam `contas=a,b` — uma
  conta, ou várias consolidadas (etapa 4, abaixo);
  **ações** (`orders/refresh`, `admin/*`, `ml/<op>`) aceitam `conta=a`, uma só;
- **ausente = legada.** É a compatibilidade da transição para os consumidores
  atuais (dashboard, GitHub Actions, scripts), e é explícita no código;
- **presente e inválida = 400** (`conta_invalida`, `conta_inativa`,
  `conta_nao_habilitada`, `conta_unica`). Nunca cai na legada em silêncio;
- `MULTI_CONTA_ENABLED` (padrão `false`): desligada, só a legada é aceita.
  O código multi-conta vai para produção desligado.

Sessão do dashboard e rate limit **não** são por conta: são do backend.

`OrderSlim` ganhou `conta`/`canal` **opcionais**; `toSlim` não os grava, então
os snapshots publicados continuam idênticos. `chaveDoPedido()` é a identidade
composta (`conta:id`) que a consolidação usará — o id externo fica intacto.

**Recuperação**: código — reverter o commit da etapa 0; dados — nada a
reverter, porque a conta legada não teve nenhuma chave renomeada ou
reformatada. A prova fica no repositório: `tests/legado-golden.test.ts`
refaz um roteiro completo (leituras, sincronização, webhook, refresh,
catálogo, inventário) com base sintética, ML simulado e relógio congelado, e
exige igualdade com `tests/fixtures/legado-golden.json`, gerada pelo código
anterior à etapa 0 (`5e76642`). Regerar só com `GOLDEN_UPDATE=1`, e só quando
uma mudança de comportamento for intencional e revisada.

### Etapa 1 — Mercado Livre da Degustar

A Degustar (`degustar-ml`) está declarada no registro e **desativada**. Nada
dela existe para as rotas até duas variáveis de produção serem definidas:

| variável | valor | efeito |
|---|---|---|
| `ML_DEGUSTAR_USER_ID` | `user_id` do vendedor Degustar no Mercado Livre | credencial de identidade da conta (sem ela: `conta_sem_credencial`) |
| `CONTAS_ATIVAS` | `degustar-ml` | liga a conta neste ambiente (sem ela: `conta_inativa`) |
| `MULTI_CONTA_ENABLED` | `true` | permite contas além da legada (sem ela: `conta_nao_habilitada`) |

O que a etapa 1 garante, com testes de duas contas simuladas
(`tests/degustar.test.ts`):

- **tokens por conta**: a cadeia `ml:*` vive no prefixo `c:degustar-ml:`;
  renovação simultânea das duas contas produz tokens de vendedores diferentes;
- **nenhuma chamada da Degustar usa o seller ou o token da Overwine**: o proxy
  (`runOp` recebe o vendedor da conta), o catálogo, os pedidos, os envios e a
  sincronização montam o path com o `user_id` da conta e usam o cache dela;
- **webhook roteado pelo `user_id`**: fila, dedup, lock, dreno e snapshot da
  conta correspondente; vendedor sem conta ativa continua recusado
  (`user_id_divergente`), com a recusa registrada no espaço legado;
- **refresh e reconciliação por conta**: a Degustar tem lock, cooldown e
  telemetria próprios; a frequência da Overwine não muda. O workflow do GitHub
  Actions ganhou uma entrada por conta e **pula** (`notice`) a Degustar
  enquanto o backend responder `conta_inativa`;
- **semeadura confere o vendedor**: `POST /api/admin/seed` com
  `{ "code": …, "conta": "degustar-ml" }` recusa (e não grava nada) se o
  `user_id` devolvido pelo Mercado Livre não for o da conta; com refresh token,
  uma cadeia errada é desfeita e a anterior restaurada;
- **assistente**: ainda mono-conta; `contas`/`conta` diferente de
  `overwine-ml` responde `400 assistente_mono_conta`.

**Como conectar a Degustar (sem segredo neste README nem em chat):**

A ordem é: identidade → publicar → semear tokens → carregar histórico →
**só então** ligar a conta. Semeadura e carga são rotas de **preparação**
(`x-admin-key`) e aceitam a conta ainda inativa; dashboard, refresh, proxy e
webhook só a enxergam depois de `CONTAS_ATIVAS`. Ninguém vê uma conta vazia.

0. **Seller ID da Degustar** (público, sem token): com o apelido (nickname)
   da loja no Mercado Livre,
   `GET https://api.mercadolibre.com/sites/MLB/search?nickname=<APELIDO>&limit=1`
   devolve `results[0].seller.id`. Conferência dupla: o `seed` (passo 3)
   devolve `user_id_validado`, que tem de ser o mesmo número — se o Leandro
   autorizar com outra conta, o seed recusa e nada é gravado.
1. **Variáveis na Vercel** (projeto `overwine-assistant`, Production; painel
   ou `vercel env add ML_DEGUSTAR_USER_ID production --sensitive`):
   `ML_DEGUSTAR_USER_ID=<seller id>` e `MULTI_CONTA_ENABLED=true`.
   **NÃO** definir `CONTAS_ATIVAS` ainda. Publicar o backend (redeploy).
2. **Autorização pelo vendedor.** O Leandro, logado na conta Degustar do
   Mercado Livre, abre
   `https://auth.mercadolivre.com.br/authorization?response_type=code&client_id=<ML_CLIENT_ID>&redirect_uri=<ML_REDIRECT_URI>`
   (os dois valores estão no painel do app OVERWINE em
   developers.mercadolivre.com.br e nas variáveis da Vercel; `client_id` é o
   identificador público do app, não o secret) e aceita. O navegador é
   redirecionado para a `ML_REDIRECT_URI` registrada no app, com
   `?code=TG-…` na barra de endereço. O `code` **vale minutos e é de uso
   único**; ele identifica só a autorização, mas ainda assim não deve ser
   colado em chat: o Leandro envia a URL completa a quem opera o backend por
   um canal privado, e o passo 3 é feito na mesma hora.
3. **Semeadura**, da máquina de quem tem a `ADMIN_KEY`:
   `POST https://overwine-assistant.vercel.app/api/admin/seed` com header
   `x-admin-key` e corpo `{ "code": "<code>", "conta": "degustar-ml" }`. A
   resposta traz `conta: "degustar-ml"`, `user_id_validado` e a expiração do
   access token; os tokens ficam em `c:degustar-ml:ml:*`, nunca no espaço da
   Overwine. Vendedor diferente do `ML_DEGUSTAR_USER_ID` → 500 e nada gravado.
4. **Carga inicial** (ainda inativa, preparação deliberada):
   `POST /api/admin/orders-sync` com
   `{ "alvo": "ativos", "conta": "degustar-ml", "preparacao": true }`,
   repetindo até `concluido: true` (5 páginas por chamada; o rate limit do
   endpoint é 10 por 10 min). Opcional: `POST /api/admin/shipping-sync` com
   `{ "conta": "degustar-ml", "preparacao": true }`. Sem `preparacao: true`
   a conta inativa responde 400 — é assim que a rotina automática do GitHub
   Actions a pula até a ativação.
5. **Ativar**: `CONTAS_ATIVAS=degustar-ml` na Vercel e redeploy. A partir daí
   o webhook aceita o `user_id` da Degustar, o GitHub Actions deixa de pular a
   entrada dela, e `GET /api/orders/status?contas=degustar-ml` responde.
6. **Validação de uma venda real**: no log de produção,
   `[ml-notif] enfileirada conta=degustar-ml pedido=…` e
   `dreno conta=degustar-ml … novos=1`; a versão de `?contas=degustar-ml`
   avança e a da Overwine (`/api/orders/status` sem conta) **não** muda.

Desfazer: remover `degustar-ml` de `CONTAS_ATIVAS` (a conta some das rotas
na hora; chaves `c:degustar-ml:*` ficam inertes).

### Amazon da Além Mar (`alemmar-amazon`)

Situação: coleta e leitura implementadas e testadas localmente. A conta continua **inativa** no registro. Nenhuma credencial está configurada e nada foi publicado.

#### Coleta (`src/amazon/`)

Operações conferidas nos modelos oficiais (cópia em `tests/contratos/amazon/`, de 2026-10-01):

| Dado | Operação | Limite padrão (req/s, rajada) |
|---|---|---|
| Pedidos | Orders v2026-01-01 `searchOrders` | 0,0056 / 20 |
| Anúncios | Listings Items v2021-08-01 `searchListingsItems` | 5 / 5 |
| Estoque FBA | FBA Inventory v1 `getInventorySummaries` | 2 / 2 |
| Financeiro | Finances v2024-06-19 `listTransactions` | 0,5 / 10 |

Cada operação tem um balde próprio no cache da conta. Ele começa no padrão e passa a usar o `x-amzn-RateLimit-Limit` devolvido pela Amazon. Nenhum intervalo fixo é regra.

Autorização:
- O refresh token vem da self-authorization. Fica no ambiente, dura muito e não é trocado.
- O access token (cerca de 1 h) fica só na memória da instância (nunca no Redis); cada instância obtém o seu.
- `invalid_grant` (autorização revogada) e `invalid_client` (segredo vencido; rotação a cada 180 dias) são erros distintos.

Variáveis de ambiente:
- `AMZ_ALEMMAR_LWA_CLIENT_ID`
- `AMZ_ALEMMAR_LWA_CLIENT_SECRET`
- `AMZ_ALEMMAR_REFRESH_TOKEN`
- `AMZ_ALEMMAR_SELLER_ID` (o token de comerciante)
- `AMZ_ALEMMAR_ENABLED` (trava: só `true` liga a Amazon; ausente ou outro valor = inativa, mesmo com `CONTAS_ATIVAS` e `MULTI_CONTA_ENABLED`)
- `AMZ_ALEMMAR_MARKETPLACE_ID` (opcional; ausente = `A2Q3Y263D00KWC` do `contas.json`; formato inválido bloqueia a sincronização com `marketplace_invalido`)

#### Leitura nas telas existentes (`src/amazon/leitura.ts`)

A coleta é projetada no snapshot de pedidos (`orders-store`) e no catálogo (`items-store`) da própria conta. Status, lista, métricas, consolidação, versão do poll e catálogo leem a Amazon pelas rotas de sempre, com `conta` e `canal` marcados. O ML nunca é chamado para uma conta Amazon:
- **Proxy:** o proxy `/api/ml` recusa a conta Amazon.
- **Inventário:** `items/inventory` responde 400 `recurso_indisponivel_no_canal`.
- **Catálogo:** `items/catalog` só lê o que a sincronização publicou.

**Status e faturamento (decisão do proprietário, 21/10/2026: "todo pedido Amazon entra no faturamento, exceto CANCELADO")**:

| Status Amazon | Classe (exibição) | Faturamento |
|---|---|---|
| `PENDING_AVAILABILITY` (pré-venda) | pendente | entra |
| `PENDING` (pedido feito, não pronto) | pendente | entra |
| `UNSHIPPED` | aprovado | entra |
| `PARTIALLY_SHIPPED` | aprovado | entra |
| `SHIPPED` | aprovado | entra |
| `CANCELLED` | cancelado | **fora** |
| `UNFULFILLABLE` (só FBA fora do site da Amazon) | não atendível | entra |
| ausente ou novo | desconhecido | entra |

- **Regra de exclusão, só na Amazon:** `contaComoVendaAmazon` em `lib/status-venda.ts` aceita qualquer `amazon:*` menos `amazon:cancelled`. O Mercado Livre continua com a lista de permissão (`paid`, `partially_refunded`).
- **Status nas telas:** chegam como `amazon:<status>` e são exibidos como vieram. Um pedido pendente entra no faturamento e continua aparecendo como "Pendente".
- **Financeiro:** o faturamento comercial usa todos os pedidos não cancelados; os lançamentos continuam sendo só o dinheiro lançado pela Amazon. Um pedido pendente aparece como venda sem lançamento.
- **Item cancelado** dentro de um pedido ativo sai do valor do pedido.
- **Faturamento do item** = subtotal `ITEM` dos proceeds menos `DISCOUNT`. Frete, imposto e embrulho ficam de fora e o total pago é guardado à parte. Sem `ITEM`, usa preço unitário × quantidade e o pedido fica marcado.
- **Reembolso:** a Orders API não tem esse status. A evidência é uma transação negativa vinculada ao pedido, mostrada como "débito lançado". O faturamento do pedido não é reduzido automaticamente.

**Modalidades preservadas**:
- `amazon_fba` (fulfilledBy AMAZON);
- `amazon_easy_ship` (MERCHANT com programa `AMAZON_EASY_SHIP`);
- `amazon_envio_proprio` (MERCHANT sem Easy Ship).

Nenhuma vira `fulfillment`, o Full do ML.

No catálogo, cada SKU vira até duas linhas: `<sku>` (estoque próprio, usado também pelo Easy Ship) e `<sku>#fba`. Sem leitura de FBA não há linha FBA, e nunca há zero inventado.

**Financeiro** (`financeiro.porConta.<conta>.amazon`, método `transacoes_amazon`):
- O bruto vem dos pedidos aprovados. Tarifa, frete e líquido ficam `null`.
- O que a Amazon lançou é mostrado à parte: transações das vendas do período, até quando foi lido, vendas sem transação até essa data, vendas fora do período lido, transações retidas, débitos e lançamentos sem pedido.
- Nunca sai como conciliado.
- Na consolidação, a Amazon entra no bruto e em nenhum subtotal "conhecido" do ML.

#### Atualização

- **Com o dashboard aberto:** `POST /api/orders/refresh` com `{conta:'alemmar-amazon'}` roda um passo curto (pedidos e financeiro; anúncios e estoque só quando o catálogo tem mais de 6 h). Respeita o balde e tem intervalo mínimo de 60 s por conta. Com a cota esgotada, não chama a Amazon e devolve `proximaConsultaPedidosEm`.
- **Estado visível:** o status (`orders/status`) traz o bloco `amazon`: último passo, até quando pedidos e financeiro foram lidos, próxima consulta e `semAbaAberta`.
- **Sem aba aberta:** o job `amazon` do `orders-sync.yml` faz só reconciliação, sem horário garantido. Nas 500 execuções agendadas de 12/08 a 01/10/2026, a mediana do intervalo em setembro foi de 4,4 h, com lacunas de até 8,6 h. A própria GitHub documenta atraso e descarte nos horários de pico.
- **Proposta para atualização confiável sem aba (não implementada):** um agendamento do Upstash QStash (o mesmo fornecedor do Redis) chamando `POST /api/admin/orders-sync` a cada 15 min, com verificação da assinatura do QStash no endpoint em vez da `ADMIN_KEY`. O plano gratuito dá 1.000 mensagens/dia. O Vercel Cron no plano Hobby só roda uma vez por dia.

**Pendente**:
- cadastro e autorização reais;
- agendador confiável;
- ativação.

### Shopee da Além Mar (`alemmar-shopee`)

Integração **somente leitura** com a Shopee Open Platform v2 (`src/shopee/`),
pelo app "Overwine Dashboard" (categoria Seller In House System) da conta de
desenvolvedor da Além Mar. Não toca em autorizações de outros apps da loja
(ex.: Control). O cliente HTTP só aceita quatro caminhos de leitura
(`CAMINHOS_LEITURA`): `shop/get_shop_info`, `order/get_order_list`,
`order/get_order_detail` e `payment/get_escrow_detail`.

**Ligar** (tudo na Vercel, nada no código): `SHOPEE_PARTNER_ID`,
`SHOPEE_PARTNER_KEY`, `SHOPEE_REDIRECT_URL`, `SHOPEE_ADMIN_KEY`,
`SHOPEE_ALEMMAR_SHOP_ID`, `SHOPEE_ALEMMAR_ENABLED=true` e `alemmar-shopee` em
`CONTAS_ATIVAS` (com `MULTI_CONTA_ENABLED=true`). Sem a trava, a conta não
existe para nenhuma rota.

**Autorizar a loja** (sessão do dashboard + `X-Admin-Key: $SHOPEE_ADMIN_KEY`):
1. `POST /api/auth/shopee-iniciar {"conta":"alemmar-shopee"}` → link;
2. abrir o link logado no Seller Center da Overwine e autorizar;
3. `POST /api/auth/shopee-status {"conta":"alemmar-shopee"}` → `pendente.id`;
4. `POST /api/auth/shopee-confirmar {"conta":"alemmar-shopee","id":"...","shop_id":"..."}`.
Loja diferente de `SHOPEE_ALEMMAR_SHOP_ID` é recusada antes de trocar o code.

**Sincronizar**: `POST /api/admin/orders-sync {"conta":"alemmar-shopee"}`
(`X-Admin-Key: $ADMIN_KEY`; `"acao":"estado"` só lê a saúde). Para a carga
inicial sem a ADMIN_KEY geral: `POST /api/auth/shopee-sincronizar
{"conta":"alemmar-shopee"}` com a sessão do dashboard + `X-Admin-Key:
$SHOPEE_ADMIN_KEY` (só a Shopee; vale com a conta fora de `CONTAS_ATIVAS`;
exige a trava). Pedidos por
`update_time` em janelas de 15 dias (carga inicial de 365 dias), mesclados
por `order_sn` (sem duplicidade); escrow por pedido, final em COMPLETED/
CANCELLED. Nenhum dado pessoal do comprador é pedido nem gravado.

**Regras (diferentes do ML e da Amazon)**: venda = lista de permissão
`STATUS_VENDA_SHOPEE` (pagos: a enviar, processado, reenvio, enviado, entregue,
concluído, em devolução); bruto = preço com desconto do vendedor × quantidade
(sem frete, cupom e moedas); líquido = `escrow_amount` + ajustes, só quando
todas as vendas do período têm escrow final (método `escrow_shopee`).
Catálogo e estoque da Shopee **não** fazem parte desta etapa
(`shopee_catalogo_nao_integrado`).

Testes: `tests/shopee.test.ts` contra a Shopee simulada (`tests/shopee-simulada.ts`).

### Etapa 4 — seletores e consolidação das contas

`GET /api/orders/contas` devolve o que o seletor do dashboard pode oferecer:
rótulos de empresa e marketplace, `selecionavel` (a mesma regra que as rotas
aplicam) e `financeiro`. Nenhum `user_id`, nome de variável ou prefixo Redis.

As leituras passaram a responder por mais de uma conta:

| seleção | resposta |
|---|---|
| ausente ou `contas=overwine-ml` | o corpo de sempre, sem campo novo (`tests/legado-golden.test.ts`) |
| `contas=degustar-ml` | só os dados dela; pedidos e anúncios marcados com `conta` |
| `contas=overwine-ml,degustar-ml` | a união das duas bases, `consolidado: true` |

Regras da consolidação (`src/services/orders-consolidado.service.ts`):

- **nada é fundido no Redis.** Cada conta é lida pelo cache dela e a união
  existe só na resposta. A consolidação não escreve nenhuma chave;
- **todo pedido e anúncio sai marcado** com `conta`. É o que permite abrir o
  detalhe de um pedido com o token do vendedor certo;
- **indicadores são recalculados sobre a união**, pela mesma função da conta
  única (`montarMetrics`). Ticket médio não é soma de tickets. `porConta`
  repete os números de cada base, para conferir que a união bate com as partes;
- **`versao` consolidada é a soma das versões.** Cada versão só cresce, então a
  soma muda sempre que qualquer conta publica. `versoes` traz o detalhe;
- **paginação** (`list`) intercala as contas por data com um cursor próprio
  (versão e offset de cada conta). Cursor de outra seleção é `invalid_cursor`;
- **`status` traz `porConta`** com o status inteiro de cada conta. O refresh
  continua sendo ação de UMA conta: a tela pede só as atrasadas;
- **o mesmo SKU em duas empresas são duas linhas** em `margin` e `inventory`.
  Saldos e receitas de empresas diferentes nunca se somam por SKU;
- **conta sem snapshot torna o consolidado `409 not_ready`**, com
  `contasNaoProntas`. Total parcial não se apresenta como total;
- **conta inválida na lista derruba a seleção inteira** (`400`).

#### Perfil financeiro, e o que é real

Três coisas diferentes:

| o quê | de onde vem | vale para |
|---|---|---|
| tarifa de venda e frete **reais** | `order_items[].sale_fee` do pedido e `custoFrete` do envio (`ship:logi`) | cada conta, a dela |
| tarifas **estimadas** (14,8% e 14,4%) | `taxas.json`, médias de uma planilha da Overwine | só a Overwine |
| **custo de produto** | `custos.json`, cadastro manual | só a Overwine, até a Degustar cadastrar o dela |

Cada conta declara em `contas.json` o seu `perfilFinanceiro`; hoje só
`overwine-ml` tem. Para uma seleção que inclua conta sem perfil
(`financeiro-apurado.service.ts`):

- `metrics`: tarifa, frete e líquido saem dos valores **reais**. O total só é
  preenchido com cobertura de 100% dos pedidos do período; abaixo disso sai
  `null`, e `financeiro.conhecido` traz o **subtotal** com a receita que ele
  cobre. Um subtotal nunca ocupa o lugar do total;
- no consolidado, a Overwine entra com a estimativa **dela** e as demais com o
  apurado. `financeiro.porConta` diz o método de cada uma; o total da seleção
  é `fonte: "misto"` e só existe quando todas as partes existem;
- `margin`: receita líquida real quando a cobertura fecha; custo, margem e
  `semCusto` saem `null` — custo de produto não existe em pedido nem em envio.

`null` significa indisponível. Nunca zero, e nunca o número calculado com a
tabela de outra empresa — os cenários de teste usam de propósito o mesmo SKU e
o mesmo título nas duas (`tests/consolidado.routes.test.ts`,
`tests/financeiro-apurado.test.ts`).

**O snapshot passou a guardar `sale_fee`**, em todas as contas, quando o
Mercado Livre o envia. É aditivo: pedido sem o campo fica como sempre, e a
Overwine continua usando a estimativa dela. Pedidos sincronizados ANTES desta
versão não têm o campo; para a Degustar, rodar uma carga `modo: "full"` depois
de publicar, senão a cobertura começa em zero.

**A tarifa real NÃO é apresentada por padrão.** `sale_fee × quantity` ainda
não foi comparado com a tarifa que o Mercado Livre mostra no detalhe de uma
venda. Enquanto a variável `TARIFA_REAL_VALIDADA` não for `"true"`, tarifa e
líquido das contas sem perfil saem `null`, com
`financeiro.conhecido.tarifaValidada: false`. O frete real é apresentado.
Para validar: abrir no Mercado Livre o detalhe de uma venda com mais de uma
unidade e comparar a tarifa de venda com `sale_fee × quantidade`. Se baterem,
definir a variável em produção e republicar; os pedidos não precisam ser
recarregados.

**Evidência parcial de que `sale_fee` é por UNIDADE.** Conferido em 29/09/2026
contra pedidos reais das duas contas, lidos pelo proxy: em 85 pedidos com mais
de uma unidade, `sale_fee / unit_price` caiu na faixa de comissão do Mercado
Livre (10% a 20%) em 57 e abaixo dela nos demais (tarifa com desconto);
`sale_fee / (unit_price × quantity)` não caiu na faixa em NENHUM. Exemplo:
8 unidades de R$ 30,69 com `sale_fee` 4,30 — 14,0% por unidade, 1,75% se
fosse o total da linha. Isso indica a unidade, mas NÃO confirma o valor
cobrado: a comparação foi com uma faixa percentual, não com a tarifa da venda.

Para dar margem à Degustar: criar a tabela de custos dela, ensinar
`products.service` a escolher a tabela pelo perfil e declarar o perfil em
`contas.json`.

Roteiro de navegador e prévia local com dados simulados: `e2e/README.md`.

**Cobertura não é validação.** São campos separados. Cobertura: o pedido traz
o dado (`completa`, `fracaoReceita`). Validação: a conta feita com ele foi
conferida contra o Mercado Livre (`apuradoIntegralmenteValidado`,
`ressalvas`). Venda comum foi conferida em 29/09/2026 e `TARIFA_REAL_VALIDADA`
está ligada em produção.

Pedido com **reembolso parcial não está conciliado.** O que entra no total é o
que o pedido e o envio trazem: a tarifa ORIGINAL e o frete de IDA. Numa venda
conferida na tela do Mercado Livre em 30/09/2026 (2 × R$ 99, metade
reembolsada) a tarifa original bateu (R$ 27,72), e a tela trazia ainda frete
de devolução (R$ 41,60) e um débito de "cancelamento de tarifa" (R$ 69,29) que
não existem em nenhum campo lido pelo backend. O total exibido era negativo; o
calculado aqui, positivo. O débito de R$ 69,29 não foi explicado.

Por isso, quando o período tem pedido com reembolso:

- o líquido sai `liquidoProvisorio: true`;
- `ressalvas[]` traz o que ESTÁ incluído (`tarifaCalculada`, `freteCalculado`)
  e o que NÃO está (`naoInclui`). Não há campo com a diferença em dinheiro,
  nem teto para ela: não é conhecida;
- a ressalva vale para tarifa, frete e líquido.

Nenhuma regra geral e nenhum ajuste fixo foram derivados dessa tela.
`TARIFA_REEMBOLSO_VALIDADA` existe e fica desligada: ligá-la exige conciliar
reembolsos por tipo, não um pedido.

#### Recarga completa com rede de segurança

`POST /api/admin/orders-sync` (com `x-admin-key` e `conta`) ganhou três ações
que não falam com o Mercado Livre (`orders-backup.service.ts`):

| `acao` | efeito |
|---|---|
| `ver_backup` | versão e total publicados, e a cópia guardada |
| `backup` | copia o snapshot publicado para `orders:backup:*`, relê e confere |
| `restaurar` | publica o conteúdo da cópia como versão NOVA |

A cópia vive fora do ciclo de publicação e dura 7 dias. O `manifest:previous`
do store não serve para isso: some na segunda publicação seguinte, e uma venda
nova publica em segundos. A ordem de uma recarga é: `backup` → carga
`modo: "full"` → conferir o total → `restaurar` se diminuiu.

#### O que continua por conta

Ações não consolidam: `orders/refresh`, `admin/*` e o proxy `ml/<op>` seguem
exigindo `conta=a`, uma só. O assistente continua mono-conta.

## Assistente (`/api/chat`)

Não é um wrapper de prompt em cima do dashboard. O caminho é:

1. `chat-query.service` interpreta a pergunta de forma **determinística** —
   intenção, métrica e período saem de regras, não do modelo;
2. os serviços de vendas, margem e ranking calculam **no backend**;
3. só então um contexto mínimo vai ao provedor de IA, que apenas **redige**.

O modelo nunca escolhe período, nunca soma e nunca decide se um módulo está
disponível. Perguntas fora do que o parser reconhece recebem resposta
determinística, sem ir ao provedor.

Cobre hoje:

- **vendas** — faturamento, pedidos, ticket médio, unidades, margem e ranking de
  produtos, com comparação entre períodos;
- **estoque** — resumo, ruptura, alerta, estoque baixo, consulta por SKU ou por
  nome, Full, estoque próprio, sem venda, excesso, prioridade de reposição e
  inconsistências nos dados.

O estoque usa o mesmo `inventory-read.service` da rota HTTP, sem chamada de rede
interna, e **não depende mais do contexto que o navegador envia**. Duas
convenções valem a pena registrar: "estoque baixo" é a união de ruptura e
alerta, e "prioridade de reposição" é essa mesma união na ordem que o serviço já
produz — sem previsão de demanda e sem quantidade sugerida de compra.

A resolução de produto é determinística: SKU exato, SKU normalizado, título
normalizado exato e, por último, correspondência contida aceita só quando é
única. Vários candidatos viram uma resposta de ambiguidade com a lista; o modelo
nunca escolhe em silêncio.

A classificação de estoque olha UM saldo por vez — o próprio ou o do Full,
conforme o escopo da pergunta — e o contexto declara qual, porque é assim que o
`inventory.service` calcula e inventar uma base nova mudaria os limites.

## Proxy `/api/ml/<op>`

19 operações na allowlist: `items-search`, `items`, `orders`, `order`,
`order-discounts`, `shipment`, `shipment-costs`, `pub-anunciantes`,
`pub-campanhas`, `pub-metricas`, `reputation`, `visits`, `sites-search`,
`product-items`, `promotions`, `promotion-items`, `ads-billing`,
`promotion-item-set` (POST) e `promotion-item-remove` (DELETE).

Cada uma: sessão → zod → limites → `getAccessToken()` interno → ML com Bearer →
resposta filtrada por whitelist de campos (sem PII do comprador além do
nickname).

`orders?status=cancelled` continua no proxy porque os pedidos cancelados
precisam de `cancel_detail`, que não está no `OrderSlim` do snapshot, e porque a
sincronização agendada só cobre o alvo `ativos`.

## Custos e taxas

`src/config/custos.json` e `src/config/taxas.json` são a fonte — ajustar sempre
lá, nunca no código. Desde o Patch O3 o frete **não** é mais um valor por
garrafa: é o custo real do envio, lido do ML e rateado por receita entre os
itens. `logistica.frete` fica em `0` de propósito; qualquer valor diferente
volta a somar frete por cima do frete real.

## Segurança

- Tokens do ML só no Redis/backend. A sessão é um id aleatório sem credencial.
- CORS não é autenticação: toda rota valida a sessão no servidor.
- Lock distribuído com dono aleatório e compare-and-delete atômico (Lua).
- Força bruta: 5 logins/min/IP e bloqueio de 15 min após 10 falhas/h.
- Rate limit: 600 req/min por sessão; seed 3/10min; chat 10/min e 100/dia.
- Logs com IP mascarado, nunca com senha, code ou token.

## Ambientes

São dois projetos Vercel **separados, com Redis separados**: o oficial
(`overwine-assistant`) e o de laboratório (`overwine-assistant-preview`).
Mesmo código, dados independentes. Experimento vai no preview.

**Um push em `main` publica o backend OFICIAL em produção.** O projeto oficial
está conectado a este repositório pelo app do Vercel no GitHub — o commit recebe
um status "Vercel — Deployment has completed" e o deploy sai em segundos. O
projeto de preview NÃO está conectado: ele é publicado à mão. Portanto push aqui
não é "só rodar CI".

## Desenvolvimento

```bash
npm install
npm run typecheck
npm test
```

`.github/workflows/ci.yml` roda esses dois em todo push.
