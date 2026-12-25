# Prompt para continuar o projeto

Copie tudo abaixo da linha e cole numa conversa nova.

---

Você vai continuar o **Seu Caminho Seguro**, um app de navegação no estilo Waze que eu (Rone) fiz para mim, minha família e amigos. Não está nas lojas: é um site que instala na tela inicial do celular (PWA).

## Onde está

- **App (link para abrir e instalar):** https://the3dig.github.io/Seu-Caminho-Seguro/
- **Código:** repositório GitHub `The3dig/Seu-Caminho-Seguro`, branch `claude/waze-style-radar-app-o58jyf`. Todo o trabalho está nessa branch; a `main` só tem o commit inicial.
- **Versão atual:** v63. A versão fica em `APP_VERSION` (js/app.js) e `VERSION` (sw.js); suba as duas juntas a cada mudança, senão o celular não pega a versão nova.
- O livro e o jogo do Kravenox ficam em outro repositório (`kravenox`). O livro é a fonte da verdade da história do personagem.

## Regras que eu defini

1. A rota é **fixa**: não recalcula sozinha para outro caminho. Se eu sair dela, o app me guia de volta.
2. **Sempre** avisar radar e limite de velocidade, mesmo que seja chato.
3. Funcionar **sem internet** depois de preparar a viagem.
4. O **Kravenox** (personagem do meu livro) é mascote **opcional**; quem instala começa neutro.
5. Tudo em português: textos, nomes, commits.
6. Antes de enviar, testar (Playwright com dados simulados). Diga sempre o que foi testado só com simulação.

## Como é feito

- JavaScript puro em módulos, sem framework e sem etapa de build. Mapa com Leaflet 1.9.4 (cópia local em `lib/leaflet`). Dados salvos no IndexedDB.
- Service worker (`sw.js`) guarda o app e o mapa para uso offline.
- Serviços externos: OSRM (rota de carro), routing.openstreetmap.de (a pé), Nominatim e Photon (busca), TomTom (busca e mapa; chave em js/config.js), Overpass (postos, radares, pedágios, limites e pontos turísticos), Wikipédia (descrições e comida típica), ntfy.sh (posição do amigo, criptografada com o código do grupo).
- Voz pelo navegador (Web Speech), com correções para os problemas do iPhone.

**Arquivos principais (js/):**
- `app.js`: telas e ligação de tudo
- `nav.js`: navegação e avisos
- `radars.js`: base de radares e importação de arquivos
- `pois.js`: dados do OpenStreetMap ao longo da rota
- `planner.js`: roteiro por dias e custos
- `guide.js`: o que fazer e onde comer no destino
- `search.js` e `routing.js`: busca e rotas
- `share.js`: amigo no mapa
- `voice.js`: voz
- `mascot.js` e `companion.js`: Kravenox
- `places.js`: lugares e histórico de viagens
- `cities.js`: cidades visitadas

## O que o app já faz

A lista completa está na tabela do README. Resumo:

- **Rota:** alternativas e iniciar na hora; modo carro ou a pé; o caminho percorrido some atrás do carro; mapa que gira com o carro; volta automática à rota; zoom e ícone menor perto das curvas.
- **Radares:** OpenStreetMap; botão +RADAR (segurar marca lombada); perigos (lombada, buraco); compartilhar radares; importar arquivos (Maparadar zip, Garmin/iGO CSV, GPX, KML, OV2).
- **Avisos por voz:** radar, limite, curva, pedágio com valor e forma de pagamento ("não aceita Pix"); lembrete de cinto e faróis; a pé, "cuidado ao atravessar".
- **Custos:** total de pedágios e combustível (km/l e tipo de combustível) na aba Rota e no Planejar.
- **Planejar:**
  - roteiro por dias, com pausas em postos e pernoites com hospedagens;
  - aviso de madrugada; o roteiro é sempre de carro;
  - "O que fazer no destino": pontos turísticos que cabem no dia, em ordem de caminhada, com horário e "fechado neste dia";
  - "Onde comer" (opcional): comida típica pela Wikipédia e até 10 restaurantes, sem fast food;
  - o guia aparece também na aba Rota.
- **Sem internet:** instala na tela inicial ("pronto para usar sem internet"); baixa o mapa da rota; passa os dados entre o Safari e o app instalado.
- **Amigo no mapa:** código KRAV-XXXX-XXXX; o convite vai por link e o amigo abre no navegador sem instalar; mostra a distância e o tempo a pé ou de carro.
- **Relatórios:** no fim da viagem e da semana.
- **Kravenox:** animações; falas da história do livro durante a viagem (contra tédio e sono); trocar o ícone tocando nele.
- **Botões laterais:** dá para arrastar e mudar de lugar.

## O que está pendente

1. **Base do Maparadar.** O download liberou em 12/10/2026, depois do prazo de conta nova. Formato iGO8/Amigo, com radar fixo, radar móvel e os dois de semáforo. Falta eu importar e dizer quantos entraram.
   - **Lombada e Polícia Rodoviária:** hoje o leitor transforma tudo do arquivo em "radar". Quando eu mandar um zip só com esses dois tipos, ensinar o leitor (`radars.js` › `parseImport`) a separar pelo campo TYPE do iGO e avisar como lombada e posto da PRF.
2. **Ideias que ficaram para depois:**
   - "Vale esperar o amigo?": comparar o tempo de cada um até o destino.
   - Roteiro com vários lugares no mesmo dia.
   - Filtrar a busca pela cidade digitada (evitar a "Avenida Petrópolis" em Campos).
   - "Melhor hora para sair", como no Waze.
3. Talvez a base de radares do DNIT. Conferir os termos do TomTom se um dia o app for publicado.

## Cuidados

- O ambiente da nuvem não acessa os serviços reais. Os testes usam dados simulados, e a prova de verdade é no meu iPhone.
- Os scripts de teste do Playwright antigos se perderam (ficavam numa pasta temporária). Desde a v63 há testes em `testes/testes.mjs` (`node --test testes/testes.mjs`, dados simulados): versão app/service worker juntas, arquivos offline existem, CSV de radares ida-e-volta sem perder tipo/nota, importação iGO e conferência de coordenadas. Amplie quando mexer em navegação/voz (aí sim vale Playwright).
- Não abra pull request sem eu pedir. Faça commit e push na branch acima.
