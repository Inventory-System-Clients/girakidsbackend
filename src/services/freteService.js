import { Produto } from "../models/index.js";
import { lerConfiguracao } from "../models/Configuracao.js";
import { precoAtual } from "../models/Produto.js";
import { caixaParaFrete } from "./pedidoCalculoEngine.js";
import { apiCorreiosConfigurada, cotarServicosApi } from "./correiosApiService.js";
import { braspressConfigurada, cotarBraspress } from "./braspressService.js";
import { calcularPedidoCompleto } from "./pedidoCalculoEngine.js";
import { assinaturaConteudo, buscarCaixaAprendida, volumesDaCaixaAprendida } from "./caixasAprendidasService.js";
import { arredondar, somenteDigitos } from "../utils/helpers.js";
import { ENDERECO_LOJA_PADRAO } from "../utils/formasPagamento.js";

// Tipo de embalagem do produto → campo da calculadora de caixas (mesma usada
// na aba Comercial → Calculadora de Pedidos).
export const CAMPO_CALCULADORA_POR_EMBALAGEM = {
  enc_1inch: "qtd1pol",
  enc_2inch: "qtd2pol",
  ball_27mm: "qtd27mm",
  ball_32mm: "qtd32mm",
  ball_45mm: "qtd45mm",
  cap_empty_1inch: "caps1pol",
  cap_empty_2inch: "caps2pol",
};

const CAIXA_PADRAO = { altura: 30, largura: 30, comprimento: 35 };

// Estimativa usada quando a API dos Correios não está configurada. Pode ser ajustada em
// Configurações (chave "freteEstimado").
const ESTIMATIVA_PADRAO = {
  PAC: { base: 28, porKg: 4.2, prazoBase: 5 },
  SEDEX: { base: 39, porKg: 7.5, prazoBase: 1 },
};
const UF_ORIGEM = "SP";
const PRAZO_EXTRA_REGIAO = {
  SP: 0, RJ: 1, MG: 1, PR: 1, SC: 2, RS: 2, ES: 2, GO: 2, DF: 2, MS: 2, MT: 3,
  BA: 3, SE: 3, AL: 3, PE: 3, PB: 3, RN: 3, CE: 3, PI: 4, MA: 4, TO: 3,
  PA: 5, AP: 6, AM: 6, RR: 6, AC: 6, RO: 5,
};

// Peso, caixa sugerida e quantidades por tipo de embalagem de uma lista de
// itens { produtoId, quantidade (pacotes) }.
export const resumirCarga = async (itens) => {
  const ids = itens.map((item) => item.produtoId).filter(Boolean);
  const produtos = await Produto.findAll({ where: { id: ids } });
  const porId = new Map(produtos.map((p) => [p.id, p]));

  let pesoGramas = 0;
  let valorMercadoria = 0;
  let freteIndisponivel = false;
  const quantidades = {};
  // Produtos com caixa de envio própria (agrupados pelo tamanho da caixa) e
  // com medidas do pacote (a calculadora escolhe a caixa onde cabem).
  const fixas = new Map();
  const avulsos = [];
  // Unidades por categoria: identifica o conteúdo para as caixas aprendidas.
  const porCategoria = {};
  for (const item of itens) {
    const produto = porId.get(item.produtoId);
    if (!produto) continue;
    const pacotes = Number(item.quantidade) || 0;
    pesoGramas += pacotes * Number(produto.pesoPacoteGramas || 0);
    valorMercadoria += pacotes * Number(produto.unidadesPacote || 1) * precoAtual(produto);
    if (produto.tipoEmbalagem === "frete_indisponivel") freteIndisponivel = true;
    const categoria = produto.categoria || "Sem categoria";
    porCategoria[categoria] = (porCategoria[categoria] || 0) + pacotes * Number(produto.unidadesPacote || 1);
    const caixaFixa = produto.freteCaixa;
    const medidas = produto.freteMedidas;
    if (caixaFixa?.pacotesPorCaixa > 0 && caixaFixa.altura && caixaFixa.largura && caixaFixa.comprimento) {
      const chave = `${caixaFixa.altura}x${caixaFixa.largura}x${caixaFixa.comprimento}`;
      const g = fixas.get(chave) || { altura: caixaFixa.altura, largura: caixaFixa.largura, comprimento: caixaFixa.comprimento, fracao: 0, pesoGramas: 0 };
      g.fracao += pacotes / caixaFixa.pacotesPorCaixa;
      g.pesoGramas += pacotes * Number(produto.pesoPacoteGramas || 0);
      fixas.set(chave, g);
      continue;
    }
    if (medidas?.altura && medidas.largura && medidas.comprimento && pacotes > 0) {
      avulsos.push({ nome: produto.nome, quantidade: pacotes, ...medidas, pesoUnitario: Number(produto.pesoPacoteGramas || 0) / 1000 });
      continue;
    }
    const campo = CAMPO_CALCULADORA_POR_EMBALAGEM[produto.tipoEmbalagem];
    if (campo) {
      quantidades[campo] = (quantidades[campo] || 0) + pacotes * Number(produto.unidadesPacote || 1);
    }
  }

  // Mesmo conteúdo já postado antes: usa a caixa que a expedição usou (a não
  // ser que algum produto tenha caixa/medidas de frete definidas no cadastro).
  const assinatura = assinaturaConteudo(porCategoria);
  const configurado = fixas.size > 0 || avulsos.length > 0;
  let aprendida = null;
  if (!configurado) {
    try {
      aprendida = await buscarCaixaAprendida(assinatura);
    } catch (erro) {
      console.warn("[Frete] Caixas aprendidas:", erro.message);
    }
  }
  const descricao = Object.entries(porCategoria)
    .filter(([, n]) => n > 0)
    .map(([categoria, n]) => `${n} un. ${categoria}`)
    .join(" · ");

  // Caixa do primeiro volume: a aprendida ou a da Calculadora de Pedidos (base 70x50x60).
  const primeiraAprendida = aprendida?.volumes?.[0];
  const carga = {
    pesoGramas,
    valorMercadoria: arredondar(valorMercadoria),
    freteIndisponivel,
    quantidades,
    fixas: [...fixas.values()],
    avulsos,
    assinatura,
    descricao,
    aprendida,
  };
  if (configurado) {
    // Correios cotam uma caixa: a maior dos volumes sugeridos.
    const volumes = await volumesSugeridos({ ...carga, caixa: CAIXA_PADRAO });
    const maior = volumes.reduce((a, b) => (b.altura * b.largura * b.comprimento > a.altura * a.largura * a.comprimento ? b : a), volumes[0]);
    carga.caixa = maior ? { altura: maior.altura, largura: maior.largura, comprimento: maior.comprimento } : CAIXA_PADRAO;
  } else {
    carga.caixa = primeiraAprendida
      ? { altura: primeiraAprendida.altura, largura: primeiraAprendida.largura, comprimento: primeiraAprendida.comprimento }
      : (Object.keys(quantidades).length && (await caixaParaFrete(quantidades))) || CAIXA_PADRAO;
  }
  return carga;
};

const estimar = async (servico, pesoGramas, uf) => {
  const tabela = (await lerConfiguracao("freteEstimado")) || ESTIMATIVA_PADRAO;
  const regra = tabela[servico] || ESTIMATIVA_PADRAO[servico];
  const kg = Math.max(0.3, pesoGramas / 1000);
  const fatorDistancia = uf === UF_ORIGEM ? 1 : 1.35;
  return {
    valor: arredondar((regra.base + regra.porKg * kg) * fatorDistancia),
    prazoDias: regra.prazoBase + (PRAZO_EXTRA_REGIAO[uf] ?? 3),
    estimado: true,
  };
};

// Braspress cotada no site deles (valor + R$ 15, prazo + 1 dia). Sem CEP ou
// se a cotação falhar, a opção aparece indisponível e fica "Outra transportadora".
// Volumes da Calculadora de Pedidos agrupados por tamanho de caixa:
// [{ volumes, altura, largura, comprimento (cm), pesoKg (o mais pesado do grupo) }].
// Sem tipo de embalagem mapeado: 1 volume da caixa padrão.
export const volumesSugeridos = async (carga, { usarAprendida = true } = {}) => {
  if (usarAprendida && carga.aprendida?.volumes?.length) return volumesDaCaixaAprendida(carga.aprendida);
  // Caixas de envio definidas no produto: N pacotes por caixa (produtos que
  // usam a mesma caixa dividem as caixas).
  const fixas = (carga.fixas || [])
    .filter((g) => g.fracao > 0)
    .map((g) => {
      const volumes = Math.max(1, Math.ceil(g.fracao - 1e-9));
      return { volumes, altura: g.altura, largura: g.largura, comprimento: g.comprimento, pesoKg: g.pesoGramas ? arredondar(g.pesoGramas / 1000 / volumes, 3) : null };
    });
  const temCalculadora = Object.keys(carga.quantidades).length > 0 || (carga.avulsos || []).length > 0;
  if (fixas.length && !temCalculadora) return fixas;
  let calculadas = [{ volumes: 1, ...(carga.aprendida ? CAIXA_PADRAO : carga.caixa), pesoKg: null }];
  try {
    if (temCalculadora) {
      const calculo = await calcularPedidoCompleto({ quantidades: carga.quantidades, medidas: {}, avulsos: carga.avulsos || [] });
      const grupos = new Map();
      for (const v of calculo.volumes || []) {
        if (!v.medidas) continue;
        const chave = [v.medidas.altura, v.medidas.largura, v.medidas.comprimento].join("x");
        const g = grupos.get(chave) || { volumes: 0, ...v.medidas, pesoKg: 0 };
        g.volumes += 1;
        g.pesoKg = Math.max(g.pesoKg, Number(v.pesoKg) || 0);
        grupos.set(chave, g);
      }
      if (grupos.size) calculadas = [...grupos.values()];
      else if (calculo.resumo?.volumes > 1) calculadas[0].volumes = calculo.resumo.volumes;
    }
  } catch {
    // Calculadora sem parâmetros: 1 volume da caixa padrão.
  }
  // Junta com as caixas fixas (mesmo tamanho vira uma linha só).
  for (const f of fixas) {
    const igual = calculadas.find((c) => c.altura === f.altura && c.largura === f.largura && c.comprimento === f.comprimento);
    if (igual) {
      igual.volumes += f.volumes;
      igual.pesoKg = Math.max(Number(igual.pesoKg) || 0, Number(f.pesoKg) || 0) || null;
    } else calculadas.push(f);
  }
  return calculadas;
};

// Caixas = uma linha por tamanho { volumes, altura, largura, comprimento (cm) },
// agrupando os volumes da Calculadora de Pedidos.
// ajuste (só ADMIN): { pesoKg, caixas: [{ volumes, altura, largura, comprimento }] }
// digitados no checkout; campo vazio usa o calculado.
const opcaoBraspress = async (cepLimpo, documento, carga, ajuste) => {
  const base = { metodo: "BRASPRESS", nome: "Braspress - Transportadora", descricao: "Entrega por transportadora" };
  if (cepLimpo.length !== 8) return { ...base, disponivel: false, motivo: "Informe o CEP" };
  if (carga.freteIndisponivel) return { ...base, disponivel: false, motivo: "Frete indisponível para estes produtos — fale com o time de vendas" };
  try {
    const calculadas = (await volumesSugeridos(carga)).map(({ pesoKg, ...c }) => c);
    const numero = (v, max) => {
      const n = Number(String(v ?? "").replace(",", "."));
      return n > 0 ? Math.min(max, n) : null;
    };
    const pesoAjuste = numero(ajuste?.pesoKg, 99999);
    const pesoGramas = pesoAjuste ? Math.round(pesoAjuste * 1000) : Math.max(100, carga.pesoGramas);
    const linhasAjuste = Array.isArray(ajuste?.caixas) ? ajuste.caixas.slice(0, 20) : [];
    const caixas = linhasAjuste.length
      ? linhasAjuste.map((l, n) => {
          const padrao = calculadas[n] || calculadas[0];
          return {
            volumes: Math.round(numero(l?.volumes, 9999) || (calculadas[n] ? padrao.volumes : 1)),
            altura: numero(l?.altura, 999) ?? padrao.altura,
            largura: numero(l?.largura, 999) ?? padrao.largura,
            comprimento: numero(l?.comprimento, 999) ?? padrao.comprimento,
          };
        })
      : calculadas;
    const volumes = caixas.reduce((s, c) => s + c.volumes, 0);
    const cotacao = await cotarBraspress({
      cep: cepLimpo,
      documento: somenteDigitos(documento),
      pesoGramas,
      valorMercadoria: Math.max(1, carga.valorMercadoria),
      caixas,
    });
    return {
      ...base,
      valor: cotacao.valor,
      prazoDias: cotacao.prazoDias,
      disponivel: true,
      volumes,
      pesoKg: pesoGramas / 1000,
      caixas,
      calculadas,
      ajustado: Boolean(pesoAjuste) || linhasAjuste.length > 0,
    };
  } catch (error) {
    console.warn("[Frete] Cotação Braspress falhou:", error.message);
    return { ...base, disponivel: false, motivo: "Cotação indisponível agora — escolha Outra transportadora" };
  }
};

// Limite dos Correios: pedido acima de 30 kg nunca vai por PAC/SEDEX (nem
// pelo cliente nem pela equipe), mesmo que a caixa seja pequena.
export const PESO_MAXIMO_CORREIOS_GRAMAS = 30000;
export const garantirPesoCorreios = (metodoEnvio, pesoGramas) => {
  if (!["PAC", "SEDEX"].includes(metodoEnvio)) return;
  const peso = Number(pesoGramas) || 0;
  if (peso > PESO_MAXIMO_CORREIOS_GRAMAS) {
    const kg = (peso / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1 });
    throw Object.assign(new Error(`Pedido com ${kg} kg: acima de 30 kg não pode ir pelos Correios (PAC/SEDEX). Use transportadora ou retirada.`), { status: 400 });
  }
};

// Opções de entrega do checkout. PAC/SEDEX só com CEP válido; Braspress em
// paralelo (semBraspress quando só interessa Correios).
export const cotarFrete = async ({ cep, uf, itens, documento, semBraspress = false, braspressAjuste = null }) => {
  const carga = await resumirCarga(itens || []);
  const cepLimpo = somenteDigitos(cep);
  const braspress = braspressConfigurada() && !semBraspress ? opcaoBraspress(cepLimpo, documento, carga, braspressAjuste) : null;
  const resposta = await cotarCorreios({ uf, carga, cepLimpo });
  if (braspress) resposta.opcoes.splice(2, 0, await braspress);
  return resposta;
};

const cotarCorreios = async ({ uf, carga, cepLimpo }) => {
  const opcoes = [
    { metodo: "RETIRAR_LOCAL", nome: "Retirar no local", descricao: `Retire em nossa loja: ${(await lerConfiguracao("enderecoLoja")) || ENDERECO_LOJA_PADRAO}`, valor: 0, prazoDias: 0, disponivel: true },
    { metodo: "TRANSPORTADORA", nome: "Outra transportadora", descricao: "O time de vendas entrará em contato", valor: 0, prazoDias: null, disponivel: true },
  ];

  const correios = [
    { metodo: "PAC", nome: "PAC - Correios", descricao: "Entrega econômica" },
    { metodo: "SEDEX", nome: "SEDEX - Correios", descricao: "Entrega expressa" },
  ];

  if (cepLimpo.length !== 8) {
    opcoes.push(...correios.map((c) => ({ ...c, disponivel: false, motivo: "Informe o CEP" })));
    return { opcoes, pesoGramas: carga.pesoGramas };
  }
  if (carga.freteIndisponivel) {
    opcoes.push(...correios.map((c) => ({ ...c, disponivel: false, motivo: "Frete indisponível para estes produtos — fale com o time de vendas" })));
    return { opcoes, pesoGramas: carga.pesoGramas };
  }
  if (carga.pesoGramas > PESO_MAXIMO_CORREIOS_GRAMAS) {
    opcoes.push(...correios.map((c) => ({ ...c, disponivel: false, motivo: "Acima de 30 kg — use transportadora" })));
    return { opcoes, pesoGramas: carga.pesoGramas };
  }

  let cotacaoCorreios = null;
  if (apiCorreiosConfigurada()) {
    try {
      cotacaoCorreios = await cotarServicosApi({
        cep: cepLimpo,
        pesoGramas: Math.max(1, carga.pesoGramas),
        ...carga.caixa,
      });
    } catch (error) {
      console.warn("[Frete] API dos Correios indisponível, usando estimativa:", error.message);
    }
  }

  for (const servico of correios) {
    const doCorreios = cotacaoCorreios?.servicos?.find(
      (s) => s.disponivel && s.nome.toUpperCase().includes(servico.metodo),
    );
    const cotacao = doCorreios
      ? { valor: arredondar(doCorreios.valor), prazoDias: doCorreios.prazoDias, estimado: false }
      : await estimar(servico.metodo, carga.pesoGramas, String(uf || "").toUpperCase());
    opcoes.push({ ...servico, ...cotacao, disponivel: true });
  }

  return { opcoes, pesoGramas: carga.pesoGramas, caixa: carga.caixa };
};
