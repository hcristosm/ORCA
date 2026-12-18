from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.notas_release import NotasError, extrair, main

CHANGELOG = """# Changelog

## [Não publicado]

### FIXES
- fix: ainda não saiu

## [1.1.0] - 2026-12-11

### FEATURES
- feat: coisa nova

## [1.0.0] - 2026-11-01

- inicial
"""


def test_extrai_so_a_secao_pedida_com_ou_sem_v():
    assert extrair(CHANGELOG, "v1.1.0") == "### FEATURES\n- feat: coisa nova"
    assert extrair(CHANGELOG, "1.0.0") == "- inicial"


def test_versao_ausente_falha():
    with pytest.raises(NotasError):
        extrair(CHANGELOG, "9.9.9")


def test_secao_vazia_falha():
    with pytest.raises(NotasError):
        extrair("## [2.0.0]\n\n## [1.0.0]\n- x\n", "2.0.0")


def test_main_grava_arquivo_e_sai_1_sem_secao(tmp_path):
    changelog = tmp_path / "CHANGELOG.md"
    changelog.write_text(CHANGELOG, encoding="utf-8")
    saida = tmp_path / "notas.md"
    assert main(["--versao", "v1.1.0", "--changelog", str(changelog), "--saida", str(saida)]) == 0
    assert "coisa nova" in saida.read_text(encoding="utf-8")
    assert main(["--versao", "v3.0.0", "--changelog", str(changelog)]) == 1
