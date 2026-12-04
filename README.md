# Finanças MaRa — versão 2

## O que mudou

**Desempenho**
- O Tailwind deixou de ser compilado no navegador (o `cdn.tailwindcss.com` gerava o CSS a cada abertura). Agora o CSS vem pronto dentro do `index.html` (~30 KB).
- Os 4 temas visuais empilhados (com centenas de `!important`) viraram um único tema.
- Saíram os efeitos que pesavam a cada quadro: gradiente girando com desfoque de tela inteira, gráficos "flutuando" em loop, desfoque nos cartões, sombra por floco de neve.
- Os gráficos são atualizados no lugar, sem destruir e recriar a cada sincronização.
- O histórico mostra 40 itens e carrega mais sob demanda.
- Service worker real (`sw.js`): o app abre na hora pelo cache, inclusive sem internet. A versão anterior tentava registrar um service worker a partir de um blob, o que os navegadores recusam.
- O Apps Script lê só as 5 colunas usadas da aba de gastos.

**Envio de imagens e modo offline**
- As fotos são reduzidas no aparelho antes do envio (até ~3,2 MP em JPEG). Uma foto de celular de 4–8 MB costuma cair para 300–600 KB. Prints longos continuam legíveis. PDF vai como está (limite de 8 MB).
- Dá para arrastar o arquivo, colar com Ctrl+V ou lançar sem comprovante.
- Todo envio (lançamento, edição, exclusão, teto, investimento) entra numa fila guardada no aparelho (IndexedDB) e só sai da fila quando a planilha confirma o recebimento.
- Sem internet, o item aparece no histórico como "na fila" e sobe sozinho quando a conexão volta:
  - **Android / Chrome / Edge:** o envio acontece mesmo com o app fechado (Background Sync).
  - **iPhone / Safari:** o iOS não permite envio com o app fechado. O envio acontece assim que o app é aberto ou volta para a tela com internet. Não é preciso reenviar nada.
- O chip no topo mostra o estado: sincronizado, offline, itens na fila ou com erro.

**Gráficos novos**
- *Painéis → Mediana dos gastos mensais:* barras por mês, linha da mediana, faixa típica (P25–P75) e o teto atual tracejado. Janela de 6, 12 ou 24 meses ou todo o histórico. O mês corrente aparece mais claro e fica fora do cálculo. O botão "Revisar teto" abre o ajuste com mediana, média, P25 e P75 como atalhos.
- *Investimentos → Investido × valor atual:* para cada posição aberta, o custo médio comparado ao valor atual, com o resultado em R$ e %.
  - Ativos com ticker da B3 (ex.: VWRA11) são cotados automaticamente pela brapi.dev. O plano gratuito exige um token: crie uma conta em brapi.dev e cole o token em "Fonte das cotações automáticas".
  - Títulos do Tesouro não têm cotação gratuita: informe o preço unitário ou o saldo da posição na própria linha. O valor fica salvo neste aparelho, com a data.
  - Posições sem cotação entram no total pelo custo e aparecem identificadas.

## Como publicar

1. **Apps Script:** substitua o código pelo `Codigo.gs` e publique uma nova versão em *Implantar → Gerenciar implantações → Editar → Nova versão*. Assim a URL continua a mesma.
   - O script passa a gravar um ID de envio na **coluna F** da aba de gastos e na **coluna M** da aba Investimentos. Se você usa a coluna F para outra coisa, me avise antes de publicar.
   - O app novo funciona com o script antigo, mas sem a proteção contra duplicados e contra edição/exclusão da linha errada.
2. **Site:** envie todos os arquivos desta pasta para o mesmo lugar onde está o `index.html` atual (por exemplo, o repositório do GitHub Pages): `index.html`, `sw.js`, `outbox.js`, `manifest.webmanifest`, `icon-192.png`, `icon-512.png`.
3. Abra o site uma vez com internet. Na segunda abertura, ele já carrega pelo cache.

## Pasta `fonte/`
`styles.css`, `body.html` e `app.js` são as fontes legíveis. O `index.html` é gerado juntando essas fontes com o CSS do Tailwind compilado. Para pequenas edições, dá para alterar direto o `index.html`.
