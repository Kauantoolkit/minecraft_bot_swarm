# Minecraft Bot Swarm

Uma colônia de bots de Minecraft que se vira sozinha. Eles entram num mundo novo sem nada, fazem ferramentas, procuram comida, passam a noite abrigados, recebem bots novos e caçam em grupo um jogador marcado pelo nome.

![Painel da colônia: quatro bots atacam o jogador marcado, com as duas bases no mapa](docs/painel.png)

Feito em TypeScript sobre Mineflayer. O Minecraft é o ambiente de teste; o assunto é concorrência e coordenação de agentes autônomos.

## O que a colônia faz

- **Sobrevive.** Cada bot cuida primeiro de si: ferramentas de pedra, comida e abrigo cavado ao anoitecer, onde ficam agachados para o nome não aparecer através da terra. Quem morre deixa a posição registrada, e um colega por perto busca os itens.
- **Evolui por etapas.** Os bots escolhem um lugar, aplanam o pátio e seguem a ordem: mesa, baú, madeira, pedra, fornalha, tochas, carne assada, vala, muro e ferro. A colônia sabe o que há em cada baú e só pede o que a próxima etapa usa. A mina é uma escada única que começa dentro da base e se abre em galerias em mais de uma altura, com tochas pelo caminho: a pedra vem do andar mais perto, o ferro do mais fundo que dá para alcançar a seco; ninguém cava o que foi construído. A pedra que não vai ser usada fica lá embaixo, para não encher os baús.
- **Se fecha.** Em volta da base vai uma vala de 2 blocos de largura por 3 de fundo e um muro de 3 de altura, com um portão que abre para quem passa e fecha atrás do último. Não há ponte: os bots entram e saem correndo e pulando a vala, o que os monstros não fazem. Três alçapões abertos de cada lado enganam os monstros, que pisam neles e caem; de manhã um bot mata da borda o que sobrou lá embaixo. Para o bot que cair há uma escada em cada lado, na parede de fora: ele sobe, dá a volta e entra pulando. Um telhado de laje cobre o pátio por causa dos phantoms, que aparecem porque ninguém dorme. À noite quem está perto volta para dentro e segue trabalhando na mina, na fornalha e na bancada; quem está longe se enterra num abrigo. A base inteira é uma planta (`schematics/base.schem`): quem está em casa compara o que vê com ela a cada 3 segundos, e o que faltar vira obra. Construir pela primeira vez e consertar o que um creeper levou são a mesma tarefa, e o conserto passa na frente do resto.
- **Se arma.** O ferro vira primeiro duas picaretas e depois espada e armadura completa, quatro bots de cada vez.
- **Cresce.** Com a base iluminada e comida guardada, a cada 4 entregas nos baús um bot novo entra na colônia, até o total de `MAX_BOTS`. Todos moram na mesma base, e é dela que saem atrás de comida e madeira.
- **Caça em grupo.** Quem vê o jogador marcado avisa os outros. De dois a quatro bots cercam, esperam a ordem e atacam juntos. Bot ferido recua, e a caça é cancelada quando sobram poucos, quando o alvo some ou quando anoitece.
- **Aceita ordens.** Pelo painel, pelo terminal ou pelo chat do jogo, para um bot, um grupo ou todos. Veja [COMMANDS.md](COMMANDS.md).

## Como funciona

**Uma thread por bot.** Cada bot roda num `Worker` próprio e conversa com o processo principal por mensagens tipadas (`src/ipc/messages.ts`). Calcular o caminho de um não trava os outros, e uma thread que cai é religada sem derrubar a colônia.

**Um orquestrador.** A cada 2 segundos, o `Orchestrator` olha o estado de todos (vida, comida, inventário, posição, hora) e dá a próxima tarefa a quem está livre. Um comando manual tem prioridade: o bot obedece e volta ao automático depois.

**Falha faz parte.** Baú cheio, caminho impossível e lugar sem animais são registrados, e a decisão seguinte leva isso em conta.

```
src/
  orchestrator/     decide: próxima etapa (goals), estoque dos baús (Stock), a base (Colony), caça (Manhunt)
  worker/           a thread de cada bot e a ponte de mensagens com ela
  tasks/            executa uma tarefa por vez, com cancelamento
  infrastructure/
    mineflayer/     o corpo do bot: andar, minerar, lutar, se abrigar, perseguir
    web/            servidor do painel
  application/      comandos do operador, grupos, conexão dos bots
  domain/           regras sem dependência do jogo: a planta da base, o que carregar, quando é noite, formato do cerco
schematics/         a planta, em .schem, desenhada por tools/draw-base.ts
test/               testes da planta, das metas e do material de cada obra
public/             o painel, em HTML, CSS e JavaScript sem framework
```

## Painel

Abre em `http://localhost:3000`. O mapa é desenhado com o terreno que os bots já viram, nas cores do mapa do próprio jogo, e escurece quando anoitece lá. Mostra bases, baús, bots e o jogador marcado. Clique num bot para ver o que ele carrega e dar ordens.

**Ver em 3D** abre, no lugar do mapa, o que aquele bot enxerga: pelos olhos dele ou de uma câmera que gira em volta. Usa o [prismarine-viewer](https://github.com/PrismarineJS/prismarine-viewer) e só liga quando alguém pede.

O painel só responde nesta máquina e recusa pedidos vindos de outros sites, porque quem o acessa comanda os bots.

## Rodando

Precisa de Node.js e de um servidor Java Edition que aceite contas offline (`online-mode=false`), já que os bots entram sem login.

```bash
npm install
cp .env.example .env    # endereço do servidor e quantidade de bots
npm run build
npm start
npm test                # planta, metas e materiais, sem precisar do jogo
```

| Variável | Padrão | Descrição |
|----------|--------|-----------|
| `MC_HOST` | `localhost` | Endereço do servidor |
| `MC_PORT` | `25565` | Porta |
| `MC_VERSION` | `auto` | Versão do jogo; `auto` negocia com o servidor |
| `BOT_COUNT` | `10` | Quantidade de bots no começo |
| `MAX_BOTS` | `20` | Até quantos a colônia cresce; cada um ocupa uns 180 MB de memória |
| `BOT_USERNAME_PREFIX` | `SwarmBot` | Início do nome dos bots |
| `BOT_SPAWN_DELAY_MS` | `15` | Intervalo entre as conexões |
| `CONNECTION_MODE` | `direct` | `direct` ou `proxy` (SOCKS5) |
| `PROXY_FILE` | `proxies.txt` | Lista de proxies |
| `MASTER_USERNAME` | `Herobrine` | Jogador que comanda pelo chat |
| `WEB_PORT` | `3000` | Porta do painel |

## O que foi testado

Num servidor vanilla 1.21.1 local:

- Num mundo novo, numa planície com poucas árvores, 6 bots passaram sozinhos por todas as etapas: pátio, baú, mesa, fornalha, tochas, carne assada, 7 barras de ferro, um balde e a primeira picareta de ferro. A colônia chegou a 9 bots, que passaram a noite abrigados. O programa foi reiniciado algumas vezes para correções, com o relógio do jogo voltando para a manhã; não foi uma rodada contínua. Com 9 bots, ele ocupou cerca de 2 GB de memória.
- Em outra rodada, esta contínua, de 27 minutos num mundo novo de montanha, 6 bots montaram a base com fornalha e tochas, assaram carne, atravessaram a noite e viraram 8, sem reinício e sem mortes. O primeiro minério de ferro só apareceu perto do fim.
- Num teste de caça com os bots já equipados, quatro derrubaram um jogador simulado que revidava, sem baixas, e outro que fugia, em cerca de dois minutos. Contra um com armadura de ferro e espada de diamante, venceram, mas perderam dois bots.
- Seis bots escavaram juntos um bloco de 5 × 2 × 8, e a contagem no servidor deu os 80 lugares vazios.
- Dois bots de guarda atacaram o jogador da lista de inimigos e deixaram em paz o amigo e o neutro que estavam por perto.

- Com a base pronta, explosões de creeper abriram a vala, o muro e a entrada. Oito bots refizeram tudo, telhado incluído, em cerca de um minuto; os baús destruídos ainda faltavam.

## Limites

- Os testes automáticos cobrem a planta, a ordem das metas e o material de cada obra. O que depende do jogo (andar, lutar, construir) foi verificado rodando.
- A evolução para na armadura e nas ferramentas de ferro. A colônia não planta e não cria animais.
- A vala e o muro seguram monstros, não jogadores: quem pular a vala abre o portão e os baús. Não há guarda à noite.
- Em montanha, com os bots espalhados pela mina, a caça pode não se juntar: num teste, o alvo passou quase três minutos sem ser atingido.
- Onde há pouca árvore, um bot sem ferramentas pode passar vários minutos procurando madeira.
- A visão em 3D é simplificada: não mostra armadura, item na mão nem a luz da noite. De fora, a câmera pode começar dentro da terra se o bot estiver numa mina. O pacote dela ocupa uns 300 MB em `node_modules`.
- Uma escavação grande (`quarry`) para ao anoitecer. O mesmo comando, de manhã, continua de onde parou.
- Modo proxy e mais de 10 bots não foram testados nesta versão.

## Uso responsável

Projeto pessoal para servidor próprio. Marque como alvo só quem topou jogar contra os bots.
