"""A versão está escrita em três lugares; os três têm de bater."""

from __future__ import annotations

import tomllib
from pathlib import Path

import yaml

from src import __version__

RAIZ = Path(__file__).resolve().parents[1]


def test_versao_igual_no_pacote_pyproject_e_citation():
    pyproject = tomllib.loads((RAIZ / "pyproject.toml").read_text(encoding="utf-8"))
    citation = yaml.safe_load((RAIZ / "CITATION.cff").read_text(encoding="utf-8"))
    assert __version__ == pyproject["project"]["version"] == str(citation["version"])
