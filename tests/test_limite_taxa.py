from __future__ import annotations

from src.limite_taxa import LimiteTaxa


class Relogio:
    def __init__(self):
        self.t = 0.0
        self.esperas: list[float] = []

    def __call__(self) -> float:
        return self.t

    def dormir(self, s: float) -> None:
        self.esperas.append(s)
        self.t += s


def test_teto_por_minuto_espera_a_janela():
    r = Relogio()
    lim = LimiteTaxa(max_por_minuto=2, relogio=r, dormir=r.dormir)
    lim.adquirir()
    lim.adquirir()
    lim.adquirir()
    assert r.esperas == [60.0]


def test_teto_por_hora():
    r = Relogio()
    lim = LimiteTaxa(max_por_hora=1, relogio=r, dormir=r.dormir)
    lim.adquirir()
    lim.adquirir()
    assert r.esperas == [3600.0]


def test_intervalo_minimo_espaca_concessoes():
    r = Relogio()
    lim = LimiteTaxa(intervalo_minimo=0.5, relogio=r, dormir=r.dormir)
    lim.adquirir()
    lim.adquirir()
    assert r.esperas == [0.5]


def test_sem_tetos_nao_espera():
    r = Relogio()
    lim = LimiteTaxa(relogio=r, dormir=r.dormir)
    for _ in range(100):
        lim.adquirir()
    assert r.esperas == []


def test_concorrencia_limitada_pelo_semaforo():
    lim = LimiteTaxa(max_concorrentes=1)
    lim.adquirir()
    assert lim._semaforo is not None
    assert not lim._semaforo.acquire(blocking=False)
    lim.liberar()
    assert lim._semaforo.acquire(blocking=False)
