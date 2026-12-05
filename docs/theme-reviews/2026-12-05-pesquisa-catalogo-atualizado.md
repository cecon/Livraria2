# Theme Review: pesquisa com catálogo atualizado

- Theme reference: `docs/references/theme/able-pro/seed/components/MainCard.tsx`
- Documentation: `docs/references/theme/documentation/able-pro.md`
- AgentMemory query: `tema Able Pro pesquisa catalogo lista desatualizada`

## Validacoes

- [x] AgentMemory recall
- [x] Desktop
- [x] Smartphone
- [x] Light mode
- [x] Dark mode
- [x] Accessibility

## Adaptacao

A pesquisa continua usando os campos, botões MUI, cards e tokens Able Pro existentes.
Cada pesquisa passa a atualizar livros e saldos antes de selecionar o resultado.
Falha de atualização informa erro e permite nova tentativa, sem anunciar um falso
resultado vazio. Layout, cores, tipografia e permissões foram preservados.

Validação em navegador local, somente com respostas fictícias interceptadas:
1440×960 e 390×960, claro e escuro. O cenário altera código, autor e saldo depois
de abrir a janela, confirma a busca atualizada, testa falha e repetição sem recarga,
e verifica um código realmente ausente. Nenhuma chamada escreve dados.

Navegação por teclado/Enter verificada; sem erros JavaScript ou transbordamento
horizontal. Axe WCAG 2 A/AA e 2.1 AA: zero violações nos quatro detalhes exibidos.
Capturas dos quatro tamanhos/temas conferidas visualmente.

Comando reproduzível: `npm run test:browser:pesquisa -w livraria-escritorio`, com
a retaguarda local em `http://127.0.0.1:3046` (ou `UI_TEST_URL` local).
Resultados e capturas ficam em `apps/nuvem/retaguarda/test-results/pesquisa/`,
ignorados pelo Git. O teste não usa credenciais nem banco de produção.

Esta validação local não comprova publicação no Dokploy.
