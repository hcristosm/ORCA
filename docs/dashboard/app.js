(function () {
  "use strict";

  const {
    escaparHtml, token, fetchComTimeout,
    buscarChuvaOpenMeteo, chuvaAcumulada, referenciaObservada,
  } = window.ORCA;

  let UF = "sp";
  let ufsDisponiveis = ["sp"];

  const ESCALA_MAX = 300;

  async function carregarUfsDisponiveis() {
    try {
      const resp = await fetch("data/ufs_disponiveis.json");
      if (resp.ok) {
        const lista = await resp.json();
        if (Array.isArray(lista) && lista.length > 0) {
          ufsDisponiveis = lista.map((uf) => uf.toLowerCase());
        }
      }
    } catch (e) {
      // manifesto ainda não existe (deploy antigo/dev local só com SP) -- mantém o padrão.
    }
    // Link compartilhado/recarga: a URL manda na UF e no município iniciais. Um
    // município que não exista na UF é descartado em carregarDados(), já com os setores.
    // Sem link (atalho do app instalado, endereço digitado), reabre onde a última visita parou.
    // Sem UF no hash (nenhum link). No celular o hash já traz `v=` (a aba que
    // movel.js escolheu ao abrir), então "sem UF" e não "sem hash": senão a
    // última visita nunca voltava e o critério da pessoa se perdia a cada abertura.
    if (!lerNavegacaoDaUrl()) {
      try {
        const salvo = localStorage.getItem(CHAVE_ULTIMA_VISITA);
        if (salvo && salvo.startsWith("#/")) {
          const vAtual = new URLSearchParams(location.hash.split("?")[1] || "").get("v");
          const [caminho, consulta] = salvo.slice(1).split("?");
          const params = new URLSearchParams(consulta || "");
          // A aba é a que movel.js decidiu agora, não a da visita anterior.
          if (vAtual) params.set("v", vAtual);
          else params.delete("v");
          history.replaceState(null, "", `#${caminho}?${params}`);
        }
      } catch (e) {
        // armazenamento ou history bloqueados: abre no padrão.
      }
    }
    const daUrl = lerNavegacaoDaUrl();
    if (daUrl) restaurarCriterio(daUrl);
    if (daUrl && ufsDisponiveis.includes(daUrl.uf)) {
      UF = daUrl.uf;
      slugMunicipioPendente = daUrl.slugMunicipio;
      setorPendente = daUrl.setor;
    }
    if (!ufsDisponiveis.includes(UF)) UF = ufsDisponiveis[0];

    const select = document.getElementById("ufSelect");
    select.innerHTML = ufsDisponiveis
      .map((uf) => `<option value="${uf}">${uf.toUpperCase()}</option>`)
      .join("");
    select.value = UF;
    select.addEventListener("change", () => {
      trocarUf(select.value);
      sincronizarNavegacao("push");
    });
  }

  // Troca a UF carregada. `slugMunicipio`, se informado, é selecionado assim que os
  // setores da nova UF chegarem (navegação pelo histórico ou por link).
  function trocarUf(novaUf, slugMunicipio = "") {
    // O cartão aberto é de um setor da UF que está saindo.
    fecharCartaoSetor(false);
    UF = novaUf;
    document.getElementById("ufSelect").value = novaUf;
    slugMunicipioPendente = slugMunicipio;
    // Limpa a malha/nomes do IBGE em cache: pertencem à UF anterior e não podem
    // ser usados (nem transitoriamente, antes do novo fetch terminar) para a nova UF.
    malhaMunicipios = null;
    malhaMunicipiosUf = null;
    codareaPorNome = null;
    codareaPorNomeUf = null;
    // Zera também as promessas em andamento: se um fetch da UF anterior ainda não
    // terminou, isso libera garantirMalhaMunicipios()/garantirNomesMunicipios() para
    // disparar um novo fetch já para a UF atual em vez de aguardar o antigo (que,
    // mesmo assim, não conseguirá gravar em cache sob a UF errada -- ver guarda de
    // "ufAlvo === UF" dentro dessas funções).
    promessaMalha = null;
    promessaNomes = null;
    // O município filtrado pertence à UF anterior: mantê-lo faria
    // setoresFiltrados() filtrar por um município inexistente na nova UF
    // (mapa/cards/tabela vazios) e ainda bloquearia a promoção para o
    // choropleth, que é guardada por !estado.municipio.
    estado.municipio = "";
    const inputBusca = document.getElementById("buscaMunicipio");
    if (inputBusca) inputBusca.value = "";
    limparGrafico();
    carregarDados();
  }

  // ------------------------------------------------------------ navegação
  // Estado navegável na URL: `#/<uf>` (estado inteiro) ou `#/<uf>/<slug-do-município>`.
  // Toda ação do usuário grava uma entrada (pushState), então Voltar/Avançar do
  // navegador percorrem as seleções; o popstate reaplica o estado e, como a URL já
  // coincide, sincronizarNavegacao() não grava entrada nova (sem loop).
  let slugMunicipioPendente = "";
  let ufCarregada = null;
  // Cartão do setor (celular): o aberto vai no link (`s=`); o pedido antes de a UF
  // carregar fica pendente e abre no fim de carregarDados().
  let setorAberto = "";
  let setorPendente = "";
  // Município escolhido na BUSCA (não por link, histórico ou lista do "Perto de
  // mim"): a tela Perto usa o centro dele como ponto quando não há GPS.
  let anunciarMunicipioAoCarregar = false;

  // Município SEM setor mapeado escolhido na busca. Não vira filtro (filtraria
  // os setores para zero, e o link não teria o que abrir): o mapa vai até ele
  // com um balão que diz o que falta, e a tela Perto usa o ponto dele.
  let semSetorPendente = null;   // escolhido em outra UF, aplicado ao carregar

  function mostrarMunicipioSemSetor(m) {
    document.getElementById("buscaMunicipio").value = "";
    if (m.uf !== UF) {
      semSetorPendente = m;
      trocarUf(m.uf);
      sincronizarNavegacao("push");
      return;
    }
    if (estado.municipio) limparMunicipio();
    aplicarMunicipioSemSetor(m);
  }

  function aplicarMunicipioSemSetor(m) {
    if (mapa) {
      mapa.setView([m.lat, m.lon], 11);
      // O mapa já está onde deve: sem isto, a promoção para o choropleth
      // (malha do IBGE, assíncrona) reenquadraria a UF inteira por cima.
      recorteEnquadrado = `${UF}|`;
      L.popup({ maxWidth: 280, className: "popup-sem-setor" })
        .setLatLng([m.lat, m.lon])
        .setContent(
          `<b>${escaparHtml(m.nome)} (${escaparHtml(m.uf.toUpperCase())})</b><br>` +
          "Nenhuma das fontes do ORCA tem setor de risco mapeado neste município. " +
          "Isso não quer dizer que não há risco.<br>" +
          "Procure a Defesa Civil do município. Em emergência, ligue 199.")
        .openOn(mapa);
    }
    document.dispatchEvent(new CustomEvent("orca:municipio", {
      detail: { uf: m.uf, nome: m.nome, lat: m.lat, lon: m.lon, semSetor: true },
    }));
  }

  function anunciarMunicipioBuscado() {
    if (!estado.municipio) return;
    const centro = centroideMunicipio(estado.municipio);
    if (!centro) return;
    document.dispatchEvent(new CustomEvent("orca:municipio", {
      detail: { uf: UF, nome: estado.municipio, lat: centro[0], lon: centro[1] },
    }));
  }

  // Índice da busca nacional: [{uf, nome}] montado a partir do campo `municipios`
  // de cada meta_<uf>.json publicado. Carregado sob demanda (1o foco na busca).
  // Meta que falhe ou seja antigo (sem o campo) só tira aquela UF da busca; a UF
  // atual continua pesquisável por opcoesMunicipios.
  let indiceNacional = null;
  let promessaIndiceNacional = null;

  function garantirIndiceNacional() {
    if (!promessaIndiceNacional) {
      promessaIndiceNacional = Promise.allSettled(ufsDisponiveis.map(uf =>
        fetch(`data/meta_${uf}.json`)
          .then(r => (r.ok ? r.json() : null))
          .then(meta => {
            const nomes = meta && Array.isArray(meta.municipios) ? meta.municipios : [];
            return nomes.filter(n => typeof n === "string" && n).map(nome => ({ uf, nome }));
          })
      )).then(resultados => {
        indiceNacional = resultados.flatMap(r => (r.status === "fulfilled" ? r.value : []));
        const falhas = resultados.filter(r => r.status === "rejected").length;
        if (falhas) console.warn(`Busca nacional: ${falhas} UF(s) sem índice de municípios.`);
      });
    }
    return promessaIndiceNacional;
  }

  // Municípios do IBGE SEM setor mapeado (São Paulo, Rio, Petrópolis...): sem
  // isto a busca não achava a cidade e parecia que ela não existia. Lista
  // estática (municipios.json, scripts/gerar_municipios.py); a cobertura sai
  // do índice nacional do dia. Arquivo que falhe só deixa a busca como antes.
  let municipiosIbge = null;
  let promessaMunicipiosIbge = null;
  let semSetorCache = null;   // { base, lista } -- refeito quando o índice muda

  function garantirMunicipiosIbge() {
    if (!promessaMunicipiosIbge) {
      promessaMunicipiosIbge = fetchComTimeout("municipios.json")
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then(json => { municipiosIbge = window.ORCA.calculo.lerMunicipios(json); })
        .catch(e => {
          console.warn("Lista de municípios do IBGE indisponível; a busca mostra só municípios com setor.", e);
          promessaMunicipiosIbge = null;  // tenta de novo no próximo foco
        });
    }
    return promessaMunicipiosIbge;
  }

  function municipiosSemSetor() {
    if (!municipiosIbge || !indiceNacional) return [];
    if (semSetorCache && semSetorCache.base === indiceNacional) return semSetorCache.lista;
    const lista = window.ORCA.calculo.municipiosSemCobertura(municipiosIbge, indiceNacional);
    semSetorCache = { base: indiceNacional, lista };
    return lista;
  }

  function slugMunicipio(nome) {
    return normalizarNome(nome).replace(/ /g, "-");
  }

  // `#/<uf>/<slug>?l=<limiar>&j=<janela>`: o critério vai junto para o link
  // compartilhado abrir com a mesma régua de quem mandou.
  function lerNavegacaoDaUrl() {
    const [caminho, consulta] = location.hash.replace(/^#\/?/, "").split("?");
    const partes = caminho.split("/").filter(Boolean);
    if (!partes.length) return null;
    const params = new URLSearchParams(consulta);
    const criterio = { limiar: params.get("l"), janela: params.get("j"), setor: params.get("s") || "" };
    try {
      return { uf: partes[0].toLowerCase(), slugMunicipio: decodeURIComponent(partes[1] || "").toLowerCase(), ...criterio };
    } catch (e) {
      return { uf: partes[0].toLowerCase(), slugMunicipio: "", ...criterio };
    }
  }

  // Critério vindo da URL sem renderizar: quem chama renderiza. Janela fora de
  // 24/72 é ignorada; o limiar passa pelo slider, que o prende em 0–300 no passo
  // de 5. Devolve se algo mudou.
  function restaurarCriterio(alvo) {
    const antes = `${estado.janela}|${estado.limiar}`;
    if (alvo.janela === "24" || alvo.janela === "72") {
      estado.janela = Number(alvo.janela);
      document.querySelectorAll("#janelaToggle button").forEach(b =>
        b.classList.toggle("ativo", b.dataset.janela === alvo.janela));
    }
    if (alvo.limiar && Number.isFinite(Number(alvo.limiar))) {
      const slider = document.getElementById("limiarSlider");
      slider.value = alvo.limiar;
      estado.limiar = Number(slider.value);
    }
    sincronizarCriterio();
    return antes !== `${estado.janela}|${estado.limiar}`;
  }

  function hashAtual() {
    // Enquanto um município vindo da URL aguarda os setores, ele ainda faz parte do estado.
    const slug = estado.municipio ? slugMunicipio(estado.municipio) : slugMunicipioPendente;
    // `v` (aba do celular) é de movel.js: preservar, senão cada navegação a apagaria.
    const v = new URLSearchParams(location.hash.split("?")[1] || "").get("v");
    return `#/${UF}` + (slug ? `/${slug}` : "") + `?l=${estado.limiar}&j=${estado.janela}` +
      (setorAberto ? `&s=${encodeURIComponent(setorAberto)}` : "") +
      (v ? `&v=${encodeURIComponent(v)}` : "");
  }

  const CHAVE_ULTIMA_VISITA = "orca-ultima-visita";

  function sincronizarNavegacao(modo) {
    const hash = hashAtual();
    if (location.hash !== hash) {
      try {
        if (modo === "push") history.pushState(null, "", hash);
        else history.replaceState(null, "", hash);
      } catch (e) {
        // history indisponível (sandbox/iframe): a navegação na tela continua funcionando.
      }
    }
    try {
      localStorage.setItem(CHAVE_ULTIMA_VISITA, hash);
    } catch (e) {
      // sem persistência: a próxima visita sem link abre no padrão.
    }
    renderizarTrilha();
  }

  function municipioPorSlug(slug) {
    return opcoesMunicipios.find(m => slugMunicipio(m) === slug) || "";
  }

  function renderizarTrilha() {
    const trilha = document.getElementById("trilha");
    const siglaUf = escaparHtml(UF.toUpperCase());
    const voltar = document.getElementById("botaoVoltar");
    voltar.hidden = !estado.municipio;
    trilha.innerHTML = estado.municipio
      ? `<li><a href="#/${escaparHtml(UF)}" data-nivel="uf">${siglaUf}</a></li>` +
        `<li aria-current="page">${escaparHtml(estado.municipio)}</li>`
      : `<li aria-current="page">${siglaUf} · estado inteiro</li>`;
  }

  function subirParaEstado(ev) {
    if (ev) ev.preventDefault();
    if (!estado.municipio) return;
    document.getElementById("buscaMunicipio").value = "";
    limparMunicipio();
  }

  function configurarNavegacao() {
    document.getElementById("botaoVoltar").addEventListener("click", subirParaEstado);
    document.getElementById("trilha").addEventListener("click", ev => {
      if (ev.target.closest("a[data-nivel='uf']")) subirParaEstado(ev);
    });
    window.addEventListener("popstate", () => {
      const alvo = lerNavegacaoDaUrl();
      // Limiar e janela não criam entrada no histórico, mas cada entrada guarda o
      // critério de quando foi criada: aplicar antes, senão a URL não bate com a tela.
      const mudouCriterio = alvo ? restaurarCriterio(alvo) : false;
      const uf = alvo && ufsDisponiveis.includes(alvo.uf) ? alvo.uf : ufsDisponiveis[0];
      const slug = alvo ? alvo.slugMunicipio : "";
      if (uf !== UF) {
        trocarUf(uf, slug);
        renderizarTrilha();
        return;
      }
      if (ufCarregada !== UF) {
        // Mesma UF, mas os setores ainda não chegaram: sem a lista de municípios não
        // dá para resolver o slug agora; carregarDados() aplica quando terminar.
        slugMunicipioPendente = slug;
        return;
      }
      const nome = slug ? municipioPorSlug(slug) : "";
      if (nome && nome !== estado.municipio) selecionarMunicipio(nome);
      else if (!nome && estado.municipio) {
        document.getElementById("buscaMunicipio").value = "";
        limparMunicipio();
      } else {
        if (mudouCriterio) {
          renderizarTudo();
          if (estado.municipio) atualizarGraficoParaMunicipio(estado.municipio);
        }
        sincronizarNavegacao("replace");
      }
    });
  }

  function corPadrao() { return token("--risco-padrao"); }
  function corAtencao() { return token("--contorno-atencao"); }
  function corSerie() { return token("--serie-chuva"); }

  // A lista única do grau mora em calculo.js (window.ORCA.calculo). Daqui saem
  // a hachura, os contadores, a legenda, o filtro e o choropleth: cinco lugares,
  // uma lista. Antes eram três listas separadas, e o grau "Médio" não entrava em
  // nenhuma delas.
  const {
    GRAUS, SEM_GRAU, ID_CPRM, chaveGrau, rotuloGrau, severidadeGrau,
    ehCprm, sobrepoeCprm, repetidoNaCprm, rotuloFonte,
  } = window.ORCA.calculo;

  // Grau de risco vira trama, não cor: no mapa a cor fica reservada ao limiar.
  // Um id de <pattern> por grau da lista: "Muito alto" -> "hach-muito-alto",
  // "Médio" -> "hach-medio". Sem acento no id, como nos <pattern> do documento.
  const idHachura = grau => "hach-" + grau.toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ /g, "-");
  const HACHURA_POR_GRAU = Object.fromEntries(
    GRAUS.map(g => [g.toLowerCase(), `url(#${idHachura(g)})`])
  );
  // Grau fora da lista cai na trama padrão, que agora significa de verdade
  // "valor que não esperávamos" -- "sem grau" tem trama própria.
  function hachuraPorGrau(grau) {
    return HACHURA_POR_GRAU[chaveGrau(grau)] || "url(#hach-padrao)";
  }

  // ------------------------------------------------- fonte e sobreposição
  // `sobrepoeCprm` e `repetidoNaCprm` (o limiar de 50%) moram em calculo.js:
  // são regra, não desenho, e assim têm teste em tests/js/calculo.html.

  // Fontes presentes na UF carregada, da que tem mais setores para a que tem
  // menos, com nome/órgão/licença do meta quando ele traz.
  let fontesDaUf = [];

  function infoFonte(id) {
    return fontesDaUf.find(f => f.id === id) || { id, nome: rotuloFonte(id) };
  }

  function nomeFonte(id) {
    return infoFonte(id).nome || rotuloFonte(id);
  }

  // `ocultos`: classes escondidas do MAPA pelo clique na legenda/KPI. Não entra
  // nas contagens nem na tabela de propósito — contador que muda com o filtro
  // mente sobre quantos setores existem.
  // `fontesOcultas`: ids de fonte escondidos do mapa. `sob`: "todos", "sim" (só
  // os que sobrepõem a CPRM) ou "nao" (só os que não sobrepõem).
  const estado = {
    janela: 72, limiar: 100, municipio: "", ocultos: new Set(),
    fontesOcultas: new Set(), sob: "todos",
  };
  let setoresGeoJSON = null;
  let series = {};
  let previsao = null;
  let malhaMunicipios = null;
  let malhaMunicipiosUf = null;
  let codareaPorNome = null;
  let codareaPorNomeUf = null;
  let opcoesMunicipios = [];
  let camadaSetores = null;
  let camadaChoropleth = null;
  let camadaSetoresTodos = null;
  let mapa = null;
  let legendaDiv = null;
  let grafico = null;

  function normalizarNome(s) {
    return (s || "")
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }


  const CHAVE_TEMA = "orca-tema";

  function temaAtual() {
    let salvo = null;
    try {
      salvo = localStorage.getItem(CHAVE_TEMA);
    } catch (e) {
      // navegador com armazenamento bloqueado: cai na preferência do sistema.
    }
    if (salvo === "claro" || salvo === "escuro") return salvo;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "escuro" : "claro";
  }

  function aplicarTema(tema) {
    document.documentElement.setAttribute("data-tema", tema);
  }

  function alternarTema() {
    const novo = temaAtual() === "escuro" ? "claro" : "escuro";
    try {
      localStorage.setItem(CHAVE_TEMA, novo);
    } catch (e) {
      // sem persistência: o tema ainda vale para esta visita.
    }
    aplicarTema(novo);
    if (setoresGeoJSON) {
      inicializarMapa();
      renderizarTudo();
    }
    if (estado.municipio) atualizarGraficoParaMunicipio(estado.municipio);
    if (window.ORCA_atualizarTemaAreas) window.ORCA_atualizarTemaAreas();
  }

  async function carregarDados() {
    // Mesma guarda de "UF alvo" usada em garantirMalhaMunicipios()/garantirNomesMunicipios():
    // se o usuário trocar de UF (ou voltar para a anterior) antes desta carga terminar,
    // esta chamada foi superada por uma mais nova e NÃO pode gravar nada no estado --
    // senão a UI reverteria silenciosamente para os dados da UF errada.
    const ufAlvo = UF;
    // Rede fora, HTTP de erro e JSON truncado caem no mesmo aviso: sem o catch,
    // a promessa rejeitava em silêncio e o selo ficava em "Carregando" para sempre.
    let setoresCarregados, seriesCarregadas, meta;
    try {
      const respostas = await Promise.all(
        [`setores_${ufAlvo}.geojson`, `series_${ufAlvo}.json`, `meta_${ufAlvo}.json`].map(a => fetch(`data/${a}`))
      );
      if (UF !== ufAlvo) return;
      const falha = respostas.find(r => !r.ok);
      if (falha) throw new Error(`HTTP ${falha.status} em ${falha.url}`);
      [setoresCarregados, seriesCarregadas, meta] = await Promise.all(respostas.map(r => r.json()));
    } catch (e) {
      if (UF !== ufAlvo) return;
      console.warn(`Falha ao carregar os dados de ${ufAlvo}:`, e);
      document.getElementById("selo").textContent =
        `Não foi possível carregar os dados de ${ufAlvo.toUpperCase()} agora. Recarregue a página para tentar de novo.`;
      return;
    }

    let previsaoCarregada = null;
    try {
      const previsaoResp = await fetch(`data/previsao_${ufAlvo}.json`);
      previsaoCarregada = previsaoResp.ok ? await previsaoResp.json() : null;
    } catch (e) {
      previsaoCarregada = null;
    }

    // Commit atômico do estado: só depois de tudo buscado, e só se ainda somos a
    // carga mais recente.
    if (UF !== ufAlvo) return;
    setoresGeoJSON = setoresCarregados;
    series = seriesCarregadas;
    previsao = previsaoCarregada;
    ufCarregada = ufAlvo;
    // As fontes desta UF, já ordenadas por setores no `meta`. Alimentam o selo,
    // a legenda, a ficha do setor, as tabelas e o bloco de créditos.
    fontesDaUf = blocoSetores(meta).fontes;
    // Filtro de fonte da UF anterior não pode esconder nada desta.
    estado.fontesOcultas.clear();
    estado.sob = "todos";

    renderizarSelo(meta, "Open-Meteo, consulta direta por setor");
    renderizarCreditos();

    popularBuscaMunicipios();
    // Município vindo da URL/histórico: resolve o slug agora que há lista. Slug
    // desconhecido (link antigo, município sem setor) cai no estado inteiro, e a URL
    // é corrigida com replaceState para não deixar um endereço que não bate com a tela.
    if (slugMunicipioPendente) {
      estado.municipio = municipioPorSlug(slugMunicipioPendente);
      slugMunicipioPendente = "";
      document.getElementById("buscaMunicipio").value = estado.municipio;
    }
    inicializarMapa();
    renderizarTudo();
    if (estado.municipio) atualizarGraficoParaMunicipio(estado.municipio);
    fecharCartaoSetor(false);
    if (anunciarMunicipioAoCarregar) {
      anunciarMunicipioAoCarregar = false;
      anunciarMunicipioBuscado();
    }
    if (semSetorPendente) {
      const pendente = semSetorPendente;
      semSetorPendente = null;
      // A pessoa pode ter trocado de UF de novo enquanto esta carregava.
      if (pendente.uf === UF) aplicarMunicipioSemSetor(pendente);
    }
    if (setorPendente) {
      const pendente = setorPendente;
      setorPendente = "";
      abrirCartaoSetor(pendente, { enquadrar: true });
    }
    sincronizarNavegacao("replace");

    // Malha/nomes do IBGE não bloqueiam o primeiro render (cards/tabela/mapa já saem
    // com os dados locais); quando chegam, promovem o mapa para o choropleth municipal.
    Promise.all([garantirMalhaMunicipios(), garantirNomesMunicipios()]).then(() => {
      if (UF !== ufAlvo) return;
      if (!estado.municipio && choroplethDisponivel() && !camadaChoropleth) renderizarTudo();
    });
  }

  function formatarData(iso) {
    try {
      return new Date(iso).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "UTC" }) + " UTC";
    } catch (e) {
      return iso;
    }
  }

  // Selo de atualização: uma linha por fonte, em horário de Brasília, com a idade
  // do dado. Acima do limite a idade fica em destaque: o cron diário (Open-Meteo)
  // ou o mensal (CPRM) pode ter parado sem ninguém notar.
  const LIMITE_IDADE_CHUVA_HORAS = 36;
  const LIMITE_IDADE_CPRM_DIAS = 45;

  function dataValida(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function formatarBrasilia(d, comHora = true) {
    const opcoes = { timeZone: "America/Sao_Paulo", dateStyle: "short" };
    if (comHora) opcoes.timeStyle = "short";
    return d.toLocaleString("pt-BR", opcoes);
  }

  function idadeRelativa(d) {
    const horas = (Date.now() - d.getTime()) / 3600000;
    if (horas < 1) return "há menos de 1 h";
    if (horas < 48) return `há ${Math.floor(horas)} h`;
    return `há ${Math.floor(horas / 24)} dias`;
  }

  function carimbo(iso, { comHora = true, limiteHoras = null } = {}) {
    const d = dataValida(iso);
    // Data ausente conta como DESATUALIZADA onde há limite de idade. Antes ela
    // só dizia "data indisponível" e nunca disparava o aviso: uma ingestão que
    // parasse de gravar o carimbo ficaria indistinguível de uma em dia, que é
    // exatamente o jeito de uma fonte morrer em silêncio.
    if (!d) {
      return `<span class="selo-indisponivel">data indisponível</span>` +
        (limiteHoras !== null ? ` <span class="selo-idade desatualizado">(desatualizado)</span>` : "");
    }
    const utc = d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
    let texto = `<time datetime="${escaparHtml(d.toISOString())}" title="${utc}">${formatarBrasilia(d, comHora)}</time>`;
    if (limiteHoras !== null) {
      const velho = (Date.now() - d.getTime()) / 3600000 > limiteHoras;
      texto += ` <span class="selo-idade${velho ? " desatualizado" : ""}">(${idadeRelativa(d)}` +
        `${velho ? " · desatualizado" : ""})</span>`;
    }
    return texto;
  }

  /* Lê o bloco `setores` do meta (contrato v1) e, para dado antigo, o bloco
     `cprm` que ele substituiu. Devolve sempre a mesma forma. */
  function blocoSetores(meta) {
    const s = meta.setores;
    if (s && typeof s === "object") {
      return {
        coletadoEm: s.coletado_em,
        maisRecente: s.mais_recente,
        fontes: Array.isArray(s.fontes) ? s.fontes.filter(f => f && f.id) : [],
      };
    }
    const cprm = meta.cprm || {};
    return {
      coletadoEm: cprm.ingerido_em,
      maisRecente: cprm.setor_mais_recente,
      fontes: [{ id: ID_CPRM, nome: "CPRM/SGB", setores: meta.total_setores }],
    };
  }

  function renderizarSelo(meta, detalheFonte) {
    // Meta antigo (sem os blocos por fonte) cai nos campos do topo.
    const chuva = meta.chuva || { ate: meta.referencia, consultado_em: meta.gerado_em };
    const setores = blocoSetores(meta);
    const nomeChuva = "Chuva e previsão (Open-Meteo)";
    // mais_recente é só data (AAAA-MM-DD): meio-dia UTC evita cair no dia anterior em Brasília.
    const setorRecente = setores.maisRecente ? `${setores.maisRecente}T12:00:00Z` : null;
    // O selo nomeia as fontes que de fato estão nesta UF, e não mais "CPRM/SGB"
    // fixo: desde a migração a setorização pode vir de mais de um levantamento.
    const quaisFontes = setores.fontes.length
      ? setores.fontes.map(f => f.nome || rotuloFonte(f.id)).join(", ")
      : "fonte não informada";
    document.getElementById("selo").innerHTML =
      `<div class="selo-linha"><span class="selo-fonte">Setores mapeados</span>` +
      `<span>${escaparHtml(quaisFontes)} · coletado em ` +
      `${carimbo(setores.coletadoEm, { limiteHoras: LIMITE_IDADE_CPRM_DIAS * 24 })}` +
      ` · setor mais recente de ${carimbo(setorRecente, { comHora: false })}</span></div>` +
      `<div class="selo-linha"><span class="selo-fonte">${nomeChuva}</span>` +
      `<span>chuva até ${carimbo(chuva.ate)} · consultado em ` +
      `${carimbo(chuva.consultado_em, { limiteHoras: LIMITE_IDADE_CHUVA_HORAS })} · ${detalheFonte}</span></div>` +
      `<div class="selo-nota">Horário de Brasília · passe o mouse sobre uma data para ver em UTC</div>`;
  }

  function formatarMm(valor) {
    return typeof valor === "number" ? valor.toFixed(1) : "—";
  }

  /* Uma linha por fonte de setor presente na UF, com órgão, licença e quantos
     setores. Sai do `meta_<uf>.json`, então o crédito acompanha o dado em vez
     de ser uma lista fixa que sai de sincronia. */
  function renderizarCreditos() {
    const alvo = document.getElementById("creditosFontes");
    if (!alvo) return;
    if (!fontesDaUf.length) {
      alvo.innerHTML = `<p>O arquivo desta UF não diz de quais fontes vêm os setores.</p>`;
      return;
    }
    alvo.innerHTML = `<ul class="creditos-lista">` + fontesDaUf.map(f => {
      const licenca = f.licenca || "licença não declarada pela fonte";
      return `<li><b>${escaparHtml(f.nome || rotuloFonte(f.id))}</b>` +
        (f.orgao ? ` · ${escaparHtml(f.orgao)}` : "") +
        (f.setores ? ` · ${f.setores} setor${f.setores === 1 ? "" : "es"} nesta UF` : "") +
        `<br>Licença: ${escaparHtml(licenca)}` +
        `<br><span class="mono">${escaparHtml(f.id)}</span></li>`;
    }).join("") + `</ul>`;
  }

  const TIMEOUT_IBGE_MS = 6000;
  // Camadas de terceiros do mapa (radar, raios). Host que *pendura* não rejeita o
  // `fetch`: sem timeout a promessa nunca assenta, o `.then` não roda (a camada
  // nem entra no controle) e o `.catch` não roda (nada no console). Era o caso do
  // RealEarth, que deixou de responder e levou a camada de raios sem um aviso.
  const TIMEOUT_CAMADA_VIVA_MS = 8000;

  function malhaMunicipiosUrl() {
    return `https://servicodados.ibge.gov.br/api/v3/malhas/estados/${UF.toUpperCase()}` +
      `?formato=application/vnd.geo+json&qualidade=minima&intrarregiao=municipio`;
  }

  let promessaMalha = null;
  async function garantirMalhaMunicipios() {
    if (malhaMunicipios && malhaMunicipiosUf === UF) return malhaMunicipios;
    if (!promessaMalha) {
      // Evita disparar fetches duplicados se dois gatilhos (load inicial + outro
      // trigger) chamarem isso antes do primeiro terminar.
      // Captura a UF alvo no início do fetch: se a UF mudar antes deste resolver (o
      // usuário trocou de seletor), o resultado não pode ser gravado sob a UF nova.
      const ufAlvo = UF;
      const minhaPromessa = (async () => {
        try {
          const resp = await fetchComTimeout(malhaMunicipiosUrl(), TIMEOUT_IBGE_MS);
          if (resp.ok) {
            const dados = await resp.json();
            if (ufAlvo === UF) {
              malhaMunicipios = dados;
              malhaMunicipiosUf = ufAlvo;
            }
            // Se a UF já mudou, descarta: outro fetch (para a UF atual) é quem deve
            // preencher o cache.
          } else {
            console.warn("Falha ao buscar a malha municipal do IBGE: HTTP " + resp.status);
          }
        } catch (e) {
          console.warn("Falha ao buscar a malha municipal do IBGE", e);
        } finally {
          // Só limpa a promessa em andamento se ela ainda for esta: uma troca de UF
          // pode já ter zerado promessaMalha e iniciado um fetch mais novo enquanto
          // este ainda estava pendente -- nesse caso não podemos apagar a referência
          // do fetch mais novo.
          if (promessaMalha === minhaPromessa) promessaMalha = null;
        }
      })();
      promessaMalha = minhaPromessa;
    }
    await promessaMalha;
    return malhaMunicipios;
  }

  function nomesMunicipiosUrl() {
    return `https://servicodados.ibge.gov.br/api/v1/localidades/estados/${UF.toUpperCase()}/municipios`;
  }

  let promessaNomes = null;
  async function garantirNomesMunicipios() {
    if (codareaPorNome && codareaPorNomeUf === UF) return codareaPorNome;
    if (!promessaNomes) {
      // Mesma lógica de captura/descarte de garantirMalhaMunicipios(), aplicada aqui
      // para o índice de nomes de município.
      const ufAlvo = UF;
      const minhaPromessa = (async () => {
        try {
          const resp = await fetchComTimeout(nomesMunicipiosUrl(), TIMEOUT_IBGE_MS);
          if (resp.ok) {
            const lista = await resp.json();
            const indice = new Map();
            for (const m of lista) indice.set(normalizarNome(m.nome), String(m.id));
            if (ufAlvo === UF) {
              codareaPorNome = indice;
              codareaPorNomeUf = ufAlvo;
            }
          } else {
            console.warn("Falha ao buscar os nomes de município do IBGE: HTTP " + resp.status);
          }
        } catch (e) {
          console.warn("Falha ao buscar os nomes de município do IBGE", e);
        } finally {
          if (promessaNomes === minhaPromessa) promessaNomes = null;
        }
      })();
      promessaNomes = minhaPromessa;
    }
    await promessaNomes;
    return codareaPorNome;
  }

  // Atualização de DADOS da busca: roda a cada carregarDados(), ou seja, uma vez
  // por troca de UF. Só troca a lista de opções -- os listeners são registrados
  // uma única vez, em configurarBuscaMunicipios(), porque registrá-los aqui
  // acumularia uma cópia de cada handler (inclusive um no `document`) por troca
  // de UF, com disparo duplicado e vazamento permanente.
  function popularBuscaMunicipios() {
    opcoesMunicipios = Array.from(new Set(setoresGeoJSON.features.map(f => f.properties.munic))).sort();
  }

  // Registro ÚNICO dos listeners da busca de município. Os elementos
  // (#buscaMunicipio / #buscaMunicipioSugestoes) são estáticos no HTML e nunca
  // são recriados, então basta ligar os handlers uma vez no boot; eles leem
  // `opcoesMunicipios` (variável de módulo) no momento do disparo, portanto já
  // enxergam a lista da UF atual.
  function configurarBuscaMunicipios() {
    const input = document.getElementById("buscaMunicipio");
    const lista = document.getElementById("buscaMunicipioSugestoes");
    let indiceAtivo = -1;
    let ultimoFiltro = null;

    function renderSugestoes(filtro) {
      ultimoFiltro = filtro;
      const termo = normalizarNome(filtro);
      const opcoes = termo ? candidatosBusca(termo).slice(0, 8) : [];
      indiceAtivo = -1;
      lista.innerHTML = "";
      if (!opcoes.length) { lista.hidden = true; return; }
      for (const { nome, uf, semSetor } of opcoes) {
        const li = document.createElement("li");
        li.setAttribute("role", "option");
        li.dataset.nome = nome;
        li.dataset.uf = uf;
        if (semSetor) li.dataset.semSetor = "1";
        li.textContent = nome;
        const sigla = document.createElement("span");
        sigla.className = "sugestao-uf";
        sigla.textContent = semSetor ? `${uf.toUpperCase()} · sem setor mapeado` : uf.toUpperCase();
        li.appendChild(sigla);
        lista.appendChild(li);
      }
      lista.hidden = false;
    }

    // Ordem: UF atual primeiro (é a lista que sempre existe, mesmo sem o índice
    // nacional), depois as demais UFs; dentro de cada grupo, quem começa com o termo
    // vem antes de quem só o contém, e município com setor antes do sem setor.
    function candidatosBusca(termo) {
      const vistos = new Set();
      const todos = [];
      const adicionar = (nome, uf, semSetor = false) => {
        const chave = uf + "|" + nome;
        if (vistos.has(chave)) return;
        vistos.add(chave);
        const n = normalizarNome(nome);
        if (!n.includes(termo)) return;
        todos.push({ nome, uf, semSetor, grupo: (uf === UF ? 0 : 2) + (n.startsWith(termo) ? 0 : 1) });
      };
      for (const m of opcoesMunicipios) adicionar(m, UF);
      for (const item of indiceNacional || []) adicionar(item.nome, item.uf);
      for (const item of municipiosSemSetor()) adicionar(item.nome, item.uf, true);
      return todos.sort((a, b) => a.grupo - b.grupo || a.semSetor - b.semSetor ||
        a.nome.localeCompare(b.nome, "pt-BR"));
    }

    input.addEventListener("focus", () => {
      Promise.all([garantirIndiceNacional(), garantirMunicipiosIbge()]).then(() => {
        // O índice chegou com o usuário ainda digitando: atualiza a lista aberta.
        if (document.activeElement === input && input.value.trim()) renderSugestoes(input.value);
      });
    });

    function marcarAtivo() {
      Array.from(lista.children).forEach((li, i) => li.classList.toggle("ativo", i === indiceAtivo));
    }

    function escolher(nome, uf = UF, semSetor = false) {
      clearTimeout(debounceId);
      input.value = nome;
      lista.hidden = true;
      lista.innerHTML = "";
      if (semSetor) {
        const m = municipiosSemSetor().find(x => x.uf === uf && x.nome === nome);
        if (m) mostrarMunicipioSemSetor(m);
        return;
      }
      if (uf === UF) {
        selecionarMunicipio(nome);
        anunciarMunicipioBuscado();
        return;
      }
      // Município de outra UF: troca o estado e deixa o município pendente até os
      // setores chegarem (mesmo caminho da navegação por link/histórico).
      anunciarMunicipioAoCarregar = true;
      trocarUf(uf, slugMunicipio(nome));
      input.value = nome;
      sincronizarNavegacao("push");
    }

    let debounceId = null;
    input.addEventListener("input", () => {
      clearTimeout(debounceId);
      const valor = input.value;
      if (!valor.trim()) limparMunicipio();
      debounceId = setTimeout(() => renderSugestoes(valor), 120);
    });

    input.addEventListener("keydown", ev => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        clearTimeout(debounceId);
        // Só recalcula se a lista visível estiver atrasada (debounce de 120ms) em
        // relação ao texto atual; preserva indiceAtivo/realce de seta-cima/seta-baixo
        // quando a lista já está em dia.
        if (ultimoFiltro !== input.value) renderSugestoes(input.value);
        if (lista.children.length) {
          const li = lista.children[indiceAtivo] || lista.children[0];
          escolher(li.dataset.nome, li.dataset.uf, Boolean(li.dataset.semSetor));
        } else if (!input.value.trim()) {
          limparMunicipio();
        } else {
          // Sem correspondência: volta o campo para o que está de fato aplicado.
          input.value = estado.municipio;
        }
        return;
      }
      const itens = lista.children;
      if (lista.hidden || !itens.length) return;
      if (ev.key === "ArrowDown") { ev.preventDefault(); indiceAtivo = Math.min(indiceAtivo + 1, itens.length - 1); marcarAtivo(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); indiceAtivo = Math.max(indiceAtivo - 1, 0); marcarAtivo(); }
      else if (ev.key === "Escape") {
        // Marca o texto atual como "já resolvido" (sem sugestões) para que um Enter
        // logo em seguida não reabra a lista e selecione algo que acabou de ser dispensado.
        clearTimeout(debounceId);
        lista.hidden = true;
        lista.innerHTML = "";
        ultimoFiltro = input.value;
      }
    });

    lista.addEventListener("click", ev => {
      const li = ev.target.closest("li[data-nome]");
      if (li) escolher(li.dataset.nome, li.dataset.uf, Boolean(li.dataset.semSetor));
    });

    function fecharEReconciliar() {
      clearTimeout(debounceId);
      lista.hidden = true;
      // Se o usuário editou o texto sem confirmar uma sugestão, volta o campo
      // para refletir o que está de fato aplicado (evita busca e mapa dessincronizados).
      // Município de outra UF ainda carregando conta como aplicado.
      if (slugMunicipioPendente && slugMunicipio(input.value) === slugMunicipioPendente) return;
      if (input.value !== estado.municipio) input.value = estado.municipio;
    }

    document.addEventListener("click", ev => {
      if (!ev.target.closest(".busca")) fecharEReconciliar();
    });

    input.addEventListener("blur", () => {
      // Adiado: um clique numa sugestão dispara blur antes de click, então sem o
      // atraso a lista fecharia antes de escolher() rodar.
      // Se o foco voltou ao campo nesse intervalo, o usuário já está digitando de novo:
      // reconciliar agora sobrescreveria as primeiras teclas com o município aplicado.
      setTimeout(() => { if (document.activeElement !== input) fecharEReconciliar(); }, 150);
    });
  }

  // Os guardas `setoresGeoJSON` existem porque os listeners da busca passaram a
  // ser registrados no boot (uma vez só, ver configurarBuscaMunicipios), ou seja,
  // já respondem antes da primeira carga terminar.
  function selecionarMunicipio(nome) {
    if (nome !== estado.municipio) fecharCartaoSetor(false);
    estado.municipio = nome;
    const input = document.getElementById("buscaMunicipio");
    if (input.value !== nome) input.value = nome;
    if (!setoresGeoJSON) return;
    renderizarTudo();
    atualizarGraficoParaMunicipio(nome);
    sincronizarNavegacao("push");
  }

  function limparMunicipio() {
    fecharCartaoSetor(false);
    const tinhaMunicipio = Boolean(estado.municipio);
    estado.municipio = "";
    slugMunicipioPendente = "";
    if (setoresGeoJSON) renderizarTudo();
    limparGrafico();
    // A busca chama isto a cada tecla com o campo vazio; só grava histórico quando algo mudou.
    sincronizarNavegacao(tinhaMunicipio ? "push" : "replace");
  }

  function atualizarGraficoParaMunicipio(nome) {
    // A série de chuva é por município (series_<uf>.json), chaveada pelo nome.
    const codigo = series[nome] ? nome : null;
    const rotulo = document.getElementById("estacaoRotulo");
    document.getElementById("tituloSerie").textContent = "Chuva em " + nome;
    document.getElementById("listaMunicipios").hidden = true;

    if (!codigo) {
      document.getElementById("graficoCaixa").hidden = true;
      const vazio = document.getElementById("graficoVazio");
      vazio.hidden = false;
      vazio.innerHTML = "<strong>Sem série de chuva para " + escaparHtml(nome) + ".</strong>" +
        "A Open-Meteo não devolveu dado utilizável para este município.";
      rotulo.textContent = "";
      if (grafico) { grafico.destroy(); grafico = null; }
      return;
    }
    rotulo.textContent = series[codigo].fonte.toUpperCase();
    renderizarGrafico(codigo);
  }

  function limparGrafico() {
    if (grafico) { grafico.destroy(); grafico = null; }
    document.getElementById("graficoCaixa").hidden = true;
    document.getElementById("graficoVazio").hidden = true;
    document.getElementById("listaMunicipios").hidden = false;
    document.getElementById("tituloSerie").textContent = "Municípios com mais chuva";
    document.getElementById("estacaoRotulo").textContent = `${estado.janela}h acumuladas`;
    if (setoresGeoJSON) renderizarListaMunicipios();
  }

  const TILE_URL = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
  const RAINVIEWER_API_URL = "https://api.rainviewer.com/public/weather-maps.json";
  let promessaRadarRainViewer = null;

  // Radar RainViewer é overlay opcional (mostra chuva em andamento, sem
  // relação com os dados de setor/série): cacheia só o sucesso e, se a API
  // estiver fora do ar, o controle de camadas anuncia a ausência em vez de o
  // mapa quebrar -- coerente com "confiabilidade primeiro" (ver CONTRIBUTING.md).
  function carregarRadarRainViewer() {
    if (!promessaRadarRainViewer) {
      promessaRadarRainViewer = fetchComTimeout(RAINVIEWER_API_URL, TIMEOUT_CAMADA_VIVA_MS)
        .then(r => r.json())
        .then(dados => {
          const frames = dados.radar && dados.radar.past;
          if (!frames || !frames.length) { console.warn("RainViewer respondeu sem quadros de radar, camada de radar omitida"); return null; }
          const ultimo = frames[frames.length - 1];
          // Esquema de cor 6 = paleta clássica de radar (verde/amarelo/vermelho);
          // o esquema 2 (padrão da RainViewer) é um azul apagado, quase invisível
          // sobre o basemap neutralizado em cinza (ver style.css).
          return `${dados.host}${ultimo.path}/256/{z}/{x}/{y}/6/1_1.png`;
        })
        .catch(e => { console.warn("RainViewer indisponível, camada de radar omitida:", e); return null; })
        // Só o sucesso fica em cache. Guardar a falha congelava a camada como
        // ausente até o usuário recarregar a página; assim a próxima montagem do
        // mapa (troca de UF, Voltar/Avançar) tenta de novo e a camada volta sozinha.
        .then(r => { if (!r) promessaRadarRainViewer = null; return r; });
    }
    return promessaRadarRainViewer;
  }

  const REALEARTH_GLM_URL = "https://realearth.ssec.wisc.edu/api/products?products=glmgroupdensity";
  const GLM_IDADE_MAXIMA_MS = 30 * 60 * 1000;
  let promessaRaiosGlm = null;

  // Densidade de raios do GOES-19 GLM, já em tiles, pelo RealEarth (SSEC/Univ.
  // de Wisconsin). É raio total (nuvem-solo + intranuvem) a ~8 km, não ponto de
  // impacto: indica tempestade convectiva ativa. Mesmo molde do radar; além de
  // falha de rede, omite a camada se o último quadro for velho -- fonte que para
  // de ingerir continua respondendo 200 (ver CONTRIBUTING.md).
  function carregarRaiosGlm() {
    if (!promessaRaiosGlm) {
      promessaRaiosGlm = fetchComTimeout(REALEARTH_GLM_URL, TIMEOUT_CAMADA_VIVA_MS)
        .then(r => r.json())
        .then(dados => {
          const times = dados[0] && dados[0].times;
          if (!times || !times.length) { console.warn("RealEarth respondeu sem quadros de GLM, camada de raios omitida"); return null; }
          const ultimo = times[times.length - 1];
          // Vai na URL do tile: sem string quase válida.
          if (!/^\d{8}\.\d{6}$/.test(ultimo)) { console.warn("Quadro de GLM com formato inesperado:", ultimo); return null; }
          const [data, hhmmss] = ultimo.split(".");  // "AAAAMMDD.HHMMSS", UTC
          const quadro = new Date(Date.UTC(+data.slice(0, 4), +data.slice(4, 6) - 1, +data.slice(6, 8),
            +hhmmss.slice(0, 2), +hhmmss.slice(2, 4)));
          // `!(<=)` e não `>`: quadro inválido dá NaN, e NaN > x é false.
          if (!(Date.now() - quadro <= GLM_IDADE_MAXIMA_MS)) {
            console.warn("Último quadro de GLM mais velho que o limite, camada de raios omitida:", ultimo);
            return null;
          }
          return {
            // Data/hora fixas na URL: o produto muda a cada minuto e, sem elas,
            // tiles do mesmo mapa podem vir de quadros diferentes.
            url: `https://realearth.ssec.wisc.edu/tiles/glmgroupdensity/${data}/${hhmmss}/{z}/{x}/{y}.png`,
            hora: quadro.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }),
          };
        })
        .catch(e => { console.warn("RealEarth indisponível, camada de raios omitida:", e); return null; })
        // Idem ao radar: cacheia o sucesso, nunca a falha -- vale para os quatro
        // caminhos que devolvem null (rede, sem quadros, formato, quadro velho).
        .then(r => { if (!r) promessaRaiosGlm = null; return r; });
    }
    return promessaRaiosGlm;
  }

  const INMET_AVISOS_URL = "https://apiprevmet3.inmet.gov.br/avisos/ativos";
  const TIMEOUT_INMET_MS = 8000;
  let promessaAvisosInmet = null;
  let controleCamadas = null;
  let camadaAvisosInmet = null;
  let camadasAvisoPorId = {};

  // Avisos meteorológicos oficiais do INMET (a mesma API que alimenta o
  // alerta-as.inmet.gov.br). A resposta já traz o polígono como GeoJSON (em
  // string) e a cor oficial da severidade, então não há aqui tabela de cores
  // nem parser de CAP. Buscado uma vez por sessão (trocar de UF só re-filtra).
  //
  // Resolve com a lista de features, ou com `null` quando a API não responde,
  // devolve erro ou devolve 200 com corpo inesperado -- um .gov.br fora do ar
  // responde 200 com HTML de portal (ver CONTRIBUTING.md). "Indisponível" e "nenhum
  // aviso" são estados diferentes na interface, então não podem virar o mesmo
  // `[]` aqui.
  function carregarAvisosInmet() {
    if (!promessaAvisosInmet) {
      promessaAvisosInmet = fetchComTimeout(INMET_AVISOS_URL, TIMEOUT_INMET_MS)
        .then(r => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
        .then(dados => {
          if (!dados || !Array.isArray(dados.hoje) || !Array.isArray(dados.futuro)) {
            throw new Error("corpo inesperado");
          }
          // Polígono ilegível não esconde o aviso: ele continua na lista, só não
          // vai para o mapa. Esconder aviso oficial é pior que mostrar um a mais.
          return [...dados.hoje, ...dados.futuro].map(aviso => {
            let geometry = null;
            try { geometry = JSON.parse(aviso.poligono); } catch (e) { /* sem polígono */ }
            return { type: "Feature", geometry, properties: aviso };
          });
        })
        .catch(e => { console.warn("Avisos INMET indisponíveis:", e); return null; });
    }
    return promessaAvisosInmet;
  }

  // escaparHtml() serializa via textContent, que não escapa aspas duplas: uma cor
  // vinda da API não pode ir crua para um atributo style nem para o Leaflet.
  const COR_HEX = /^#[0-9a-fA-F]{3,8}$/;
  function corAviso(valor) {
    const cor = String(valor == null ? "" : valor).trim();
    return COR_HEX.test(cor) ? cor : token("--sinal");
  }

  // ------------------------------------------------- avisos: escopo e dia
  // Macrorregiões do IBGE. A API traz um campo `regioes`, mas é o conjunto de
  // regiões que o aviso toca -- não serve para saber a região da UF selecionada.
  const REGIOES_UF = {
    "Norte": ["ac", "am", "ap", "pa", "ro", "rr", "to"],
    "Nordeste": ["al", "ba", "ce", "ma", "pb", "pe", "pi", "rn", "se"],
    "Centro-Oeste": ["df", "go", "mt", "ms"],
    "Sudeste": ["es", "mg", "rj", "sp"],
    "Sul": ["pr", "rs", "sc"],
  };
  const ORDEM_SEVERIDADE = ["Grande Perigo", "Perigo", "Perigo Potencial"];
  const UM_DIA_MS = 86400000;

  let escopoAvisos = "uf";
  let diaAvisos = "todos";
  let avisosInmetTodos = null;   // features | null (indisponível)
  let avisosInmetCarregou = false;

  function regiaoDaUf(uf) {
    return Object.keys(REGIOES_UF).find(r => REGIOES_UF[r].includes(uf)) || null;
  }

  // `inicio`/`fim` vêm como "AAAA-MM-DD HH:MM" no horário de Brasília, sem fuso no
  // texto (confirmado na API em 2026-10-23). Brasília não tem horário de verão
  // desde 2019, então -03:00 é fixo.
  function dataAvisoInmet(texto) {
    if (typeof texto !== "string") return null;
    const casou = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(texto);
    return casou ? dataValida(`${casou[1]}T${casou[2]}:00-03:00`) : null;
  }

  // en-CA devolve AAAA-MM-DD: compara como string e é o próprio value do select.
  function diaBrasilia(d) {
    return d.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  }

  function rotuloDia(chave) {
    if (chave === diaBrasilia(new Date())) return "Hoje";
    if (chave === diaBrasilia(new Date(Date.now() + UM_DIA_MS))) return "Amanhã";
    const d = dataValida(`${chave}T12:00:00-03:00`);
    if (!d) return chave;
    return d.toLocaleDateString("pt-BR", {
      timeZone: "America/Sao_Paulo", weekday: "short", day: "2-digit", month: "2-digit",
    }).replace(/\.,?/g, "").trim();
  }

  function ufsDoEscopo() {
    if (escopoAvisos === "brasil") return null;   // null = sem filtro de UF
    if (escopoAvisos === "regiao") {
      const regiao = regiaoDaUf(UF);
      if (regiao) return REGIOES_UF[regiao];
    }
    return [UF];
  }

  function rotuloEscopo() {
    if (escopoAvisos === "brasil") return "o Brasil";
    if (escopoAvisos === "regiao") return regiaoDaUf(UF) || UF.toUpperCase();
    return UF.toUpperCase();
  }

  function fraseDia() {
    if (diaAvisos === "todos") return "";
    const rotulo = rotuloDia(diaAvisos);
    if (rotulo === "Hoje" || rotulo === "Amanhã") return " " + rotulo.toLowerCase();
    return ` em ${rotulo}`;
  }

  function noEscopo(aviso, ufs) {
    if (!ufs) return true;
    const texto = String(aviso.municipios || "");
    return ufs.some(uf => texto.includes(` - ${uf.toUpperCase()} (`));
  }

  // "Nome - UF (geocode),..." -- nomes de município não têm vírgula, então o
  // split por vírgula basta para contar quantos entram no recorte atual.
  function municipiosNoEscopo(aviso, ufs) {
    const itens = String(aviso.municipios || "").split(",").filter(t => t.trim());
    if (!ufs) return itens.length;
    return itens.filter(t => ufs.some(uf => t.includes(` - ${uf.toUpperCase()} (`))).length;
  }

  function avisosFiltrados() {
    if (!Array.isArray(avisosInmetTodos)) return [];
    const ufs = ufsDoEscopo();
    return avisosInmetTodos
      .filter(f => {
        const p = f.properties;
        if (!noEscopo(p, ufs)) return false;
        if (diaAvisos === "todos") return true;
        const ini = dataAvisoInmet(p.inicio);
        const fim = dataAvisoInmet(p.fim);
        // Data irreconhecível fica fora só do filtro de dia; em "Todos" o aviso
        // continua na lista, com o texto cru.
        if (!ini || !fim) return false;
        return diaBrasilia(ini) <= diaAvisos && diaAvisos <= diaBrasilia(fim);
      })
      .sort((a, b) => {
        const posicao = s => {
          const i = ORDEM_SEVERIDADE.indexOf(s);
          return i < 0 ? ORDEM_SEVERIDADE.length : i;
        };
        const d = posicao(a.properties.severidade) - posicao(b.properties.severidade);
        if (d !== 0) return d;
        return String(a.properties.inicio || "").localeCompare(String(b.properties.inicio || ""));
      });
  }

  function prepararFiltrosAvisos() {
    const selEscopo = document.getElementById("escopoAvisos");
    const selDia = document.getElementById("diaAvisos");
    if (!selEscopo || !selDia) return;

    const regiao = regiaoDaUf(UF);
    if (escopoAvisos === "regiao" && !regiao) escopoAvisos = "uf";
    const opcoes = [["uf", `Esta UF (${UF.toUpperCase()})`]];
    if (regiao) opcoes.push(["regiao", `Região (${regiao})`]);
    opcoes.push(["brasil", "Brasil"]);
    selEscopo.innerHTML = opcoes
      .map(([v, r]) => `<option value="${v}">${escaparHtml(r)}</option>`).join("");
    selEscopo.value = escopoAvisos;

    // Dias de todos os avisos, não só do escopo atual: o seletor não deve sumir
    // com um dia só porque o recorte de agora não tem aviso nele.
    const hoje = diaBrasilia(new Date());
    const dias = new Set([hoje, diaBrasilia(new Date(Date.now() + UM_DIA_MS))]);
    (Array.isArray(avisosInmetTodos) ? avisosInmetTodos : []).forEach(f => {
      const ini = dataAvisoInmet(f.properties.inicio);
      const fim = dataAvisoInmet(f.properties.fim);
      if (!ini) return;
      const fimDia = fim ? diaBrasilia(fim) : diaBrasilia(ini);
      // Percorre dia a dia ancorado ao meio-dia (um passo de 24h a partir da hora
      // de início pularia o último dia quando o aviso termina de manhã).
      const inicioMeioDia = dataValida(`${diaBrasilia(ini)}T12:00:00-03:00`);
      for (let t = inicioMeioDia.getTime(), i = 0; i < 15; t += UM_DIA_MS, i++) {
        const chave = diaBrasilia(new Date(t));
        dias.add(chave);
        if (chave >= fimDia) break;
      }
    });
    const ordenados = [...dias].filter(d => d >= hoje).sort();
    if (diaAvisos !== "todos" && !ordenados.includes(diaAvisos)) diaAvisos = "todos";
    selDia.innerHTML = `<option value="todos">Todos</option>` +
      ordenados.map(d => `<option value="${d}">${escaparHtml(rotuloDia(d))}</option>`).join("");
    selDia.value = diaAvisos;
  }

  function periodoAviso(p) {
    const ini = dataAvisoInmet(p.inicio);
    const fim = dataAvisoInmet(p.fim);
    if (!ini || !fim) return `${escaparHtml(p.inicio || "?")} &rarr; ${escaparHtml(p.fim || "?")}`;
    return `${escaparHtml(formatarBrasilia(ini))} &rarr; ${escaparHtml(formatarBrasilia(fim))}`;
  }

  function renderizarListaAvisos() {
    const lista = document.getElementById("listaAvisos");
    const vazio = document.getElementById("avisosVazio");
    const contagem = document.getElementById("contagemAvisos");
    if (!lista || !vazio || !contagem) return;

    const mostrarAviso = html => {
      lista.innerHTML = "";
      vazio.hidden = false;
      vazio.innerHTML = html;
    };

    if (!avisosInmetCarregou) {
      contagem.textContent = "";
      contagem.classList.remove("viva");
      mostrarAviso("Carregando avisos do INMET&hellip;");
      return;
    }
    // Fonte fora do ar: estado próprio, distinto de "nenhum aviso". O resto do
    // painel não depende dessa API e segue funcionando.
    if (!Array.isArray(avisosInmetTodos)) {
      contagem.textContent = "—";
      contagem.classList.remove("viva");
      mostrarAviso("<strong>Avisos do INMET indisponíveis agora.</strong>" +
        "O resto do painel não depende dessa fonte. Recarregue mais tarde para tentar de novo.");
      return;
    }

    const avisos = avisosFiltrados();
    const ufs = ufsDoEscopo();
    contagem.textContent = String(avisos.length);
    contagem.classList.toggle("viva", avisos.length > 0);
    if (!avisos.length) {
      mostrarAviso(`<strong>Nenhum aviso do INMET para ${escaparHtml(rotuloEscopo())}` +
        `${escaparHtml(fraseDia())}.</strong>` +
        "A fonte respondeu: não há aviso ativo nesse recorte.");
      return;
    }
    vazio.hidden = true;
    lista.innerHTML = avisos.map(f => {
      const p = f.properties;
      const cor = corAviso(p.aviso_cor);
      const n = municipiosNoEscopo(p, ufs);
      return `<li data-aviso="${Number(p.id)}" tabindex="0" role="button">` +
        `<span class="faixa" style="background:${cor}"></span>` +
        `<span class="aviso-corpo">` +
        `<span class="aviso-linha"><span class="tipo">${escaparHtml(p.descricao)}</span>` +
        `<span class="severidade" style="background:${cor}">${escaparHtml(p.severidade)}</span></span>` +
        `<span class="periodo">${periodoAviso(p)}</span>` +
        `<span class="abrangencia">${n} município${n === 1 ? "" : "s"} no recorte</span>` +
        `</span></li>`;
    }).join("");
  }

  function aplicarFiltrosAvisos() {
    renderizarListaAvisos();
    redesenharCamadaAvisos();
  }

  // A camada do mapa segue exatamente o recorte da lista: dois recortes
  // diferentes na mesma tela se contradiriam.
  function redesenharCamadaAvisos() {
    if (!mapa || !controleCamadas) return;
    // Nasce desligada: somados, os polígonos do INMET cobriam o mapa inteiro e
    // escondiam os setores. A lista ao lado mostra os avisos, e clicar num
    // deles liga a camada (enquadrarAviso).
    const estavaVisivel = camadaAvisosInmet ? mapa.hasLayer(camadaAvisosInmet) : false;
    if (camadaAvisosInmet) {
      controleCamadas.removeLayer(camadaAvisosInmet);
      mapa.removeLayer(camadaAvisosInmet);
      camadaAvisosInmet = null;
    }
    camadasAvisoPorId = {};
    const features = avisosFiltrados().filter(f => f.geometry);
    if (!features.length) return;
    camadaAvisosInmet = L.geoJSON({ type: "FeatureCollection", features }, {
      pane: "avisosInmet",
      // Preenchimento leve: os avisos se sobrepõem e, somados, pintavam o estado inteiro.
      style: f => ({ color: corAviso(f.properties.aviso_cor), weight: 1.5, fillOpacity: 0.06 }),
      onEachFeature: (f, camada) => {
        camadasAvisoPorId[Number(f.properties.id)] = camada;
        camada.bindPopup(popupAvisoInmet(f.properties), { maxWidth: 340 });
        // Celular: o aviso cobre meio estado e engolia o toque num setor de 2 px.
        // Setor a até RAIO_TOQUE_PX do dedo ganha do popup do aviso.
        camada.on("click", ev => {
          if (!ehCelular()) return;
          const num = setorMaisProximoDoToque(ev.containerPoint, RAIO_TOQUE_PX);
          if (!num) { fecharCartaoSetor(); return; }
          camada.closePopup();
          abrirCartaoSetor(num);
        });
      },
    });
    controleCamadas.addOverlay(camadaAvisosInmet, `Avisos INMET (${features.length})`);
    if (estavaVisivel) camadaAvisosInmet.addTo(mapa);
  }

  function enquadrarAviso(id) {
    const camada = camadasAvisoPorId[id];
    if (!mapa || !camada) return;
    if (!mapa.hasLayer(camadaAvisosInmet)) camadaAvisosInmet.addTo(mapa);
    mapa.fitBounds(camada.getBounds(), { padding: [20, 20] });
    camada.openPopup();
  }

  function ligarFiltrosAvisos() {
    const selEscopo = document.getElementById("escopoAvisos");
    const selDia = document.getElementById("diaAvisos");
    const lista = document.getElementById("listaAvisos");
    if (!selEscopo || !selDia || !lista) return;
    selEscopo.addEventListener("change", () => { escopoAvisos = selEscopo.value; aplicarFiltrosAvisos(); });
    selDia.addEventListener("change", () => { diaAvisos = selDia.value; aplicarFiltrosAvisos(); });
    const abrir = ev => {
      const li = ev.target.closest("li[data-aviso]");
      if (li) enquadrarAviso(Number(li.dataset.aviso));
    };
    lista.addEventListener("click", abrir);
    lista.addEventListener("keydown", ev => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      abrir(ev);
    });
    renderizarListaAvisos();
  }

  function popupAvisoInmet(a) {
    const itens = lista => (lista || [])
      .map(t => `<li>${escaparHtml(String(t).trim())}</li>`).join("");
    return `<strong>${escaparHtml(a.descricao)}</strong><br>` +
      `<span style="color:${corAviso(a.aviso_cor)};font-weight:600">${escaparHtml(a.severidade)}</span>` +
      `<div>${escaparHtml(a.inicio)} &rarr; ${escaparHtml(a.fim)}</div>` +
      (a.riscos && a.riscos.length ? `<ul>${itens(a.riscos)}</ul>` : "") +
      (a.instrucoes && a.instrucoes.length
        ? `<strong>O que fazer</strong><ul>${itens(a.instrucoes)}</ul>` : "") +
      `<small>Aviso oficial do INMET</small>`;
  }

  function inicializarMapa() {
    clearTimeout(idAgendaSetoresCompleto);
    if (mapa) {
      // Leaflet 1.9.4 agenda o fim da animação de zoom num setTimeout de 250ms que
      // remove() não cancela; se o mapa for recriado nesse intervalo (Voltar/Avançar
      // rápido, troca de UF logo após um fitBounds), o handler roda sobre o mapa
      // removido e lança "_leaflet_pos". O handler sai cedo sem _animatingZoom.
      mapa._animatingZoom = false;
      mapa.remove();
      mapa = null; camadaSetores = null; camadaChoropleth = null; camadaSetoresTodos = null;
      // Camada e índice de avisos pertencem ao mapa que acabou de sair.
      controleCamadas = null; camadaAvisosInmet = null; camadasAvisoPorId = {};
    }
    mapa = L.map("mapa");
    recorteEnquadrado = null;  // mapa novo nasce sem vista: o próximo render enquadra
    // Base neutralizada por filtro CSS (ver .leaflet-tile-pane no style.css): o
    // basemap é fundo, o dado é figura, nos dois temas e sem depender de chave.
    L.tileLayer(TILE_URL, {
      attribution: "© OpenStreetMap", maxZoom: 19,
    }).addTo(mapa);

    // Os polígonos do INMET são enormes (chegam a cobrir meia região) e têm
    // preenchimento, então vão numa pane abaixo da overlayPane (400): assim os
    // setores continuam visíveis e clicáveis por cima dos avisos.
    mapa.createPane("avisosInmet").style.zIndex = 350;
    // Camadas raster de overlay (raios, radar): acima do tilePane (200), cujo
    // filtro cinza do basemap (style.css) apagaria as cores, e abaixo dos
    // avisos (350) e dos setores (400).
    mapa.createPane("sobreposicoes").style.zIndex = 250;

    const legenda = L.control({ position: "bottomleft" });
    legenda.onAdd = function () {
      // A legenda nasce recolhida em qualquer tela: aberta, cobria boa parte do
      // mapa. Fechada, o botão já mostra as amostras dos graus presentes.
      const caixa = L.DomUtil.create("div", "legenda recolhida");
      caixa.innerHTML =
        `<button type="button" class="legenda-alternar" aria-expanded="false"></button>` +
        `<div class="legenda-conteudo"></div>`;
      legendaDiv = caixa.querySelector(".legenda-conteudo");
      atualizarLegenda();
      L.DomEvent.disableClickPropagation(caixa);
      L.DomEvent.disableScrollPropagation(caixa);
      caixa.addEventListener("click", ev => {
        const alternar = ev.target.closest("button.legenda-alternar");
        if (alternar) {
          const fechada = caixa.classList.toggle("recolhida");
          alternar.setAttribute("aria-expanded", String(!fechada));
          return;
        }
        const porFonte = ev.target.closest("button[data-fonte]");
        if (porFonte) { alternarFonte(porFonte.dataset.fonte); return; }
        const porSob = ev.target.closest("button[data-sob]");
        if (porSob) { escolherSobreposicao(porSob.dataset.sob); return; }
        const botao = ev.target.closest("button[data-filtro]");
        if (botao) alternarFiltro(botao.dataset.filtro);
      });
      return caixa;
    };
    legenda.addTo(mapa);

    criarToolbar().addTo(mapa);

    camadaSetoresTodos = L.layerGroup();
    const overlays = { "Setores do estado inteiro": camadaSetoresTodos };
    // Recolhido num botão: aberto, o controle ocupava o canto do mapa o tempo todo.
    controleCamadas = L.control.layers(null, overlays, { position: "topright", collapsed: true }).addTo(mapa);

    const mapaDesteInit = mapa;

    // Camada viva que não veio sumia do controle sem deixar rastro: quem procura
    // a caixa de raios não distinguia "fonte fora do ar" de "dashboard quebrado"
    // -- o aviso ficava só no console. Anuncia a ausência no próprio controle.
    function anunciarCamadaAusente(nome) {
      const caixa = controleCamadas && controleCamadas.getContainer();
      if (!caixa) return;
      const aviso = L.DomUtil.create("div", "camada-ausente", caixa);
      aviso.textContent = `${nome}: fonte sem dado agora`;
      aviso.title = "A fonte externa não respondeu ou não tem quadro recente. Detalhes no console.";
    }

    carregarRadarRainViewer().then(urlTemplate => {
      // `mapa` pode já ter sido recriado (troca de UF, Voltar/Avançar) antes
      // da RainViewer responder; nesse caso o controle antigo não existe mais.
      if (mapa !== mapaDesteInit) return;
      if (!urlTemplate) return anunciarCamadaAusente("Chuva agora (radar)");
      // maxNativeZoom: a RainViewer devolve uma tile "Zoom Level Not Supported" (200 OK,
      // mas é uma imagem de aviso) acima do zoom 7 (antes era 12); sem o teto o
      // Leaflet pediria essas tiles como se fossem dado real. Acima de 7 ele amplia a
      // última tile nativa em vez de buscar uma nova.
      const camadaRadar = L.tileLayer(urlTemplate, {
        opacity: 0.6, attribution: "© RainViewer", maxNativeZoom: 7, pane: "sobreposicoes",
      });
      controleCamadas.addOverlay(camadaRadar, "Chuva agora (radar)");
    });

    carregarRaiosGlm().then(raios => {
      if (mapa !== mapaDesteInit) return;
      if (!raios) return anunciarCamadaAusente("Raios (GLM)");
      // maxNativeZoom 5, não o 7 que o produto anuncia: nos zooms 6 e 7 o RealEarth
      // devolve boa parte dos tiles como "Size limit exceeded" (200 OK, quadrado preto
      // com texto). No 5 o pixel tem ~4,9 km, mais fino que os ~8 km do GLM: acima
      // dele o Leaflet amplia sem perder nada real.
      const camadaRaios = L.tileLayer(raios.url, {
        opacity: 0.8, maxNativeZoom: 5, pane: "sobreposicoes",
        attribution: "Raios totais (nuvem-solo + intranuvem) · GOES-19 GLM/NOAA via SSEC RealEarth",
      });
      controleCamadas.addOverlay(camadaRaios, `Raios (GLM, ${raios.hora})`);
    });

    // A busca é cacheada por sessão: trocar de UF cai no `then` de novo e só
    // refaz o recorte (escopo "Região" acompanha a UF nova sem rede).
    carregarAvisosInmet().then(features => {
      avisosInmetTodos = features;
      avisosInmetCarregou = true;
      if (mapa !== mapaDesteInit) return;
      prepararFiltrosAvisos();
      aplicarFiltrosAvisos();
    });

    mapa.on("overlayadd", ev => {
      if (ev.name === "Setores do estado inteiro") { renderizarSetoresCompletoEstado(); atualizarLegenda(); }
    });
    mapa.on("overlayremove", ev => {
      if (ev.name === "Setores do estado inteiro") { camadaSetoresTodos.clearLayers(); atualizarLegenda(); }
    });
    // Celular: o toque seleciona o setor mais próximo do dedo (até 24 px), mesmo
    // que o polígono tenha 2 px na tela. Tocar longe de setor fecha o cartão.
    mapa.on("click", ev => {
      if (!ehCelular()) return;
      const num = setorMaisProximoDoToque(ev.containerPoint, RAIO_TOQUE_PX);
      if (num) abrirCartaoSetor(num);
      else fecharCartaoSetor();
    });
    marcadorAparelho = null;
    desenharPosicaoAparelho();

    document.dispatchEvent(new CustomEvent("orca:mapa-criado"));
  }

  /* --------------------------------------------- cartão do setor (celular) */

  const RAIO_TOQUE_PX = 24;
  let posicaoDoAparelho = null;
  let marcadorAparelho = null;
  let destaqueSetor = null;

  function ehCelular() {
    return Boolean(window.ORCA.movel?.ehCelular());
  }

  // Anéis de um polígono do Leaflet (Polygon ou MultiPolygon) como listas de LatLng.
  function aneisDe(latlngs) {
    if (!Array.isArray(latlngs) || !latlngs.length) return [];
    if (latlngs[0] instanceof L.LatLng) return [latlngs];
    return latlngs.flatMap(aneisDe);
  }

  function setorMaisProximoDoToque(pontoTela, raioPx) {
    if (!camadaSetores) return null;
    let melhor = null;
    let menor = Infinity;
    const visitar = camada => {
      if (camada.eachLayer && !camada.feature) { camada.eachLayer(visitar); return; }
      if (!camada.feature) return;
      // Setor de ponto (circleMarker): distância do dedo ao próprio ponto. Sem
      // isto os 629 pontos do Recife e de Contagem não abririam cartão nenhum
      // no celular, porque não têm anéis para medir.
      if (!camada.getLatLngs && camada.getLatLng) {
        const centro = mapa.latLngToContainerPoint(camada.getLatLng());
        const d = Math.hypot(pontoTela.x - centro.x, pontoTela.y - centro.y);
        if (d < menor) { menor = d; melhor = camada.feature.properties.num_setor; }
        return;
      }
      if (!camada.getLatLngs) return;
      const caixa = camada.getBounds();
      const no = mapa.latLngToContainerPoint(caixa.getNorthWest());
      const se = mapa.latLngToContainerPoint(caixa.getSouthEast());
      if (pontoTela.x < no.x - raioPx || pontoTela.x > se.x + raioPx ||
          pontoTela.y < no.y - raioPx || pontoTela.y > se.y + raioPx) return;
      const aneis = aneisDe(camada.getLatLngs()).map(anel => anel.map(ll => mapa.latLngToContainerPoint(ll)));
      const d = window.ORCA.calculo.distanciaPontoPoligonoPx(pontoTela, aneis);
      if (d < menor) { menor = d; melhor = camada.feature.properties.num_setor; }
    };
    camadaSetores.eachLayer(visitar);
    return menor <= raioPx ? melhor : null;
  }

  function featureDoSetor(num) {
    return setoresGeoJSON?.features.find(f => f.properties.num_setor === num) || null;
  }

  function formatarDistancia(metros) {
    if (metros < 1000) return `${Math.round(metros)} m`;
    return `${(metros / 1000).toFixed(1).replace(".", ",")} km`;
  }

  /* Estado e frase-resposta do setor no critério atual. */
  function respostaDoSetor(p) {
    const campo = estado.janela === 24 ? "chuva_24h" : "chuva_72h";
    const chuva = p[campo];
    const trajetoria = previsao ? previsao[p.num_setor] : null;
    if (typeof chuva !== "number") {
      return { classe: "sem-dado", frase: "Sem dado de chuva para este setor agora.", chuva };
    }
    if (chuva >= estado.limiar) {
      return { classe: "acima", frase: `Acima do limiar: ${formatarMm(chuva)} mm em ${estado.janela}h.`, chuva };
    }
    if (!trajetoria) {
      return { classe: "abaixo", frase: "Abaixo do limiar. Previsão indisponível para este setor.", chuva };
    }
    const quando = primeiroPontoQueCruza(trajetoria, estado.limiar);
    if (quando) {
      const horas = Math.max(0, Math.round((Date.parse(quando) - Date.now()) / 3600000));
      return {
        classe: "previsto",
        frase: `Passa do limiar por volta de ${formatarBrasilia(new Date(quando))} (em ~${horas}h).`,
        chuva,
      };
    }
    return { classe: "abaixo", frase: "Abaixo do limiar e sem previsão de passar nas próximas 72h.", chuva };
  }

  /* Proveniência e relação com a CPRM na ficha do setor. Com uma fonte só (o
     estado de hoje) a ficha fica como sempre foi. */
  function linhasProveniencia(p) {
    const linhas = [];
    const fonte = infoFonte(p.bl_fonte || ID_CPRM);
    if (fontesDaUf.length > 1 || !ehCprm(p.bl_fonte)) {
      linhas.push(["Fonte", fonte.nome || rotuloFonte(p.bl_fonte)]);
    }
    if (p.orgao_exec) linhas.push(["Órgão", p.orgao_exec]);
    if (p.bl_produto) linhas.push(["Produto", PRODUTO[p.bl_produto] || p.bl_produto]);
    if (fonte.licenca) linhas.push(["Licença", fonte.licenca]);
    else if (p.bl_licenca) linhas.push(["Licença", p.bl_licenca]);
    // `bl_sob_cp` nulo é "não se aplica" (o setor é da própria CPRM), e não
    // "não sobrepõe": são respostas diferentes e a ficha diz qual é.
    if (!ehCprm(p.bl_fonte)) {
      const frac = typeof p.bl_cp_frac === "number" ? ` (${Math.round(p.bl_cp_frac * 100)}% da área)` : "";
      linhas.push(["Também mapeado pela CPRM",
        p.bl_sob_cp === true ? `sim${frac}` : p.bl_sob_cp === false ? "não" : "não conferido"]);
      if (repetidoNaCprm(p)) {
        linhas.push(["Na contagem", "não somado: mais da metade da área já está mapeada pela CPRM"]);
      }
    }
    if (!linhas.length) return "";
    return `<dl class="cartao-ficha">` + linhas.map(([rotulo, valor]) =>
      `<dt>${escaparHtml(rotulo)}</dt><dd>${escaparHtml(valor)}</dd>`).join("") + `</dl>`;
  }

  // Vocabulário de produto do BELUGA, em português corrente.
  const PRODUTO = {
    setorizacao_risco: "setorização de risco",
    area_risco_sem_grau: "área de risco, sem grau",
    ponto_risco: "ponto de risco",
    suscetibilidade: "suscetibilidade",
  };

  function abrirCartaoSetor(num, { enquadrar = false } = {}) {
    const feature = featureDoSetor(num);
    const cartao = document.getElementById("cartaoSetor");
    if (!feature || !cartao) return;
    const p = feature.properties;
    const centro = L.geoJSON(feature).getBounds().getCenter();
    const r = respostaDoSetor(p);
    const distancia = posicaoDoAparelho
      ? ` · a ${formatarDistancia(L.latLng(posicaoDoAparelho).distanceTo(centro))} de você` : "";
    const rota = `https://www.google.com/maps/dir/?api=1&destination=${centro.lat.toFixed(6)},${centro.lng.toFixed(6)}`;
    cartao.innerHTML =
      `<div class="cartao-alca" data-alca><span></span></div>` +
      `<div class="cartao-topo"><div>` +
        `<h3>${escaparHtml(p.munic)}</h3>` +
        `<p class="cartao-meta"><span class="mono">${escaparHtml(p.num_setor)}</span> · Grau ${escaparHtml(rotuloGrau(p.grau_risco))}${distancia}</p>` +
      `</div><button type="button" class="cartao-fechar" data-fechar aria-label="Fechar">` +
        `<svg class="icone"><use href="icons/sprite.svg#icon-x"></use></svg></button></div>` +
      `<div class="cartao-numeros">` +
        `<div><small>Chuva ${estado.janela}h</small><b>${typeof r.chuva === "number" ? formatarMm(r.chuva) + " mm" : "—"}</b></div>` +
        `<div><small>Limiar</small><b>${estado.limiar} mm</b></div>` +
      `</div>` +
      `<p class="cartao-resposta ${r.classe}">${escaparHtml(r.frase)}</p>` +
      linhasProveniencia(p) +
      `<div class="cartao-acoes">` +
        `<button type="button" data-compartilhar><svg class="icone"><use href="icons/sprite.svg#icon-share-2"></use></svg>Compartilhar</button>` +
        `<a class="primario" href="${rota}" target="_blank" rel="noopener"><svg class="icone"><use href="icons/sprite.svg#icon-navigation"></use></svg>Rota até aqui</a>` +
      `</div>` +
      `<p class="cartao-aviso" data-aviso hidden></p>`;
    cartao.hidden = false;
    setorAberto = num;

    if (destaqueSetor) mapa.removeLayer(destaqueSetor);
    destaqueSetor = L.geoJSON(feature, {
      interactive: false,
      // Setor de ponto também precisa de destaque, e sem pointToLayer ele
      // viria como o marcador padrão do Leaflet, que a CSP bloqueia.
      pointToLayer: (f, latlng) =>
        L.circleMarker(latlng, { radius: RAIO_PONTO_PX + 4, className: "marcador-ponto" }),
      style: { color: token("--agua"), weight: 3, fill: false },
    }).addTo(mapa);
    if (enquadrar) mapa.fitBounds(destaqueSetor.getBounds(), { maxZoom: 16, padding: [48, 48] });
    sincronizarNavegacao("replace");
  }

  function fecharCartaoSetor(sincronizar = true) {
    const cartao = document.getElementById("cartaoSetor");
    if (cartao) { cartao.hidden = true; cartao.style.transform = ""; }
    if (destaqueSetor && mapa) { mapa.removeLayer(destaqueSetor); }
    destaqueSetor = null;
    if (!setorAberto) return;
    setorAberto = "";
    if (sincronizar) sincronizarNavegacao("replace");
  }

  async function compartilharSetor(cartao) {
    const url = location.href;
    const aviso = cartao.querySelector("[data-aviso]");
    const mostrar = texto => {
      aviso.textContent = texto;
      aviso.hidden = false;
      setTimeout(() => { aviso.hidden = true; }, 4000);
    };
    if (navigator.share) {
      try {
        await navigator.share({ title: `ORCA — setor ${setorAberto}`, url });
        return;
      } catch (e) {
        if (e && e.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      mostrar("Link copiado.");
    } catch (e) {
      mostrar(`Copie o link: ${url}`);
    }
  }

  function ligarCartaoSetor() {
    const cartao = document.getElementById("cartaoSetor");
    cartao.addEventListener("click", ev => {
      if (ev.target.closest("[data-fechar]")) fecharCartaoSetor();
      else if (ev.target.closest("[data-compartilhar]")) compartilharSetor(cartao);
    });
    // Arrastar a alça para baixo fecha, como a gaveta.
    let inicioY = null;
    cartao.addEventListener("pointerdown", ev => {
      if (!ev.target.closest("[data-alca]")) return;
      inicioY = ev.clientY;
      cartao.setPointerCapture(ev.pointerId);
    });
    cartao.addEventListener("pointermove", ev => {
      if (inicioY !== null) cartao.style.transform = `translateY(${Math.max(0, ev.clientY - inicioY)}px)`;
    });
    const soltar = ev => {
      if (inicioY === null) return;
      const dy = ev.clientY - inicioY;
      inicioY = null;
      cartao.style.transform = "";
      if (dy > 80) fecharCartaoSetor();
    };
    cartao.addEventListener("pointerup", soltar);
    cartao.addEventListener("pointercancel", soltar);
    L.DomEvent.disableClickPropagation(cartao);
  }

  function desenharPosicaoAparelho() {
    if (!mapa || !posicaoDoAparelho) return;
    if (marcadorAparelho) marcadorAparelho.setLatLng(posicaoDoAparelho);
    else {
      marcadorAparelho = L.circleMarker(posicaoDoAparelho, {
        radius: 8, weight: 3, color: "#ffffff", fillColor: token("--agua"), fillOpacity: 1, interactive: false,
      }).addTo(mapa);
    }
  }

  /* Pedido de fora (lista do "Perto de mim"): troca UF e município se preciso,
     enquadra o setor e abre o cartão. Com a UF ainda carregando, fica pendente. */
  function abrirSetor(uf, munic, num) {
    const slug = slugMunicipio(munic);
    if (uf !== UF) {
      setorPendente = num;
      trocarUf(uf, slug);
      sincronizarNavegacao("push");
      return;
    }
    if (ufCarregada !== UF) {
      setorPendente = num;
      slugMunicipioPendente = slug;
      return;
    }
    if (munic !== estado.municipio) selecionarMunicipio(munic);
    abrirCartaoSetor(num, { enquadrar: true });
  }

  // Toolbar do mapa: as três ações que se quer no mapa, no mapa — voltar ao
  // estado, reenquadrar e esconder as colunas laterais.
  function criarToolbar() {
    const BOTOES = [
      ["voltar", "icon-corner-up-left", "Voltar ao estado"],
      ["enquadrar", "icon-crosshair", "Enquadrar o que está na tela"],
      ["cheio", "icon-maximize", "Tela cheia do mapa"],
    ];
    const controle = L.control({ position: "topleft" });
    controle.onAdd = function () {
      const div = L.DomUtil.create("div", "toolbar-mapa");
      div.innerHTML = BOTOES.map(([acao, icone, titulo]) =>
        `<button type="button" data-acao="${acao}" title="${titulo}" aria-label="${titulo}">` +
        `<svg class="icone"><use href="icons/sprite.svg#${icone}"></use></svg></button>`).join("");
      L.DomEvent.disableClickPropagation(div);
      div.addEventListener("click", ev => {
        const acao = ev.target.closest("button[data-acao]")?.dataset.acao;
        if (acao === "voltar") subirParaEstado();
        else if (acao === "enquadrar") enquadrarMapa();
        else if (acao === "cheio") alternarMapaCheio();
      });
      return div;
    };
    return controle;
  }

  function enquadrarMapa() {
    const camada = camadaSetores || camadaChoropleth;
    if (camada && camada.getBounds().isValid()) mapa.fitBounds(camada.getBounds(), { padding: [24, 24] });
  }

  function alternarMapaCheio() {
    document.getElementById("vistaMapa").classList.toggle("mapa-cheio");
    // O container do mapa muda de largura: sem invalidateSize o Leaflet continua
    // desenhando tiles no tamanho antigo.
    mapa.invalidateSize();
  }

  function setoresFiltrados(municipio = estado.municipio, excluirMunicipio = null) {
    const campo = estado.janela === 24 ? "chuva_24h" : "chuva_72h";
    return setoresGeoJSON.features.filter(f =>
      (!municipio || f.properties.munic === municipio) &&
      (!excluirMunicipio || f.properties.munic !== excluirMunicipio)
    ).map(f => ({ f, chuva: f.properties[campo] }));
  }

  function primeiroPontoQueCruza(trajetoria, limiar) {
    if (!trajetoria) return null;
    for (const [iso, mm] of trajetoria) {
      if (typeof mm === "number" && mm >= limiar) return iso;
    }
    return null;
  }

  function calcularAlertaPrevisto(filtrados) {
    if (!previsao) return [];
    const previsto = [];
    for (const r of filtrados) {
      const numSetor = r.f.properties.num_setor;
      // Mesmo critério do card "Em atenção" (janela atual), não sempre 72h: na
      // janela de 24h, setor com 72h acima e 24h abaixo do limiar sumia dos dois.
      if (typeof r.chuva === "number" && r.chuva >= estado.limiar) continue;
      const quando = primeiroPontoQueCruza(previsao[numSetor], estado.limiar);
      if (quando) previsto.push({ f: r.f, quando });
    }
    previsto.sort((a, b) => a.quando.localeCompare(b.quando));
    return previsto;
  }

  function calcularRecorte(municipio, excluirMunicipio = null) {
    const filtrados = setoresFiltrados(municipio, excluirMunicipio);
    const emAtencao = filtrados.filter(r => typeof r.chuva === "number" && r.chuva >= estado.limiar);
    const alertaPrevisto = calcularAlertaPrevisto(filtrados);
    return { filtrados, emAtencao, alertaPrevisto };
  }

  /* ------------------------------------------------- chuva do município agora

     "Atualizar agora" busca a chuva do município direto da Open-Meteo, no
     navegador. É UM ponto -- o centro dos setores daquele município --, porque
     a UF inteira não cabe na quota de um visitante: SP são ~900 pontos de
     grade, com 4 dias de histórico e 72h de previsão cada.

     O valor vive num bloco próprio e NÃO entra na régua, nos contadores, nas
     tabelas nem nos pins: aqueles seguem a exportação diária, que consulta o
     ponto de grade do setor, e não o centro do município. São pontos
     diferentes, então dois números para a mesma coisa confundiriam. O bloco
     diz de onde vem o seu. */

  let buscandoAgora = false;
  let consultaAgora = null;   // { nome, serie, referenciaMs }

  function centroideMunicipio(nome) {
    if (!setoresGeoJSON) return null;
    const feicoes = setoresGeoJSON.features.filter(f => f.properties.munic === nome);
    if (!feicoes.length) return null;
    const limites = L.geoJSON({ type: "FeatureCollection", features: feicoes }).getBounds();
    if (!limites.isValid()) return null;
    const centro = limites.getCenter();
    return [centro.lat, centro.lng];
  }

  function botaoAgora(rotulo) {
    return `<button type="button" id="btnAgora" class="botao-exportar">${rotulo}</button>`;
  }

  function escreverAgora(html) {
    document.getElementById("agora").innerHTML = html;
  }

  /* Chamada por `renderizarTudo`, então cobre troca de município, de janela e
     de limiar sem precisar de um gatilho em cada um. Trocar a janela recalcula
     a série que já está na mão: não refaz requisição. */
  function sincronizarAgora() {
    const bloco = document.getElementById("agora");
    bloco.hidden = !estado.municipio;
    if (!estado.municipio) { consultaAgora = null; return; }
    if (buscandoAgora) return;
    if (consultaAgora && consultaAgora.nome === estado.municipio) {
      const acumulado = chuvaAcumulada(consultaAgora.serie, consultaAgora.referenciaMs, estado.janela);
      escreverAgora(
        `<b>${formatarMm(acumulado)} mm</b> em ${estado.janela}h no centro de ` +
        `${escaparHtml(estado.municipio)} · observação até ` +
        `${carimbo(new Date(consultaAgora.referenciaMs).toISOString())} · ${botaoAgora("Atualizar")}` +
        `<div class="agora-nota">Consultado agora, no seu navegador. O mapa e as tabelas seguem a ` +
        `exportação diária, que usa o ponto de grade de cada setor.</div>`
      );
      return;
    }
    consultaAgora = null;
    escreverAgora(
      `${botaoAgora("Atualizar agora")}` +
      `<span class="agora-nota">chuva do centro de ${escaparHtml(estado.municipio)}, ` +
      `direto da Open-Meteo</span>`
    );
  }

  async function atualizarAgora() {
    if (buscandoAgora || !estado.municipio) return;
    const nome = estado.municipio;
    const centro = centroideMunicipio(nome);
    if (!centro) {
      escreverAgora(`<span class="agora-erro">Nenhum setor com geometria neste município.</span>`);
      return;
    }

    buscandoAgora = true;
    escreverAgora(`<span class="agora-nota">Consultando a Open-Meteo&hellip;</span>`);
    try {
      const serie = await buscarChuvaOpenMeteo(centro[0], centro[1]);
      // Trocar de município no meio da busca descarta o resultado: ele não é
      // deste recorte.
      if (estado.municipio !== nome) return;
      const referenciaMs = referenciaObservada(serie, Date.now());
      consultaAgora = { nome, serie, referenciaMs };
      // Desliga a flag ANTES de renderizar: `sincronizarAgora` tem um guard
      // `if (buscandoAgora) return`, para a troca de janela não apagar o
      // "Consultando…" no meio da busca -- e esse guard engoliria o resultado.
      buscandoAgora = false;
      sincronizarAgora();
    } catch (erro) {
      if (estado.municipio !== nome) return;
      // Falha aqui não toca em nada do painel: o dado do cron continua na tela.
      escreverAgora(
        `<span class="agora-erro">${escaparHtml(erro.message || "Open-Meteo indisponível.")}</span> ` +
        `${botaoAgora("Tentar de novo")}`
      );
    } finally {
      buscandoAgora = false;
    }
  }

  // Delegado no `document`: o botão é reescrito a cada render do bloco.
  document.addEventListener("click", ev => {
    if (ev.target.closest("#btnAgora")) atualizarAgora();
  });

  /* ------------------------------------------------ critérios da literatura

     As opções nascem dos botões da aba Tutorial, para não existir uma segunda
     lista que saia de sincronia com a tabela. Pares repetidos (o PPDC-SP usa
     também 100 e 80) ficam com o rótulo do primeiro, então cada combinação de
     janela e limiar aparece uma vez só. */

  function montarCriterios() {
    const select = document.getElementById("criterioSelect");
    const vistos = new Set();
    const opcoes = ['<option value="">Personalizado</option>'];
    document.querySelectorAll("#vistaTutorial button[data-rotulo]").forEach(b => {
      const chave = `${b.dataset.janela}|${b.dataset.limiar}`;
      if (vistos.has(chave)) return;
      vistos.add(chave);
      const padrao = chave === "72|100" ? " (padrão do ORCA)" : "";
      opcoes.push(
        `<option value="${chave}">${escaparHtml(b.dataset.rotulo)} · ` +
        `${b.dataset.limiar}mm/${b.dataset.janela}h${padrao}</option>`
      );
    });
    select.innerHTML = opcoes.join("");
    sincronizarCriterio();
  }

  /* Mexer no slider ou na janela à mão cai em "Personalizado": o select mostra
     onde a régua está, não a última escolha. */
  function sincronizarCriterio() {
    const select = document.getElementById("criterioSelect");
    const chave = `${estado.janela}|${estado.limiar}`;
    select.value = [...select.options].some(o => o.value === chave) ? chave : "";
    document.dispatchEvent(new CustomEvent("orca:criterio", {
      detail: { janela: estado.janela, limiar: estado.limiar },
    }));
  }

  function renderizarTudo() {
    const { filtrados, emAtencao, alertaPrevisto } = calcularRecorte(estado.municipio);

    renderizarRegua(filtrados, emAtencao);
    renderizarCards(filtrados, emAtencao, alertaPrevisto);
    renderizarMapa(filtrados, emAtencao, alertaPrevisto);
    renderizarTabela(emAtencao, alertaPrevisto);
    if (!estado.municipio) renderizarListaMunicipios();
    sincronizarAgora();
    sincronizarCriterio();
    agendarRenderizarSetoresCompletoEstado();
    // Critério mudou com o cartão aberto: a resposta dele muda junto.
    if (setorAberto) abrirCartaoSetor(setorAberto);
  }

  /* -------------------------------------------------------------- a régua */

  const BINS = 150;

  // Histograma dos setores ao longo da escala de chuva, com o limiar como
  // linha. Mostra de uma vez a distância entre o que está acontecendo e o
  // valor que dispara atenção.
  function renderizarRegua(filtrados, emAtencao) {
    const valores = filtrados
      .map(r => r.chuva)
      .filter(v => typeof v === "number");

    const contagem = new Array(BINS).fill(0);
    for (const v of valores) {
      const idx = Math.min(BINS - 1, Math.floor((Math.min(v, ESCALA_MAX) / ESCALA_MAX) * BINS));
      contagem[idx]++;
    }
    const maxContagem = Math.max(1, ...contagem);
    const binLimiar = Math.floor((estado.limiar / ESCALA_MAX) * BINS);

    const alturaMax = 46;
    const marcas = [];
    for (let i = 0; i < BINS; i++) {
      if (!contagem[i]) continue;
      // Raiz quadrada: sem isso um pico de centenas de setores num bin achata
      // todo o resto da distribuição contra o zero.
      const altura = Math.max(3, Math.round(Math.sqrt(contagem[i] / maxContagem) * alturaMax));
      const esquerda = ((i + 0.5) / BINS) * 100;
      const acima = i >= binLimiar ? " acima" : "";
      marcas.push(
        `<span class="escala-marca${acima}" style="left:${esquerda.toFixed(3)}%;height:${altura}px"></span>`
      );
    }
    document.getElementById("escalaMarcas").innerHTML = marcas.join("");

    const pct = (estado.limiar / ESCALA_MAX) * 100;
    document.getElementById("escalaLimiar").style.left = pct + "%";
    const rotuloLimiar = document.getElementById("escalaLimiarValor");
    rotuloLimiar.style.left = pct + "%";
    rotuloLimiar.textContent = estado.limiar + "mm";

    const maximo = valores.length ? Math.max(...valores) : 0;

    // A faixa realmente ocupada pelos dados. Sem isso, num dia calmo a régua
    // parece quebrada: 90% dela fica vazia sem dizer por quê.
    const faixa = document.getElementById("escalaFaixa");
    if (valores.length && maximo > 0) {
      const larguraPct = Math.max(1.2, (Math.min(maximo, ESCALA_MAX) / ESCALA_MAX) * 100);
      faixa.style.width = larguraPct + "%";
      faixa.hidden = false;
    } else {
      faixa.hidden = true;
    }
    const nomeRecorte = estado.municipio || (UF ? UF.toUpperCase() : "");
    document.getElementById("reguaLeitura").innerHTML =
      `<span>${escaparHtml(nomeRecorte)} · <b>${filtrados.length}</b> setores</span>` +
      `<span>máxima <b>${formatarMm(maximo)}mm</b> em ${estado.janela}h</span>` +
      `<span class="${emAtencao.length ? "em-atencao" : ""}">` +
      `<b>${emAtencao.length}</b> acima do limiar</span>`;

    document.getElementById("vazioLimiar").textContent = estado.limiar;
  }

  function montarTicks() {
    const alvo = document.getElementById("escalaTicks");
    const partes = [];
    for (let mm = 0; mm <= ESCALA_MAX; mm += 10) {
      const pct = (mm / ESCALA_MAX) * 100;
      const maior = mm % 50 === 0;
      partes.push(`<span class="escala-tick ${maior ? "maior" : "menor"}" style="left:${pct}%"></span>`);
      if (maior) {
        partes.push(
          `<span class="escala-rotulo" style="left:${pct}%">${mm === ESCALA_MAX ? mm + "mm" : mm}</span>`
        );
      }
    }
    alvo.innerHTML = partes.join("");
  }

  /* ------------------------------------------------------------ contadores */

  // Quantos setores do recorte em cada grau, incluindo os sem grau e os de
  // valor inesperado. Antes eram dois `if` para "alto" e "muito alto": tudo que
  // não fosse um desses dois não entrava em card nenhum, e a soma dos cards não
  // fechava com o total exibido ao lado.
  function contagemPorGrau(filtrados) {
    const conta = new Map();
    for (const r of filtrados) {
      const chave = chaveGrau(r.f.properties.grau_risco);
      conta.set(chave, (conta.get(chave) || 0) + 1);
    }
    return conta;
  }

  // Chaves de grau presentes, da pior para a melhor. Valor que não está na lista
  // única vai para o fim (severidade 0) mas CONTINUA aparecendo: grau que a
  // interface não conhece sumindo da tela foi justamente o bug do "Médio".
  function ordenarGraus(chaves) {
    return [...chaves].sort((a, b) => severidadeGrau(b) - severidadeGrau(a) || a.localeCompare(b, "pt-BR"));
  }

  function rotuloCardGrau(chave) {
    return chave === SEM_GRAU ? "Sem grau informado" : `Grau ${rotuloGrau(chave).toLowerCase()}`;
  }

  function renderizarCards(filtrados, emAtencao, alertaPrevisto) {
    // Cada área de risco conta UMA vez: setor externo com mais de metade da
    // área já coberta pela CPRM é o mesmo lugar visto por dois levantamentos.
    // Ele continua no mapa, na legenda e na tabela, só não é somado de novo.
    //
    // Os cards por grau saem do MESMO conjunto que o número do cabeçalho. Se
    // um contasse os repetidos e o outro não, somar os cards daria um número
    // diferente do que está escrito ao lado, sem nada na tela explicando a
    // diferença -- que é a mesma classe de defeito do grau "Médio" que não
    // aparecia em lugar nenhum.
    const repetidos = filtrados.filter(r => repetidoNaCprm(r.f.properties)).length;
    const contados = repetidos ? filtrados.filter(r => !repetidoNaCprm(r.f.properties)) : filtrados;
    const porGrau = contagemPorGrau(contados);
    // Só os graus presentes no recorte: card zerado de um grau que a fonte não
    // publica (a CPRM quase não publica "Baixo") só faria ruído. Como a lista sai
    // das chaves presentes, a soma dos cards fecha com o cabeçalho por construção.
    const cards = ordenarGraus(porGrau.keys()).map(chave => ({
      filtro: chave,
      icone: "icon-mountain",
      rotulo: rotuloCardGrau(chave),
      valor: porGrau.get(chave),
    }));
    cards.push({ filtro: "atencao", icone: "icon-triangle-alert", rotulo: `Em atenção (≥ ${estado.limiar}mm)`,
      valor: emAtencao.length, destaque: true });
    if (previsao) {
      cards.push({ filtro: "previsto", icone: "icon-clock", rotulo: "Alerta previsto em 72h",
        valor: alertaPrevisto.length, destaque: true });
    }

    document.getElementById("cards").innerHTML = cards.map(c => {
      const classe = c.destaque ? (c.valor > 0 ? "contador destaque" : "contador zerado") : "contador";
      const visivel = !estado.ocultos.has(c.filtro);
      // `filtro` e `rotulo` carregam o `grau_risco` do dado, que vem de sete
      // fontes municipais e estaduais e não é validado campo a campo em lugar
      // nenhum do caminho (o download confere contrato, sha256 e contagem de
      // feições, não conteúdo). Grau desconhecido passa cru de propósito, para
      // aparecer na tela em vez de sumir, e é por isso que o escape é aqui.
      return `<button type="button" class="${classe}" data-filtro="${escaparHtml(c.filtro)}" aria-pressed="${visivel}"` +
        ` title="${visivel ? "Esconder" : "Mostrar"} no mapa">` +
        `<span class="valor">${c.valor}</span>` +
        `<span class="rotulo"><svg class="icone"><use href="icons/sprite.svg#${c.icone}"></use></svg>` +
        `${escaparHtml(c.rotulo)}</span></button>`;
    }).join("");

    document.getElementById("tituloRecorte").textContent =
      estado.municipio || "Estado inteiro";

    document.getElementById("contagemRecorte").textContent =
      `${contados.length} setor${contados.length === 1 ? "" : "es"}`;

    const notaSob = document.getElementById("notaSobreposicao");
    notaSob.hidden = !repetidos;
    if (repetidos) {
      const soSob = estado.sob === "sim";
      notaSob.innerHTML =
        `<button type="button" data-sob="${soSob ? "todos" : "sim"}" aria-pressed="${soSob}">` +
        `${repetidos} setor${repetidos === 1 ? "" : "es"} também mapeado` +
        `${repetidos === 1 ? "" : "s"} pela CPRM, não somado${repetidos === 1 ? "" : "s"}` +
        `</button>`;
    }
  }

  /* ------------------------------------------------------------------ mapa */

  function choroplethDisponivel() {
    return !!(malhaMunicipios && codareaPorNome && codareaPorNome.size);
  }

  // Única fonte de verdade sobre o que o mapa principal está mostrando quando
  // nenhum município está selecionado: o choropleth municipal, ou o fallback com
  // todos os setores (IBGE indisponível). Com município selecionado é sempre "municipio".
  function modoMapa() {
    if (estado.municipio) return "municipio";
    return choroplethDisponivel() ? "choropleth" : "fallback-estado";
  }

  function modoSetoresVisivel() {
    return modoMapa() !== "choropleth" ||
      !!(camadaSetoresTodos && mapa && mapa.hasLayer(camadaSetoresTodos));
  }

  function amostraHachura(idPattern) {
    return `<svg class="amostra" viewBox="0 0 22 11" preserveAspectRatio="none">` +
      `<rect width="22" height="11" fill="${idPattern}"></rect></svg>`;
  }

  // Cada linha da legenda é um botão que esconde a classe do mapa (mesmo
  // `estado.ocultos` dos KPIs): a legenda explica e filtra no mesmo lugar.
  function linhaLegenda(filtro, amostra, rotulo) {
    const visivel = !estado.ocultos.has(filtro);
    // `filtro` pode ser a chave de um grau vindo do dado; ver renderizarCards.
    return `<button type="button" data-filtro="${escaparHtml(filtro)}" aria-pressed="${visivel}"` +
      ` title="${visivel ? "Esconder" : "Mostrar"} no mapa">${amostra}${rotulo}</button>`;
  }

  // Graus presentes na UF carregada (não no recorte): a legenda explica o mapa,
  // e sumir com uma linha porque o município escolhido não tem aquele grau faria
  // a legenda piscar a cada seleção.
  function grausPresentes() {
    if (!setoresGeoJSON) return [];
    return ordenarGraus(new Set(setoresGeoJSON.features.map(f => chaveGrau(f.properties.grau_risco))));
  }

  // Botão de uma das três posições do filtro de sobreposição.
  function linhaSob(valor, rotulo) {
    const ativo = estado.sob === valor;
    return `<button type="button" data-sob="${valor}" aria-pressed="${ativo}"` +
      ` class="opcao${ativo ? " ativa" : ""}">${rotulo}</button>`;
  }

  function conteudoLegenda() {
    const linhasSetor = modoSetoresVisivel()
      ? linhaLegenda("atencao", `<span class="amostra" style="background:${corAtencao()}"></span>`, "Acima do limiar") +
        linhaLegenda("previsto",
          `<span class="amostra" style="background:transparent;border:2px dashed ${corAtencao()}"></span>`,
          "Alerta previsto")
      : `<span class="nota">Escolha um município para ver setor por setor.</span>`;

    // Fonte: só aparece com mais de uma no recorte. Com a CPRM sozinha, a
    // legenda fica como sempre foi.
    const blocoFontes = fontesDaUf.length > 1
      ? `<span class="titulo">Fonte do mapeamento</span>` +
        fontesDaUf.map(f => {
          const visivel = !estado.fontesOcultas.has(f.id);
          return `<button type="button" data-fonte="${escaparHtml(f.id)}" aria-pressed="${visivel}"` +
            ` title="${visivel ? "Esconder" : "Mostrar"} no mapa">` +
            `<span class="amostra amostra-fonte${ehCprm(f.id) ? " cprm" : ""}"></span>` +
            `${escaparHtml(f.nome || rotuloFonte(f.id))}` +
            `${f.setores ? ` <span class="n">${f.setores}</span>` : ""}</button>`;
        }).join("")
      : "";

    // Sobreposição: só com fonte externa no recorte (nos setores da própria
    // CPRM `bl_sob_cp` é nulo e a pergunta não se aplica).
    const blocoSob = fontesDaUf.some(f => !ehCprm(f.id))
      ? `<span class="titulo">Sobreposição com a CPRM</span>` +
        `<div class="legenda-opcoes">` +
        linhaSob("todos", "Todos") + linhaSob("sim", "Só sobrepõe") + linhaSob("nao", "Só não sobrepõe") +
        `</div>`
      : "";

    return `<span class="titulo">Grau de risco</span>` +
      grausPresentes().map(chave =>
        linhaLegenda(chave, amostraHachura(hachuraPorGrau(chave)),
          chave === SEM_GRAU ? "Sem grau informado" : escaparHtml(rotuloGrau(chave)))).join("") +
      linhasSetor + blocoFontes + blocoSob;
  }

  // Qualquer filtro do mapa derruba o choropleth: ele não depende de janela nem
  // de limiar, mas depende de grau, de fonte e de sobreposição.
  function refazerComFiltro() {
    if (camadaChoropleth) { mapa.removeLayer(camadaChoropleth); camadaChoropleth = null; }
    renderizarTudo();
  }

  function alternarFiltro(filtro) {
    if (estado.ocultos.has(filtro)) estado.ocultos.delete(filtro);
    else estado.ocultos.add(filtro);
    refazerComFiltro();
  }

  function alternarFonte(id) {
    if (estado.fontesOcultas.has(id)) estado.fontesOcultas.delete(id);
    else estado.fontesOcultas.add(id);
    refazerComFiltro();
  }

  function escolherSobreposicao(valor) {
    estado.sob = valor;
    refazerComFiltro();
  }

  function atualizarLegenda() {
    if (!legendaDiv) return;
    legendaDiv.innerHTML = conteudoLegenda();
    const botao = legendaDiv.parentElement.querySelector(".legenda-alternar");
    if (botao) {
      botao.innerHTML = `<span class="legenda-resumo" aria-hidden="true">` +
        grausPresentes().map(chave => amostraHachura(hachuraPorGrau(chave))).join("") +
        `</span>Legenda<svg class="icone legenda-seta"><use href="icons/sprite.svg#icon-chevron-up"></use></svg>`;
    }
  }

  function tooltipSetor(p, quando) {
    const campo = estado.janela === 24 ? "chuva_24h" : "chuva_72h";
    const linhaFonte = `Fonte: ${(p.fonte_estacao || "—").toUpperCase()}`;
    // Com mais de uma fonte no recorte, de qual levantamento vem o setor é
    // parte do que ele diz.
    const linhaMapeamento = fontesDaUf.length > 1
      ? `Mapeado por: ${escaparHtml(nomeFonte(p.bl_fonte || ID_CPRM))}<br>` +
        (sobrepoeCprm(p) ? "Também mapeado pela CPRM<br>" : "")
      : "";
    return `<b>${escaparHtml(p.munic)}</b><br>` +
      `<span class="mono">${escaparHtml(p.num_setor)}</span><br>` +
      `Grau: ${escaparHtml(rotuloGrau(p.grau_risco))}<br>` +
      `Chuva ${estado.janela}h: <span class="mono">${formatarMm(p[campo])}mm</span><br>` +
      linhaMapeamento +
      linhaFonte +
      (quando ? `<br>Cruza o limiar em ${formatarData(quando)}` : "");
  }

  /* Setor que é um ponto, e não um polígono (produto "ponto_risco": 364 pontos
     do Recife, 265 de Contagem). Sem `pointToLayer` o Leaflet faz dele um
     L.Marker: a função `style` é ignorada em silêncio (Marker não tem
     setStyle) e o ícone padrão vem do unpkg, que a CSP não libera em `img-src`
     -- o marcador apareceria quebrado. Com um circleMarker, o mesmo `style`
     dos polígonos vale (circleMarker tem setStyle) e a trama do grau continua
     dizendo a mesma coisa. */
  const RAIO_PONTO_PX = 6;
  function marcadorPonto(feature, latlng) {
    return L.circleMarker(latlng, { radius: RAIO_PONTO_PX, className: "marcador-ponto" });
  }

  // ponytail: centro do bounding box, não centroide do polígono. Setor de risco
  // é pequeno e convexo o bastante para a diferença não aparecer na tela; se um
  // dia aparecer, o caminho é o centroide de verdade (área ponderada).
  function pinSetor(feature, previsto, html) {
    const centro = L.geoJSON(feature).getBounds().getCenter();
    const pin = L.marker(centro, {
      keyboard: false,
      icon: L.divIcon({
        className: `pin-setor${previsto ? " previsto" : ""}`,
        html: '<svg viewBox="0 0 24 24"><use href="icons/sprite.svg#icon-map-pin"></use></svg>',
        iconSize: [20, 20],
        iconAnchor: [10, 20],
      }),
    });
    if (!ehCelular()) pin.bindTooltip(html);
    // No recorte estadual o polígono do setor tem poucos pixels: o pin é o que
    // dá onde clicar para descer ao município.
    if (!estado.municipio) pin.on("click", () => selecionarMunicipio(feature.properties.munic));
    return pin;
  }

  function escondidoPeloFiltro(p, emAtencaoAgora, previstoAgora) {
    const o = estado.ocultos;
    // Grau nulo tem a chave "sem grau", e não "": sem isso um setor sem grau
    // nunca podia ser escondido, porque "" não está em filtro nenhum.
    if (o.has(chaveGrau(p.grau_risco))) return true;
    if (estado.fontesOcultas.has(p.bl_fonte || ID_CPRM)) return true;
    // `=== true` / `=== false`, não truthiness: lido de JSON a coluna pode vir
    // como número, e nos setores da própria CPRM ela é nula (não se aplica),
    // então eles ficam fora das duas pontas deste filtro.
    if (estado.sob === "sim" && p.bl_sob_cp !== true) return true;
    if (estado.sob === "nao" && p.bl_sob_cp !== false) return true;
    return (o.has("atencao") && emAtencaoAgora) || (o.has("previsto") && previstoAgora);
  }

  // Devolve um featureGroup (polígonos + pins) para que remover/limpar a camada
  // leve os pins junto, e getBounds() continue existindo para o fitBounds.
  function criarCamadaSetores(filtrados, emAtencao, alertaPrevisto) {
    const codigosAtencao = new Set(emAtencao.map(r => r.f.properties.num_setor));
    const codigosPrevisto = new Set(alertaPrevisto.map(r => r.f.properties.num_setor));
    const quandoPorSetor = new Map(alertaPrevisto.map(r => [r.f.properties.num_setor, r.quando]));

    const visiveis = filtrados.map(r => r.f).filter(f => !escondidoPeloFiltro(
      f.properties,
      codigosAtencao.has(f.properties.num_setor),
      codigosPrevisto.has(f.properties.num_setor)
    ));

    const pins = [];
    const poligonos = L.geoJSON({ type: "FeatureCollection", features: visiveis }, {
      pointToLayer: marcadorPonto,
      style: feature => {
        const numSetor = feature.properties.num_setor;
        const emAtencaoAgora = codigosAtencao.has(numSetor);
        const previstoAgora = codigosPrevisto.has(numSetor);
        // Trama = grau de risco. Cor cheia = passou do limiar. Uma coisa de cada vez.
        return {
          fillColor: emAtencaoAgora ? corAtencao() : hachuraPorGrau(feature.properties.grau_risco),
          fillOpacity: emAtencaoAgora ? 0.8 : 0.55,
          color: emAtencaoAgora || previstoAgora ? corAtencao() : corPadrao(),
          weight: emAtencaoAgora ? 2.5 : (previstoAgora ? 2 : 0.8),
          dashArray: previstoAgora && !emAtencaoAgora ? "5 4" : null,
        };
      },
      onEachFeature: (feature, layer) => {
        const p = feature.properties;
        const emAtencaoAgora = codigosAtencao.has(p.num_setor);
        const previstoAgora = codigosPrevisto.has(p.num_setor);
        const html = tooltipSetor(p, quandoPorSetor.get(p.num_setor));
        // No celular o toque abre o cartão do setor; tooltip de hover só atrapalharia.
        if (!ehCelular()) layer.bindTooltip(html);
        if (emAtencaoAgora || previstoAgora) pins.push(pinSetor(feature, !emAtencaoAgora, html));
      },
    });

    return L.featureGroup([poligonos, ...pins]);
  }

  let recorteEnquadrado = null;
  function renderizarMapa(filtrados, emAtencao, alertaPrevisto) {
    if (camadaSetores) { mapa.removeLayer(camadaSetores); camadaSetores = null; }
    const modo = modoMapa();

    if (modo === "choropleth") {
      // O choropleth não depende de janela/limiar (só de grau_risco); não reconstrói
      // à toa a cada tick do slider se ele já está na tela.
      if (!camadaChoropleth) renderizarChoroplethMunicipios();
    } else {
      if (camadaChoropleth) { mapa.removeLayer(camadaChoropleth); camadaChoropleth = null; }
      camadaSetores = criarCamadaSetores(filtrados, emAtencao, alertaPrevisto).addTo(mapa);
      // Só enquadra quando o recorte muda: slider, janela e filtros também
      // passam por aqui, e reenquadrar a cada tick jogava fora o zoom do usuário.
      const recorte = `${UF}|${estado.municipio}`;
      if (recorte !== recorteEnquadrado && camadaSetores.getBounds().isValid()) {
        mapa.fitBounds(camadaSetores.getBounds(), { padding: [24, 24] });
        recorteEnquadrado = recorte;
      }
    }
    atualizarLegenda();
  }

  function calcularRiscoPorMunicipio() {
    const porCodarea = new Map();
    const semCorrespondencia = new Set();
    for (const f of setoresGeoJSON.features) {
      const codarea = codareaPorNome.get(normalizarNome(f.properties.munic));
      if (!codarea) { semCorrespondencia.add(f.properties.munic); continue; }
      // `grauMax` nasce em "sem grau", o piso da lista, e qualquer grau de
      // verdade ganha dele. Antes nascia vazio e só "alto"/"muito alto"
      // venciam: um município cujos setores fossem todos Médio ficava com
      // "Grau máximo: —", afirmando ausência de grau onde há risco mapeado.
      const atual = porCodarea.get(codarea) || { grauMax: SEM_GRAU, nome: f.properties.munic, qtdSetores: 0 };
      atual.qtdSetores++;
      const grau = chaveGrau(f.properties.grau_risco);
      if (severidadeGrau(grau) > severidadeGrau(atual.grauMax)) atual.grauMax = grau;
      porCodarea.set(codarea, atual);
    }
    if (semCorrespondencia.size) {
      console.warn(
        "Municípios sem correspondência na malha do IBGE (fora do choropleth):",
        Array.from(semCorrespondencia)
      );
    }
    return porCodarea;
  }

  function filtrarMalhaPorCodarea(dadosPorCodarea) {
    return {
      type: "FeatureCollection",
      features: malhaMunicipios.features.filter(f => {
        const r = dadosPorCodarea.get(String(f.properties.codarea));
        return r && !estado.ocultos.has(r.grauMax);
      }),
    };
  }

  function renderizarChoroplethMunicipios() {
    const riscoPorCodarea = calcularRiscoPorMunicipio();
    const colecao = filtrarMalhaPorCodarea(riscoPorCodarea);

    camadaChoropleth = L.geoJSON(colecao, {
      pointToLayer: marcadorPonto,
      style: feature => {
        const r = riscoPorCodarea.get(String(feature.properties.codarea));
        return { fillColor: hachuraPorGrau(r.grauMax), fillOpacity: 0.55, color: corPadrao(), weight: 0.8 };
      },
      onEachFeature: (feature, layer) => {
        const r = riscoPorCodarea.get(String(feature.properties.codarea));
        layer.bindTooltip(
          `<b>${escaparHtml(r.nome)}</b><br>Grau máximo: ${rotuloGrau(r.grauMax)}<br>` +
          `<span class="mono">${r.qtdSetores}</span> setores mapeados<br>Clique para abrir`
        );
        layer.on("click", () => selecionarMunicipio(r.nome));
      },
    }).addTo(mapa);

    const recorte = `${UF}|`;
    if (colecao.features.length && recorte !== recorteEnquadrado) {
      mapa.fitBounds(camadaChoropleth.getBounds(), { padding: [24, 24] });
      recorteEnquadrado = recorte;
    }
  }

  let idAgendaSetoresCompleto = null;
  function agendarRenderizarSetoresCompletoEstado() {
    if (!mapa || !camadaSetoresTodos || !mapa.hasLayer(camadaSetoresTodos)) return;
    // Debounced: essa camada opcional reconstrói ~900 polígonos/tooltips, custosa
    // demais para rodar a cada evento "input" do slider de limiar.
    clearTimeout(idAgendaSetoresCompleto);
    idAgendaSetoresCompleto = setTimeout(renderizarSetoresCompletoEstado, 200);
  }

  function renderizarSetoresCompletoEstado() {
    if (!camadaSetoresTodos || !setoresGeoJSON || !mapa || !mapa.hasLayer(camadaSetoresTodos)) return;
    camadaSetoresTodos.clearLayers();
    if (modoMapa() === "fallback-estado") {
      // O mapa principal já caiu no fallback com todos os setores (choropleth indisponível);
      // não duplica a mesma camada aqui.
      return;
    }
    // Exclui o município selecionado: seus setores já estão em camadaSetores (visão detalhada).
    const { filtrados, emAtencao, alertaPrevisto } = calcularRecorte("", estado.municipio);
    criarCamadaSetores(filtrados, emAtencao, alertaPrevisto).addTo(camadaSetoresTodos);
  }

  /* --------------------------------------------------------------- tabelas */

  // Setores da última renderização da tabela "em atenção", na ordem exibida —
  // os botões de exportar (lote e por linha) leem daqui em vez de recalcular.
  let tabelaSetoresAtual = [];

  /* Etiqueta da fonte na linha da tabela. Com a CPRM sozinha no recorte não
     aparece: nomear a única fonte em toda linha seria só ruído. */
  function etiquetaFonte(p) {
    if (fontesDaUf.length <= 1) return "";
    const repetido = repetidoNaCprm(p)
      ? `<span class="etiqueta-fonte repetido" title="Mais da metade da área já está mapeada pela CPRM, ` +
        `então este setor não é somado na contagem">também na CPRM</span>`
      : "";
    return `<span class="etiqueta-fonte">${escaparHtml(nomeFonte(p.bl_fonte || ID_CPRM))}</span>${repetido}`;
  }

  function setorParaRelatorio(p) {
    const fonte = infoFonte(p.bl_fonte || ID_CPRM);
    return {
      nome: `${p.munic} · ${p.num_setor}`,
      tipo: `Setor de risco geológico (${fonte.nome || rotuloFonte(p.bl_fonte)})`,
      classificacao: p.grau_risco,
      chuva24: p.chuva_24h,
      chuva72: p.chuva_72h,
      distanciaKm: p.distancia_km,
      fonteEstacao: p.fonte_estacao,
      fonte: fonte.nome || rotuloFonte(p.bl_fonte),
      licenca: fonte.licenca || p.bl_licenca || "",
      orgao: p.orgao_exec || fonte.orgao || "",
      // Marcado, nunca omitido: o setor repetido continua no relatório.
      repetidoNaCprm: repetidoNaCprm(p),
      sobrepoeCprm: ehCprm(p.bl_fonte) ? null : p.bl_sob_cp === true,
    };
  }

  function renderizarTabela(emAtencao, alertaPrevisto) {
    const campo = estado.janela === 24 ? "chuva_24h" : "chuva_72h";
    const ordenado = emAtencao.slice().sort((a, b) => (b.chuva || 0) - (a.chuva || 0));
    const corpo = document.getElementById("tabelaCorpo");
    const vazio = document.getElementById("tabelaVazia");

    tabelaSetoresAtual = ordenado.map(r => r.f.properties);

    document.getElementById("contagemAtencao").textContent =
      ordenado.length ? `${ordenado.length} de ${estado.limiar}mm para cima` : "";
    document.getElementById("contagemAtencao").classList.toggle("viva", ordenado.length > 0);
    document.getElementById("botaoExportarTabelaCSV").disabled = !ordenado.length;
    document.getElementById("botaoExportarTabelaPDF").disabled = !ordenado.length;

    if (!ordenado.length) {
      corpo.innerHTML = "";
      vazio.hidden = false;
    } else {
      vazio.hidden = true;
      corpo.innerHTML = ordenado.map((r, i) => {
        const p = r.f.properties;
        return `<tr><td><span class="municipio-celula">${escaparHtml(p.munic)}</span><br>` +
          `<span class="setor-codigo">${escaparHtml(p.num_setor)}</span>` +
          etiquetaFonte(p) + `</td>` +
          `<td>${escaparHtml(rotuloGrau(p.grau_risco))}</td>` +
          `<td class="num mm">${formatarMm(p[campo])}</td>` +
          `<td><button class="botao-exportar-linha" type="button" data-exportar-setor="${i}" title="Exportar este setor (PDF)">` +
          `<svg class="icone"><use href="icons/sprite.svg#icon-printer"></use></svg></button></td></tr>`;
      }).join("");
    }

    const blocoPrevisto = document.getElementById("blocoAlertaPrevisto");
    if (!previsao || !alertaPrevisto.length) {
      blocoPrevisto.hidden = true;
      return;
    }
    blocoPrevisto.hidden = false;
    document.getElementById("contagemPrevisto").textContent = `${alertaPrevisto.length} setores`;
    document.getElementById("tabelaPrevistoCorpo").innerHTML = alertaPrevisto.map(r => {
      const p = r.f.properties;
      return `<tr><td><span class="municipio-celula">${escaparHtml(p.munic)}</span><br>` +
        `<span class="setor-codigo">${escaparHtml(p.num_setor)}</span>` +
        etiquetaFonte(p) + `</td>` +
        `<td>${escaparHtml(rotuloGrau(p.grau_risco))}</td>` +
        `<td class="mono">${formatarData(r.quando)}</td></tr>`;
    }).join("");
  }

  // Ocupa o painel da série quando nenhum município está escolhido: no lugar de
  // uma caixa vazia pedindo uma busca, o ranking que responde "onde choveu mais".
  function renderizarListaMunicipios() {
    const campo = estado.janela === 24 ? "chuva_24h" : "chuva_72h";
    const porMunicipio = new Map();
    for (const f of setoresGeoJSON.features) {
      const v = f.properties[campo];
      if (typeof v !== "number") continue;
      const atual = porMunicipio.get(f.properties.munic);
      if (atual === undefined || v > atual) porMunicipio.set(f.properties.munic, v);
    }
    const ordenado = Array.from(porMunicipio.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12);
    const maximo = ordenado.length ? ordenado[0][1] : 0;

    document.getElementById("estacaoRotulo").textContent = `${estado.janela}h acumuladas`;
    document.getElementById("listaMunicipios").innerHTML = ordenado.map(([nome, mm]) => {
      const largura = maximo > 0 ? Math.max(2, (mm / maximo) * 100) : 0;
      const acima = mm >= estado.limiar;
      return `<li data-municipio="${escaparHtml(nome)}">` +
        `<span class="nome">${escaparHtml(nome)}</span>` +
        `<span class="barra-linha"><span class="barra">` +
        `<span style="width:${largura.toFixed(1)}%${acima ? ";background:var(--sinal)" : ""}"></span>` +
        `</span><span class="mm">${formatarMm(mm)}mm</span></span></li>`;
    }).join("");
  }

  function renderizarGrafico(municipio) {
    const dados = series[municipio];
    if (!dados) return;
    document.getElementById("graficoCaixa").hidden = false;
    document.getElementById("graficoVazio").hidden = true;
    document.getElementById("listaMunicipios").hidden = true;
    const ctx = document.getElementById("grafico").getContext("2d");
    const labels = dados.serie.map(p => new Date(p[0]).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", timeZone: "UTC" }));
    const valores = dados.serie.map(p => p[1]);

    if (grafico) grafico.destroy();
    grafico = new Chart(ctx, {
      type: "bar",
      data: { labels, datasets: [{ label: "Chuva (mm)", data: valores, backgroundColor: corSerie(), borderWidth: 0 }] },
      options: {
        responsive: true, maintainAspectRatio: false,
        scales: {
          x: {
            ticks: { maxTicksLimit: 8, color: token("--tinta-fraca"), font: { size: 10 } },
            grid: { display: false },
          },
          y: {
            beginAtZero: true,
            ticks: { color: token("--tinta-fraca"), font: { size: 10 } },
            grid: { color: token("--fio-cor") },
          },
        },
        plugins: { legend: { display: false } },
      },
    });
  }

  /* -------------------------------------------------------------- controles */

  document.getElementById("janelaToggle").addEventListener("click", ev => {
    const btn = ev.target.closest("button[data-janela]");
    if (!btn) return;
    estado.janela = Number(btn.dataset.janela);
    document.querySelectorAll("#janelaToggle button").forEach(b => b.classList.toggle("ativo", b === btn));
    renderizarTudo();
    if (estado.municipio) atualizarGraficoParaMunicipio(estado.municipio);
    sincronizarNavegacao("replace");
  });

  // "replace", não "push": arrastar o slider encheria o Voltar de posições da régua.
  document.getElementById("limiarSlider").addEventListener("input", ev => {
    estado.limiar = Number(ev.target.value);
    renderizarTudo();
    sincronizarNavegacao("replace");
  });

  document.getElementById("listaMunicipios").addEventListener("click", ev => {
    const li = ev.target.closest("li[data-municipio]");
    if (li) selecionarMunicipio(li.dataset.municipio);
  });

  document.getElementById("botaoExportarTabelaCSV").addEventListener("click", () => {
    if (!tabelaSetoresAtual.length) return;
    window.ORCA_relatorio.exportarCSV(tabelaSetoresAtual.map(setorParaRelatorio), "orca-setores-em-atencao.csv");
  });
  document.getElementById("botaoExportarTabelaPDF").addEventListener("click", () => {
    if (!tabelaSetoresAtual.length) return;
    window.ORCA_relatorio.abrirRelatorioImpressao(tabelaSetoresAtual.map(setorParaRelatorio), "ORCA — Setores em atenção");
  });
  document.getElementById("tabelaCorpo").addEventListener("click", ev => {
    const botao = ev.target.closest("button[data-exportar-setor]");
    if (!botao) return;
    const p = tabelaSetoresAtual[Number(botao.dataset.exportarSetor)];
    if (p) window.ORCA_relatorio.abrirRelatorioImpressao([setorParaRelatorio(p)], `ORCA — Setor ${p.num_setor}`);
  });

  document.getElementById("cards").addEventListener("click", ev => {
    const botao = ev.target.closest("button[data-filtro]");
    if (botao) alternarFiltro(botao.dataset.filtro);
  });

  // "N setores também mapeados pela CPRM, não somados": o clique mostra quais,
  // trocando o filtro de sobreposição, e o clique de volta desfaz.
  document.getElementById("notaSobreposicao").addEventListener("click", ev => {
    const botao = ev.target.closest("button[data-sob]");
    if (botao) escolherSobreposicao(botao.dataset.sob);
  });

  /* Link para os créditos: abre a aba do Tutorial e desce até o bloco. No
     celular movel.js já trocou a sub-vista, então aqui só falta rolar. */
  document.addEventListener("click", ev => {
    const alvo = ev.target.closest("[data-ancora]");
    if (!alvo) return;
    ev.preventDefault();
    if (!alvo.dataset.mais) document.querySelector('#abas button[data-vista="vistaTutorial"]')?.click();
    const destino = document.getElementById(alvo.dataset.ancora);
    if (destino) requestAnimationFrame(() => destino.scrollIntoView({ block: "start" }));
  });

  document.getElementById("abas").addEventListener("click", ev => {
    const botao = ev.target.closest("button[data-vista]");
    if (!botao) return;
    document.querySelectorAll("#abas button").forEach(b => {
      const ativo = b === botao;
      b.classList.toggle("ativo", ativo);
      if (ativo) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
      document.getElementById(b.dataset.vista).hidden = !ativo;
    });
    // Os dois mapas foram criados (ou não) com o container escondido: o Leaflet
    // mede 0x0 nesse caso e só se corrige quando mandam medir de novo.
    if (botao.dataset.vista === "vistaMapa") mapa?.invalidateSize();
    else window.ORCA_atualizarTemaAreas?.();
  });

  /* Aciona os próprios controles, assim a régua e a janela seguem passando por
     um caminho só. Usado pelos botões da aba Tutorial e pelo select do topo. */
  function aplicarCriterio(janela, limiar, irParaMapa) {
    document.querySelector(`#janelaToggle button[data-janela="${janela}"]`).click();
    const slider = document.getElementById("limiarSlider");
    slider.value = limiar;
    slider.dispatchEvent(new Event("input"));
    if (irParaMapa) document.querySelector('#abas button[data-vista="vistaMapa"]').click();
  }

  document.getElementById("vistaTutorial").addEventListener("click", ev => {
    const botao = ev.target.closest("button[data-limiar]");
    if (botao) aplicarCriterio(botao.dataset.janela, botao.dataset.limiar, true);
  });

  document.getElementById("criterioSelect").addEventListener("change", ev => {
    const [janela, limiar] = ev.target.value.split("|");
    if (limiar) aplicarCriterio(janela, limiar, false);
  });

  aplicarTema(temaAtual());
  montarTicks();
  montarCriterios();
  document.getElementById("botaoTema").addEventListener("click", alternarTema);
  configurarBuscaMunicipios();
  configurarNavegacao();
  ligarFiltrosAvisos();

  /* Aba aberta por horas (tela de sala de monitoramento, aba esquecida) mostrava
     a chuva e as camadas vivas de quando abriu. Recarrega com o dado passado de
     30 min -- a idade em que o quadro de raios já é recusado -- mas só com
     ninguém mexendo há 5 min, e a URL devolve UF, município e critério. Não é por
     foco da aba: uma tela de monitoramento nunca perde o foco. */
  const RECARGA_APOS_MS = 30 * 60 * 1000;
  const OCIOSO_APOS_MS = 5 * 60 * 1000;
  const carregadaEm = Date.now();
  let ultimaInteracao = carregadaEm;
  ["pointerdown", "pointermove", "keydown", "wheel"].forEach(tipo =>
    window.addEventListener(tipo, () => { ultimaInteracao = Date.now(); }, { capture: true, passive: true }));
  setInterval(async () => {
    const agora = Date.now();
    if (agora - carregadaEm < RECARGA_APOS_MS || agora - ultimaInteracao < OCIOSO_APOS_MS) return;
    // shortcut: recarregar apagaria as áreas enviadas, então a aba com áreas não se atualiza; resolve com áreas persistidas.
    if (window.ORCA_temAreas?.()) return;
    // Recarregar sem rede trocaria o painel pela página de erro do navegador.
    try {
      // `sonda`: o service worker deixa passar direto, sem responder do cache.
      if ((await fetchComTimeout(`data/ufs_disponiveis.json?sonda=${agora}`)).ok) location.reload();
    } catch (e) {
      // fora do ar agora: fica com o que está na tela e tenta no próximo minuto.
    }
  }, 60 * 1000);

  /* Ganchos para os scripts do celular (movel.js, perto.js): o painel continua
     dono do estado; eles só leem o critério e pedem ações. */
  window.ORCA_painel = Object.assign(window.ORCA_painel || {}, {
    criterio: () => ({ janela: estado.janela, limiar: estado.limiar }),
    mapaMudouDeTamanho: () => mapa?.invalidateSize(),
    controleCamadas: () => controleCamadas,
    sincronizarUrl: () => sincronizarNavegacao("replace"),
    // Troca celular <-> desktop: tooltip (desktop) e toque/cartão (celular) são
    // decididos no render da camada; sem refazê-la, o setor ficava mudo.
    modoMudou: () => {
      if (!ehCelular()) fecharCartaoSetor();
      if (setoresGeoJSON && mapa) renderizarTudo();
    },
    abrirSetor,
    posicaoAparelho: (lat, lon) => {
      posicaoDoAparelho = [lat, lon];
      desenharPosicaoAparelho();
    },
  });
  ligarCartaoSetor();

  carregarUfsDisponiveis().then(carregarDados);

  // PWA: abre sem sinal com a casca e os últimos dados (ver sw.js). Falhar aqui
  // não afeta nada além do modo sem rede.
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(e => console.warn("Service worker não registrado:", e));
  }
})();
