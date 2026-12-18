"""Guarda anti-regressão da publicação. O coração do KRILL.

Invariante: nenhuma publicação destrói dado bom. O deploy sobrescreve a
branch de destino, então publicar um conjunto vazio, ou menor do que o que já
está lá, apaga dado bom. Foi assim que os runs #23 e #29 do ORCA destruíram o
dashboard, os dois fechando como `success`.

Publicação PARCIAL é aceitável; publicar MENOS do que já está no ar, não. Na
dúvida (contagem anterior indisponível ou ilegível), recusa.

Recusa quando:
- a contagem anterior ou a atual é indeterminada (`None`, nunca 0);
- o total atual é zero;
- o total atual é menor que o anterior (salvo `--aceitar-queda`);
- alguma chave (partição) do manifest anterior some do atual;
- o manifest atual não tem `--chaves-esperadas` chaves, quando configurado.

Duas propriedades que nenhuma refatoração pode quebrar:

1. Toda recusa GRAVA `publicar=false` no `$GITHUB_OUTPUT` **antes** de sair
   com 1, nessa ordem. É o output que faz o passo de publicação ser pulado.
2. Toda recusa SAI COM 1. Guarda que recusa em silêncio num cron diário
   bloqueia a publicação por semanas sem ninguém notar.

A contagem vem do manifest do KRILL (`src/manifesto.py`) ou de inteiros
(`--atual`/`--anterior`), para projetos que contam de outro jeito.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any


def _ler_manifesto(caminho: Path) -> dict[str, Any] | None:
    try:
        dados = json.loads(caminho.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return dados if isinstance(dados, dict) else None


def chaves_do_manifesto(caminho: Path) -> set[str] | None:
    """Chaves de `chaves` de um manifest; `None` se indeterminado."""
    dados = _ler_manifesto(caminho)
    chaves = dados.get("chaves") if dados else None
    return set(chaves) if isinstance(chaves, dict) else None


def contar_manifesto(caminho: Path) -> int | None:
    """`total` de um manifest; `None` se indeterminado.

    Confere que a soma por chave bate com o total: manifest com total escrito
    à mão ou cortado no meio não pode autorizar publicação.
    """
    dados = _ler_manifesto(caminho)
    if dados is None:
        return None
    total, chaves = dados.get("total"), dados.get("chaves")
    if not isinstance(total, int) or isinstance(total, bool) or not isinstance(chaves, dict):
        return None
    try:
        soma = sum(int(c["contagem"]) for c in chaves.values())
    except (TypeError, KeyError, ValueError):
        return None
    return total if soma == total else None


def _inteiro(valor: str | None) -> int | None:
    try:
        return int(str(valor).strip())
    except (TypeError, ValueError):
        return None


def _gravar_saida(publicar: bool) -> None:
    caminho = os.environ.get("GITHUB_OUTPUT")
    if caminho:
        with open(caminho, "a", encoding="utf-8") as fh:
            fh.write(f"publicar={'true' if publicar else 'false'}\n")


def _recusar(mensagem: str) -> int:
    """Grava `publicar=false` e SÓ ENTÃO devolve 1. A ordem é a garantia."""
    print(f"::error::{mensagem}")
    _gravar_saida(False)
    return 1


def conferir(
    atual: int | None,
    anterior: int | None,
    rotulo: str = "itens",
    chaves_atual: set[str] | None = None,
    chaves_anterior: set[str] | None = None,
    chaves_esperadas: int | None = None,
    aceitar_queda: bool = False,
) -> int:
    """`aceitar_queda` libera só o total menor que o anterior (remoção real,
    pedida à mão). Indeterminado, vazio e chave faltando continuam recusados."""
    if anterior is None:
        return _recusar(
            "Contagem anterior indisponível ou inválida. Sem ela não dá para "
            "confirmar que não estamos regredindo -- publicação recusada."
        )
    if atual is None:
        return _recusar(
            f"Esta execução não gerou um conjunto legível de {rotulo} "
            f"(anterior={anterior}). Publicação recusada para não apagar o que está no ar."
        )

    print(f"{rotulo} nesta execução: {atual} (anterior: {anterior}).")

    if chaves_esperadas is not None and (
        chaves_atual is None or len(chaves_atual) != chaves_esperadas
    ):
        n = "indeterminado" if chaves_atual is None else len(chaves_atual)
        return _recusar(
            f"O manifest desta execução tem {n} chave(s); são esperadas "
            f"{chaves_esperadas}. Publicação recusada."
        )
    sumidas = sorted(chaves_anterior - (chaves_atual or set())) if chaves_anterior else []
    if sumidas:
        return _recusar(
            f"Chave(s) no ar que sumiriam desta publicação: {', '.join(sumidas)}. "
            "Publicação recusada."
        )

    if atual == 0:
        return _recusar(
            f"Conjunto atual está vazio (atual=0, anterior={anterior}). "
            "Publicação recusada para não apagar o que está no ar."
        )
    if atual < anterior and aceitar_queda:
        print(f"::warning::Queda aceita por --aceitar-queda: {anterior} -> {atual} {rotulo}.")
    elif atual < anterior:
        return _recusar(
            f"Regressão detectada: atual={atual} é menor que anterior={anterior}. "
            "Publicação recusada."
        )

    _gravar_saida(True)
    return 0


# ---------------------------------------------------------------------------
# Daqui até o `if __name__` é do ORCA; o resto do arquivo é cópia do KRILL.
# O ORCA conta UFs pela lista `ufs_disponiveis.json`, não por um manifest do
# KRILL, e o `atualizar-dados.yml` chama esta guarda com `--atual-json` e
# `--anterior-json` (ou `--anterior`). O `main` só conta e chama `conferir`.
# ---------------------------------------------------------------------------


def contar_json(caminho: Path) -> int | None:
    """Conta os itens de um arquivo JSON que deve conter uma lista.

    Devolve `None` -- e não 0 -- para ausente, ilegível ou não-lista: 0
    significa "não há nada publicado, pode publicar à vontade", e tratar um
    estado indeterminado como 0 deixaria passar um conjunto de 1 UF por cima
    do que quer que esteja no ar.
    """
    try:
        dados = json.loads(caminho.read_text())
    except (OSError, ValueError):
        return None
    return len(dados) if isinstance(dados, list) else None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--atual", help="Contagem desta execução (inteiro).")
    parser.add_argument("--atual-json", type=Path, help="Arquivo JSON (lista) a contar como atual.")
    parser.add_argument("--anterior", help="Contagem já publicada (inteiro).")
    parser.add_argument(
        "--anterior-json", type=Path, help="Arquivo JSON (lista) a contar como anterior."
    )
    parser.add_argument("--rotulo", default="itens", help="Nome do que se conta, para as mensagens.")
    args = parser.parse_args(argv)

    atual = contar_json(args.atual_json) if args.atual_json else _inteiro(args.atual)
    anterior = contar_json(args.anterior_json) if args.anterior_json else _inteiro(args.anterior)
    return conferir(atual, anterior, args.rotulo)


if __name__ == "__main__":
    sys.exit(main())
