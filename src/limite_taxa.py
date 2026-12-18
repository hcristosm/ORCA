"""Limitador de taxa thread-safe (o `RateLimiter` do ORCA, sem domínio).

Três tetos, todos opcionais, que resolvem problemas diferentes:

1. Janela deslizante por minuto e por hora: os limites documentados de uma API.
2. `intervalo_minimo`: espaça cada concessão em relação à anterior. Sem ele,
   várias threads liberadas ao mesmo tempo disparam juntas. No ORCA isso deu
   rajadas de ~20 requisições simultâneas que a Open-Meteo respondeu com 429
   em cadeia, com a taxa agregada bem abaixo do teto (8 de 27 UFs perdidas em
   2026-08-21).
3. `max_concorrentes`: teto real de requisições em voo. Espaçar o início não
   basta, porque uma requisição pode ficar dezenas de segundos aberta.

Quem chama `adquirir()` DEVE chamar `liberar()` quando a tentativa terminar,
com sucesso ou falha (num `finally`), como faz o `Cliente` de `src/http.py`.
"""

from __future__ import annotations

import threading
import time
from collections import deque
from collections.abc import Callable

JANELA_MINUTO = 60.0
JANELA_HORA = 3600.0


class LimiteTaxa:
    def __init__(
        self,
        max_por_minuto: int | None = None,
        max_por_hora: int | None = None,
        intervalo_minimo: float = 0.0,
        max_concorrentes: int | None = None,
        relogio: Callable[[], float] = time.monotonic,
        dormir: Callable[[float], None] = time.sleep,
    ) -> None:
        self._max_minuto = max_por_minuto
        self._max_hora = max_por_hora
        self._intervalo_minimo = intervalo_minimo
        self._relogio = relogio
        self._dormir = dormir
        self._marcas: deque[float] = deque()
        self._ultima: float | None = None
        self._trava = threading.Lock()
        self._semaforo = threading.Semaphore(max_concorrentes) if max_concorrentes else None

    def adquirir(self) -> None:
        """Bloqueia até caber nos tetos; depois registra a concessão."""
        if self._semaforo is not None:
            self._semaforo.acquire()
        while True:
            with self._trava:
                agora = self._relogio()
                self._purgar(agora)
                espera = self._espera(agora)
                if espera <= 0:
                    self._marcas.append(agora)
                    self._ultima = agora
                    return
            self._dormir(espera)

    def liberar(self) -> None:
        if self._semaforo is not None:
            self._semaforo.release()

    def _purgar(self, agora: float) -> None:
        while self._marcas and self._marcas[0] <= agora - JANELA_HORA:
            self._marcas.popleft()

    def _espera(self, agora: float) -> float:
        espera = 0.0
        if self._max_minuto is not None:
            recentes = [t for t in self._marcas if t > agora - JANELA_MINUTO]
            if len(recentes) >= self._max_minuto:
                espera = max(espera, JANELA_MINUTO - (agora - recentes[0]))
        if self._max_hora is not None and len(self._marcas) >= self._max_hora:
            espera = max(espera, JANELA_HORA - (agora - self._marcas[0]))
        if self._ultima is not None:
            espera = max(espera, self._intervalo_minimo - (agora - self._ultima))
        return espera
