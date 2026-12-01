// NF-e avulsa (sem pedido do site), pela aba Pedidos e Notas Fiscais.
// Usa as mesmas regras e a mesma integração da nota do pedido
// (nfeEmissaoService: CFOP, ICMS, TXT da NFeMail) e, se a pessoa quiser, gera
// a etiqueta e a declaração de conteúdo pela API dos Correios — sem ligar a
// postagem a pedido nem a rastreio de cliente.

import { Op } from "sequelize";
import { sequelize } from "../database/connection.js";
import { Arquivo, NotaAvulsa, PedidoNotaFiscal, Usuario } from "../models/index.js";
import {
  ALIQUOTA_CREDITO_PADRAO,
  AUTORIZADA,
  CORREIOS,
  EXCLUIDA,
  PAGAMENTOS_NF,
  REJEITADA,
  VALORES_BAIXOS_PADRAO,
  codigoIbge,
  lerValoresManuais,
  montarTxt,
} from "./nfeEmissaoService.js";
import {
  baixarDanfeNFeMail,
  buscarClienteNFeMail,
  buscarNotaPorPedido,
  buscarNotasPorDocumento,
  emitenteDaUltimaNota,
  enviarTxtNFeMail,
  lerValoresBaixosSalvos,
  listarProdutosNFeMail,
} from "./nfemailService.js";
import { baixarPdfsPostagemApi, cotarServicosApi, criarPostagemApi } from "./correiosApiService.js";
import { garantirClienteCadastrado } from "./pedidoService.js";
import { arredondar, cnpjValido, cpfValido, erroHttp } from "../utils/helpers.js";

const digitos = (v) => String(v ?? "").replace(/\D/g, "");
const texto = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const numeroBr = (v) => {
  if (typeof v === "number") return v;
  const t = String(v ?? "").trim();
  if (!t) return 0;
  return Number(t.includes(",") ? t.replace(/\./g, "").replace(",", ".") : t) || 0;
};
const referencia = (numero) => `AV${numero}`;

// Divide um valor entre as linhas pelo vProd (centavos fecham na última).
const ratear = (valor, linhas) => {
  const total = linhas.reduce((s, l) => s + l.vProd, 0);
  let usado = 0;
  return linhas.map((l, i) => {
    if (i === linhas.length - 1) return arredondar(valor - usado);
    const parte = total ? arredondar((valor * l.vProd) / total) : 0;
    usado += parte;
    return parte;
  });
};

// ---------------------------------------------------------------------------
// Prévia (o que vai em cada campo da nota)
// ---------------------------------------------------------------------------

export const prepararAvulsa = async (dados = {}) => {
  const bloqueios = [];
  const avisos = [];
  const entrada = dados.destino || {};

  // Destinatário (mesmas regras da nota do pedido).
  const documento = digitos(entrada.documento);
  const ehCnpj = documento.length === 14;
  const faltando = [];
  if (documento.length !== 11 && !ehCnpj) faltando.push("CPF/CNPJ");
  else if (ehCnpj ? !cnpjValido(documento) : !cpfValido(documento)) bloqueios.push(`${ehCnpj ? "CNPJ" : "CPF"} inválido: confira os números.`);
  const cadastro = documento.length === 11 || ehCnpj ? await buscarClienteNFeMail(documento).catch(() => null) : null;
  const ie = digitos(cadastro?.num_inscricaoest);
  const isento = /isent/i.test(cadastro?.num_inscricaoest || "");
  if (ehCnpj && !cadastro) {
    bloqueios.push("Cliente CNPJ sem cadastro na NFeMail: cadastre o cliente lá (com a Inscrição Estadual, se tiver) e tente de novo.");
  }
  const contribuinte = ehCnpj && Boolean(ie);
  const cep = digitos(entrada.cep || cadastro?.end_cep);
  const local = cep.length === 8 ? await codigoIbge(cep) : null;
  const uf = texto(entrada.uf || local?.uf || cadastro?.end_uf, 2).toUpperCase();
  const destino = {
    nome: texto(entrada.nome, 150) || cadastro?.raz_social || "",
    documento,
    ehCnpj,
    ie: contribuinte ? ie : "",
    indIEDest: contribuinte ? "1" : isento ? "2" : "9",
    contribuinte,
    cadastradoNFeMail: Boolean(cadastro),
    email: /^\S+@\S+\.\S+$/.test(entrada.email || "") ? texto(entrada.email, 150) : "",
    logradouro: texto(entrada.logradouro, 120) || cadastro?.end_logradouro || "",
    numero: texto(entrada.numero, 20) || cadastro?.end_numero || "",
    complemento: texto(entrada.complemento, 60),
    bairro: texto(entrada.bairro, 60) || cadastro?.end_bairro || "",
    cMun: local?.ibge || (!entrada.cep ? cadastro?.end_ibge : null) || null,
    cidade: local?.cidade || texto(entrada.cidade, 60) || cadastro?.end_municipio || "",
    uf,
    cep,
    fone: digitos(entrada.telefone).replace(/^55(?=\d{10,11}$)/, ""),
  };
  if (!destino.nome) faltando.push("nome");
  if (cep.length !== 8 || !destino.cMun) faltando.push("CEP válido");
  const ROTULOS = { logradouro: "rua", numero: "número", bairro: "bairro", cidade: "cidade", uf: "UF" };
  for (const [campo, rotulo] of Object.entries(ROTULOS)) if (!destino[campo]) faltando.push(rotulo);
  if (faltando.length) bloqueios.push(`Complete os dados do destinatário: ${faltando.join(", ")}.`);

  const cfop = uf === "SP" ? "5102" : ehCnpj ? "6102" : "6108";
  const aliquota = Number(dados.aliquota) > 0 ? Number(dados.aliquota) : ALIQUOTA_CREDITO_PADRAO;
  const csosn = contribuinte ? "101" : "102";

  // Itens: produtos (categorias) cadastrados na NFeMail; produto repetido soma.
  let produtosNFe = await listarProdutosNFeMail();
  if (produtosNFe.some((p) => !/[a-zA-Z]/.test(String(p.dsc_produto || "")))) produtosNFe = await listarProdutosNFeMail({ atualizar: true });
  const porCodigo = new Map(produtosNFe.map((p) => [String(p.cod_produto), p]));
  const [valoresSalvos, valoresManuais] = await Promise.all([lerValoresBaixosSalvos(), lerValoresManuais()]);
  const grupos = new Map();
  for (const item of Array.isArray(dados.itens) ? dados.itens : []) {
    const codigo = String(item?.codigo || "").trim();
    const quantidade = numeroBr(item?.quantidade);
    if (!codigo && !quantidade) continue;
    const nfe = porCodigo.get(codigo);
    if (!nfe) {
      bloqueios.push("Escolha a categoria (produto da NFeMail) de cada item.");
      continue;
    }
    if (!(quantidade > 0)) {
      bloqueios.push(`Informe a quantidade de "${nfe.dsc_produto}".`);
      continue;
    }
    const grupo = grupos.get(codigo) || { nfe, qCom: 0, valorDigitado: 0 };
    grupo.qCom += quantidade;
    const unitario = numeroBr(item?.valorUnitario);
    if (unitario > 0) grupo.valorDigitado = unitario;
    grupos.set(codigo, grupo);
  }
  if (!grupos.size) bloqueios.push("Adicione pelo menos um item na nota.");

  const linhasNota = [];
  for (const [codigo, g] of grupos) {
    if (!/[a-zA-Z]/.test(String(g.nfe.dsc_produto || ""))) {
      bloqueios.push(`O produto "${g.nfe.cod_alternativo}" está sem descrição válida na NFeMail. Corrija o nome dele no cadastro da NFeMail.`);
    }
    // Valor digitado na tela; senão o fixo, o da NFeMail, o guardado e o padrão.
    const candidatos = [
      [g.valorDigitado, "DIGITADO"],
      [Number(valoresManuais[codigo]?.valor || 0), "MANUAL"],
      [Number(g.nfe.val_comercial || 0), "NFEMAIL"],
      [Number(valoresSalvos[codigo]?.valor || 0), "SALVO"],
      [Number(VALORES_BAIXOS_PADRAO[codigo] || 0), "PADRAO"],
    ];
    const [vUnCom, origemValor] = candidatos.find(([v]) => v > 0) || [0, null];
    if (!vUnCom) bloqueios.push(`Informe o valor unitário de "${g.nfe.dsc_produto}" (não há valor cadastrado na NFeMail).`);
    linhasNota.push({
      cProd: g.nfe.cod_alternativo || codigo,
      xProd: g.nfe.dsc_produto,
      ncm: digitos(g.nfe.ncm_produto),
      unidade: g.nfe.cod_unidade || "UN",
      qCom: g.qCom,
      vUnCom,
      vProd: arredondar(g.qCom * vUnCom),
      codigoNFe: codigo,
      origemValor,
    });
  }

  // Transporte: Correios, outra transportadora ou sem transporte.
  const t = dados.transporte || {};
  let transporte;
  if (t.tipo === "SEM") {
    transporte = { tipo: "SEM", modFrete: "9", transportadora: null };
  } else if (t.tipo === "TRANSPORTADORA") {
    const tp = t.transportadora || {};
    const cnpj = digitos(tp.cnpj);
    if (!texto(tp.nome)) bloqueios.push("Informe o nome da transportadora.");
    if (cnpj && !cnpjValido(cnpj)) bloqueios.push("CNPJ da transportadora inválido.");
    transporte = {
      tipo: "TRANSPORTADORA",
      modFrete: ["0", "1"].includes(String(t.modFrete)) ? String(t.modFrete) : /braspress/i.test(tp.nome || "") ? "0" : "1",
      transportadora: { nome: texto(tp.nome, 150), cnpj, ie: texto(tp.ie, 20), endereco: texto(tp.endereco, 120), cidade: texto(tp.cidade, 60), uf: texto(tp.uf, 2).toUpperCase() },
    };
  } else {
    transporte = { tipo: "CORREIOS", modFrete: ["0", "1"].includes(String(t.modFrete)) ? String(t.modFrete) : "1", transportadora: CORREIOS };
  }
  const qVol = Math.max(1, Math.round(numeroBr(t.qVol) || 1));
  const pesoKg = Math.max(0, numeroBr(t.pesoKg));
  if (!pesoKg && transporte.tipo !== "SEM") avisos.push("Peso não informado: a nota sai com peso zero.");
  Object.assign(transporte, { qVol, esp: texto(t.especie, 30) || "VOLUMES", pesoL: pesoKg, pesoB: pesoKg });

  // Totais: produtos + frete cobrado na nota (opcional) - desconto (opcional).
  const vProd = arredondar(linhasNota.reduce((s, l) => s + l.vProd, 0));
  const vFrete = arredondar(Math.max(0, numeroBr(dados.valorFrete)));
  const vDesc = arredondar(Math.min(vProd, Math.max(0, numeroBr(dados.desconto))));
  const fretes = ratear(vFrete, linhasNota);
  const descontos = ratear(vDesc, linhasNota);
  linhasNota.forEach((l, i) => {
    l.vFrete = fretes[i];
    l.vDesc = descontos[i];
    l.vOutro = 0;
    l.vCredICMSSN = contribuinte ? arredondar((l.vProd * aliquota) / 100) : 0;
  });
  const vNF = arredondar(vProd - vDesc + vFrete);

  const tPag = PAGAMENTOS_NF[String(dados.tPag)] ? String(dados.tPag) : "20";
  const pagamento = { tPag, indPag: PAGAMENTOS_NF[tPag].indPag, nome: PAGAMENTOS_NF[tPag].nome, vPag: vNF };

  return {
    destino,
    cfop,
    csosn,
    aliquota,
    itens: linhasNota,
    totais: { vProd, vDesc, vFrete, vOutro: 0, vNF },
    transporte,
    pagamento,
    infCpl: texto(dados.infCpl, 2000),
    avisos,
    bloqueios: [...new Set(bloqueios)],
    produtosNFeMail: produtosNFe
      .filter((p) => !p.inf_inativo && /[a-zA-Z]/.test(String(p.dsc_produto || "")))
      .map((p) => {
        const codigo = String(p.cod_produto);
        const valor = Number(valoresManuais[codigo]?.valor || p.val_comercial || valoresSalvos[codigo]?.valor || VALORES_BAIXOS_PADRAO[codigo] || 0);
        return { codigo, nome: p.dsc_produto, ncm: p.ncm_produto, unidade: p.cod_unidade || "UN", valor };
      }),
  };
};

// ---------------------------------------------------------------------------
// Emissão
// ---------------------------------------------------------------------------

const emAndamento = new Set();
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

const serializar = (n) => ({
  id: n.id,
  numero: n.numero,
  referencia: referencia(n.numero),
  clienteId: n.clienteId,
  clienteNome: n.clienteNome,
  documento: n.documento,
  destino: n.destino,
  itens: n.itens,
  transporte: n.transporte,
  totais: n.totais,
  tPag: n.tPag,
  infCpl: n.infCpl,
  status: n.status,
  mensagem: n.mensagem,
  numeroNota: n.numeroNota,
  chaveAcesso: n.chaveAcesso,
  temDanfe: Boolean(n.danfeArquivoId),
  danfeArquivoId: n.danfeArquivoId,
  postagem: n.postagem,
  criadoPor: n.criadoPor,
  createdAt: n.createdAt,
});

export const listarAvulsas = async ({ busca } = {}) => {
  const termo = texto(busca, 100);
  const where = termo
    ? {
        [Op.or]: [
          { clienteNome: { [Op.iLike]: `%${termo}%` } },
          ...(digitos(termo) ? [{ documento: { [Op.like]: `%${digitos(termo)}%` } }, { numeroNota: digitos(termo) }] : []),
        ],
      }
    : {};
  return (await NotaAvulsa.findAll({ where, order: [["createdAt", "DESC"]], limit: 50 })).map(serializar);
};

const salvarDanfe = async (nota, numeroNota, danfe, usuario) => {
  const arquivo = await Arquivo.create({ nome: `DANFE-${numeroNota}.pdf`, mime: "application/pdf", tamanho: danfe.length, dados: danfe, enviadoPor: usuario?.nome || null });
  await nota.update({ danfeArquivoId: arquivo.id });
  return arquivo.id;
};

// Cliente da nota: o escolhido na tela ou, se pedirem, cadastra/completa com
// os dados da nota (fica disponível na busca de clientes depois).
const resolverCliente = async (dados, destino) => {
  if (dados.clienteId) {
    const cliente = await Usuario.findOne({ where: { id: String(dados.clienteId), role: "CLIENTE" } });
    if (!cliente) throw erroHttp(400, "Cliente escolhido não encontrado.");
    return { usuario: cliente, criado: false };
  }
  if (!dados.salvarCliente) return null;
  const entrada = dados.destino || {};
  return sequelize.transaction((transaction) =>
    garantirClienteCadastrado(
      {
        clienteNome: destino.nome,
        clienteEmail: destino.email || null,
        clienteTelefone: digitos(entrada.telefone) || null,
        documento: destino.documento,
        documentoTipo: destino.ehCnpj ? "CNPJ" : "CPF",
        cep: destino.cep,
        rua: destino.logradouro,
        numeroEndereco: destino.numero,
        complemento: destino.complemento || null,
        bairro: destino.bairro,
        cidade: destino.cidade,
        estado: destino.uf,
      },
      transaction,
    ),
  );
};

export const emitirAvulsa = async (dados = {}, usuario) => {
  const chaveTrava = digitos(dados.destino?.documento) || "sem-documento";
  if (emAndamento.has(chaveTrava)) throw erroHttp(409, "Já há uma nota sendo emitida para este destinatário. Aguarde.");
  emAndamento.add(chaveTrava);
  try {
    const previa = await prepararAvulsa(dados);
    if (previa.bloqueios.length) throw erroHttp(400, previa.bloqueios.join(" "));
    const cliente = await resolverCliente(dados, previa.destino);

    // Número sequencial da nota avulsa (vai no xPed como AV<numero>).
    const nota = await sequelize.transaction(async (transaction) => {
      await sequelize.query("LOCK TABLE notas_avulsas IN SHARE ROW EXCLUSIVE MODE", { transaction });
      const ultimo = (await NotaAvulsa.max("numero", { transaction })) || 0;
      return NotaAvulsa.create(
        {
          numero: ultimo + 1,
          clienteId: cliente?.usuario?.id || null,
          clienteNome: previa.destino.nome,
          documento: previa.destino.documento,
          destino: { ...previa.destino, telefone: digitos(dados.destino?.telefone) },
          itens: previa.itens.map((l) => ({ codigo: l.codigoNFe, nome: l.xProd, unidade: l.unidade, quantidade: l.qCom, valorUnitario: l.vUnCom, total: l.vProd })),
          transporte: { tipo: previa.transporte.tipo, modFrete: previa.transporte.modFrete, transportadora: previa.transporte.transportadora?.nome || null, qVol: previa.transporte.qVol, pesoKg: previa.transporte.pesoB },
          totais: previa.totais,
          tPag: previa.pagamento.tPag,
          infCpl: previa.infCpl || null,
          status: "ENVIADA",
          criadoPor: usuario?.nome || null,
        },
        { transaction },
      );
    });

    const ref = referencia(nota.numero);
    const emit = await emitenteDaUltimaNota();
    const txt = montarTxt({ ...previa, pedido: { numero: ref } }, emit);

    // A nova nota é a que aparece/muda depois do envio (busca pela referência
    // e pelo CPF/CNPJ do destinatário).
    const notasDoDestino = async () => {
      const [porRef, porDoc] = await Promise.all([
        buscarNotaPorPedido(ref).catch(() => []),
        buscarNotasPorDocumento(previa.destino.documento).catch(() => []),
      ]);
      return [...porRef, ...porDoc];
    };
    const identificar = (n) => String(n.idNFeMail ?? n.chaveAcessoNFe ?? n.numeroNota);
    const assinatura = (n) => `${n.codigoStatus}|${n.status}|${n.chaveAcessoNFe || ""}`;
    const antes = new Map((await notasDoDestino()).map((n) => [identificar(n), assinatura(n)]));
    await enviarTxtNFeMail(txt);

    let emitida = null;
    let criada = null;
    for (let tentativa = 0; tentativa < 20 && !emitida; tentativa += 1) {
      await esperar(tentativa ? 3000 : 2000);
      const mudaram = (await notasDoDestino()).filter(
        (n) => antes.get(identificar(n)) !== assinatura(n) && !EXCLUIDA(n) && !(antes.has(identificar(n)) && REJEITADA(n)),
      );
      const nova = mudaram.find(AUTORIZADA) || mudaram[0] || null;
      if (nova) {
        criada = nova;
        if (REJEITADA(nova)) break;
      }
      if (AUTORIZADA(nova)) emitida = nova;
    }

    if (!emitida) {
      const rejeitada = criada && REJEITADA(criada);
      const mensagem = criada
        ? rejeitada
          ? `Nota ${criada.numeroNota} rejeitada pela SEFAZ: ${criada.status}`
          : `Nota ${criada.numeroNota} criada na NFeMail, mas ainda não transmitida (em digitação). Veja em Emissão › NFe; depois de transmitir, baixe a DANFE aqui.`
        : "A NFeMail recebeu o arquivo, mas a nota não apareceu. Veja o histórico em Emissão › NFe › Importar.";
      await nota.update({ status: rejeitada ? "REJEITADA" : "ENVIADA", mensagem, numeroNota: criada?.numeroNota ? String(criada.numeroNota) : null });
      return { emitida: false, mensagem, nota: serializar(nota), clienteCriado: Boolean(cliente?.criado) };
    }

    await nota.update({ status: "EMITIDA", mensagem: null, numeroNota: String(emitida.numeroNota), chaveAcesso: emitida.chaveAcessoNFe });
    let danfe = null;
    let erroDanfe = null;
    try {
      danfe = await baixarDanfeNFeMail(emitida.chaveAcessoNFe);
      await salvarDanfe(nota, emitida.numeroNota, danfe, usuario);
    } catch (error) {
      erroDanfe = error.message;
    }
    // Aparece também no controle de Pedidos e Notas Fiscais.
    await PedidoNotaFiscal.create({
      clienteNome: previa.destino.nome.slice(0, 150),
      numeroPedido: `Avulsa ${ref}`,
      dataPedido: new Date().toISOString().slice(0, 10),
      numeroNota: String(emitida.numeroNota),
      dataNota: new Date().toISOString().slice(0, 10),
      tipoFrete: previa.transporte.modFrete === "0" ? "CIF" : previa.transporte.modFrete === "1" ? "FOB" : null,
      transportadora: previa.transporte.transportadora?.nome?.slice(0, 150) || null,
      valorNota: previa.totais.vNF,
      chaveAcessoNFe: emitida.chaveAcessoNFe,
      origemDados: "MANUAL",
      observacoes: "NF-e avulsa (sem pedido do site).",
      usuarioId: usuario?.id || null,
    }).catch((e) => console.warn("[NF-e avulsa] Registro no controle não criado:", e.message));

    return {
      emitida: true,
      nota: serializar(nota),
      danfe: danfe ? danfe.toString("base64") : null,
      erroDanfe,
      clienteCriado: Boolean(cliente?.criado),
      clienteId: cliente?.usuario?.id || null,
    };
  } finally {
    emAndamento.delete(chaveTrava);
  }
};

const obterAvulsa = async (id) => {
  const nota = await NotaAvulsa.findByPk(id);
  if (!nota) throw erroHttp(404, "Nota avulsa não encontrada.");
  return nota;
};

// DANFE de novo (ou a primeira vez, quando a nota foi transmitida depois).
export const danfeAvulsa = async (id, usuario) => {
  const nota = await obterAvulsa(id);
  if (!nota.chaveAcesso) {
    const achada = (await buscarNotaPorPedido(referencia(nota.numero)).catch(() => [])).find(AUTORIZADA);
    if (!achada) throw erroHttp(400, "Ainda não há nota autorizada na NFeMail. Transmita a nota por lá e tente de novo.");
    await nota.update({ status: "EMITIDA", mensagem: null, numeroNota: String(achada.numeroNota), chaveAcesso: achada.chaveAcessoNFe });
  }
  const danfe = await baixarDanfeNFeMail(nota.chaveAcesso);
  if (!nota.danfeArquivoId) await salvarDanfe(nota, nota.numeroNota, danfe, usuario);
  return { nota: serializar(nota), danfe: danfe.toString("base64") };
};

// ---------------------------------------------------------------------------
// Correios: etiqueta + declaração de conteúdo (sem pedido/rastreio de cliente)
// ---------------------------------------------------------------------------

const lerCarga = (carga = {}) => ({
  pesoGramas: Math.round(numeroBr(carga.pesoGramas)),
  altura: numeroBr(carga.altura),
  largura: numeroBr(carga.largura),
  comprimento: numeroBr(carga.comprimento),
});

export const cotarAvulsa = async (id, carga) => {
  const nota = await obterAvulsa(id);
  return cotarServicosApi({ ...lerCarga(carga), cep: nota.destino?.cep });
};

const postando = new Set();
export const postarAvulsa = async (id, { carga, servicoId, forcar } = {}, usuario) => {
  if (postando.has(id)) throw erroHttp(409, "Esta etiqueta já está sendo gerada. Aguarde.");
  postando.add(id);
  try {
    const nota = await obterAvulsa(id);
    if (nota.postagem?.idPrePostagem && forcar !== true) throw erroHttp(409, "Esta nota já tem etiqueta dos Correios. Use “Baixar PDFs”.");
    if (!servicoId) throw erroHttp(400, "Escolha o serviço (PAC, SEDEX...).");
    const d = nota.destino || {};
    const resultado = await criarPostagemApi({
      destinatario: {
        nome: d.nome,
        cep: d.cep,
        logradouro: d.logradouro,
        numero: d.numero,
        complemento: d.complemento,
        bairro: d.bairro,
        cidade: d.cidade,
        uf: d.uf,
        telefone: d.telefone || d.fone,
        email: d.email,
        documento: d.documento,
      },
      carga: lerCarga(carga),
      servicoId,
      observacao: nota.numeroNota ? `NF ${nota.numeroNota} GIRA KIDS` : `NOTA AVULSA ${referencia(nota.numero)}`,
      valorDeclarado: Number(nota.totais?.vNF || 0),
      itensDeclaracao: (nota.itens || []).map((i) => ({ conteudo: i.nome, quantidade: i.quantidade, valor: i.total })),
    });
    await nota.update({
      postagem: {
        idPrePostagem: resultado.idConhecimento,
        etiqueta: resultado.etiqueta || null,
        servico: resultado.servico.nome,
        valorFrete: resultado.servico.valor || null,
        prazoDias: resultado.servico.prazoDias || null,
        carga: lerCarga(carga),
        em: new Date().toISOString(),
        por: usuario?.nome || null,
      },
    });
    return { nota: serializar(nota), etiqueta: resultado.etiqueta, servico: resultado.servico, arquivos: resultado.arquivos, errosPdf: resultado.errosPdf };
  } finally {
    postando.delete(id);
  }
};

export const pdfsPostagemAvulsa = async (id) => {
  const nota = await obterAvulsa(id);
  if (!nota.postagem?.idPrePostagem) throw erroHttp(400, "Esta nota ainda não tem etiqueta dos Correios.");
  return baixarPdfsPostagemApi(nota.postagem.idPrePostagem, nota.postagem.etiqueta || referencia(nota.numero));
};
