# ORCA

Dashboard estático que cruza os setores de risco geológico publicados pelo
BELUGA (contrato v1) com a chuva recente e prevista da Open-Meteo, para as 27
UFs. Não há backend: o pipeline Python grava JSON/GeoJSON e o front-end em
`docs/dashboard/` lê esses arquivos.

Detalhe técnico completo (workflows, guardas, como reverter):
`docs/funcionamento.md`. Regras de contribuição e gates: `CONTRIBUTING.md`.
Leia esses dois antes de mexer em publicação ou ingestão; não os repita aqui.

## A prioridade é confiabilidade, não recursos novos

As fontes externas caem, mudam de formato e devolvem erro com HTTP 200.
Funcionar sem quebrar vale mais que qualquer funcionalidade nova. Prefira
remover dependência a acrescentar capacidade.

## Mapa

```
BELUGA v1 ─→ src/ingest/beluga.py ─→ data/beluga_<uf>.gpkg
Open-Meteo ─→ src/ingest/openmeteo.py (+ src/limite_taxa.py)
                    │
src/processing/  cruzamento.py (centroides, acumulado) · grade_espacial.py
                 (grade nacional adaptativa) · previsao.py (trajetória 72h)
                    │
src/export/      dashboard_data.py (uma UF) · nacional.py (27 UFs, grade
                 compartilhada) · indice_setores.py ("Perto de mim")
                    │
docs/dashboard/data/*.{geojson,json} ─→ gh-pages
```

- `src/config.py`: **todo caminho de `data/` mora aqui** (`caminho_setores_beluga()`
  e afins). O prefixo `beluga_` é load-bearing: é por ele que a mescla mede o escopo.
- `src/storage/`: GeoPackage dos setores (`__init__.py`) e cache SQLite da
  Open-Meteo (`cache_openmeteo.py`, sincronizado entre runs via `gh-pages`).
- `src/cli.py`: `baixar-beluga`, `atualizar-nacional`, `indexar-setores`,
  `exportar-dashboard`.
- `scripts/`: `conferir_publicacao.py` (a guarda), `mesclar_publicado.py`
  (preserva UFs não regeneradas), geradores avulsos.
- Vêm do [KRILL](https://github.com/hcristosm/KRILL) (commit `678e0f6`), idênticos:
  `.github/actions/*`, `dependabot.yml`, `ci.yml`, `release.yml`,
  `scripts/notas_release.py`, `src/limite_taxa.py` e os testes `test_versao.py`,
  `test_notas_release.py`, `test_limite_taxa.py`. `conferir_publicacao.py` é o
  núcleo do KRILL mais `contar_json` e `main` do ORCA. Mude no KRILL e copie.
- Front-end, JS puro sem build: `comum.js` (expõe `window.ORCA`) → `calculo.js`
  (lógica sem DOM, **única parte com teste**, em `tests/js/calculo.html`) →
  `relatorio.js`, `areas-customizadas.js`, `movel.js`, `perto.js` → `app.js`
  (o painel: estado, mapa, busca, avisos INMET, legenda, gráfico). `sw.js` é o
  modo sem sinal: arquivo novo da casca entra na lista `CASCA` e sobe a versão
  de `CACHE_CASCA`.

## Publicação: a regra que não se quebra

O deploy apaga do `gh-pages` o que não está em `docs/dashboard/`. Os runs #23
e #29 destruíram o dashboard **fechando como `success`**. Então:

1. Nunca julgue um run pelo status: meça nos logs (contagem de UFs, teste de fumaça).
2. Publicar menos do que já está no ar é proibido. `conferir_publicacao.py`
   grava `publicar=false` **antes** de sair com 1; as duas propriedades têm teste
   em `tests/test_conferir_publicacao.py`. Não mude sem olhar esses testes.
3. Limiar de alarme novo se mede em logs históricos (`gh run view <id> --log`)
   antes de ser arbitrado.

## Comandos

```bash
.venv/bin/python -m pytest -q          # inclui o teste de JS no Chrome do sistema
.venv/bin/ruff check src tests scripts
.venv/bin/mypy src scripts
.venv/bin/bandit -q -c pyproject.toml -r src scripts
scripts/rodar_dashboard.sh             # http://localhost:8000/dashboard/
```

## Convenções

- Tudo em português: código, commits, docs, mensagens.
- Conventional Commits, **sem atribuição ao Claude** (nada de `Co-Authored-By`).
- Toda mudança relevante entra no `CHANGELOG.md` em `[Não publicado]`, agrupada
  por FEATURES/FIXES/REFACTOR/CHORE. Release em commit próprio
  `chore(release): vX.Y.Z`.
- Trabalho direto na `main`, merge local, sem PR. `git fetch` antes de mergear.
