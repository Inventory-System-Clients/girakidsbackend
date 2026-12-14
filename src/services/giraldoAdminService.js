// Ferramentas do Giraldo para ADMINISTRADORES: consultar/editar/cadastrar
// produtos, marcar categoria como licenciada, achar clientes (para tirar
// pedido por eles) e consultar pedidos. Toda gravação passa por duas etapas:
// primeiro devolve a prévia das mudanças; só grava com confirmado=true E
// quando a última fala do administrador foi uma confirmação ("sim", "pode").

import { Op } from "sequelize";
import { sequelize } from "../database/connection.js";
import { Categoria, Pedido, Produto, Usuario } from "../models/index.js";
import { atualizarProduto, criarProduto } from "../controllers/produtoController.js";
import { movimentar } from "./estoqueService.js";
import { formatarNumero } from "./pedidoService.js";
import { arredondar, erroHttp, somenteDigitos } from "../utils/helpers.js";

const CONFIRMACAO = /^\s*(sim|s|pode|pode sim|pode gravar|pode salvar|confirm[oa]|confirmado|isso|isso mesmo|ok|okay|manda|grava|salva|fechado|certo|beleza|claro|com certeza|positivo|correto|exato|faz|fa[cç]a|vai)\b/i;
export const confirmouAgora = (historico) => CONFIRMACAO.test(String(historico?.[historico.length - 1]?.content || ""));

const NAO_CONFIRMOU = {
  precisaConfirmar: true,
  instrucao: "Ainda NÃO gravei. Mostre estas mudanças ao administrador em uma frase e pergunte se pode gravar. Só chame de novo com confirmado=true depois que ele disser sim.",
};

const resumoGestao = (p) => ({
  id: p.id,
  sku: p.sku,
  nome: p.nome,
  categoria: p.categoria,
  precoVendaUnidade: Number(p.precoVenda),
  custoUnidade: p.custo != null ? Number(p.custo) : null,
  unidadesPorPacote: p.unidadesPacote,
  pesoPacoteGramas: p.pesoPacoteGramas,
  estoqueUnidades: Number(p.estoque),
  estoqueMinimo: p.estoqueMinimo,
  modoVenda: p.modoVenda,
  destaque: p.destaque,
  licenciado: Boolean(p.licenciado),
  blackFriday: Boolean(p.blackFriday),
  precoBlackFriday: p.precoBlackFriday != null ? Number(p.precoBlackFriday) : null,
  arquivado: Boolean(p.arquivado),
});

export const buscarProdutosGestao = async ({ busca = "" }) => {
  const t = String(busca).trim().slice(0, 80);
  const where = t
    ? { [Op.or]: [{ nome: { [Op.iLike]: `%${t}%` } }, { sku: { [Op.iLike]: `%${t}%` } }, { categoria: { [Op.iLike]: `%${t}%` } }] }
    : {};
  const produtos = await Produto.findAll({ where, order: [["arquivado", "ASC"], ["nome", "ASC"]], limit: 12 });
  return { encontrados: produtos.length, produtos: produtos.map(resumoGestao) };
};

// Campos que o Giraldo pode alterar (nomes do cadastro).
const CAMPOS_EDITAVEIS = {
  nome: "nome",
  descricao: "descrição",
  categoria: "categoria",
  precoVenda: "preço por unidade",
  custo: "custo por unidade",
  unidadesPacote: "unidades por pacote",
  pesoPacoteGramas: "peso do pacote (g)",
  estoqueMinimo: "estoque mínimo",
  modoVenda: "modo de venda",
  destaque: "selo Mais vendido",
  licenciado: "item licenciado",
  blackFriday: "Black Friday",
  precoBlackFriday: "preço Black Friday",
  precoOriginalBlackFriday: "preço riscado Black Friday",
  arquivado: "arquivado (fora do catálogo)",
  estoque: "estoque (unidades)",
};

const lerAlteracoes = (alteracoes = {}) => {
  const limpas = {};
  for (const [campo, valor] of Object.entries(alteracoes || {})) {
    if (!(campo in CAMPOS_EDITAVEIS) || valor === undefined) continue;
    if (["destaque", "licenciado", "blackFriday", "arquivado"].includes(campo)) limpas[campo] = valor === true || valor === "true" || valor === "sim";
    else if (campo === "modoVenda") limpas[campo] = String(valor).toUpperCase() === "ENCOMENDA" ? "ENCOMENDA" : "PADRAO";
    else if (["nome", "descricao", "categoria"].includes(campo)) limpas[campo] = String(valor).trim().slice(0, campo === "descricao" ? 2000 : 200);
    else {
      const n = Number(String(valor).replace(",", "."));
      if (!Number.isFinite(n) || n < 0) throw erroHttp(400, `Valor inválido para ${CAMPOS_EDITAVEIS[campo]}.`);
      limpas[campo] = n;
    }
  }
  return limpas;
};

export const editarProduto = async ({ produtoId, alteracoes, confirmado }, { usuario, historico }) => {
  const produto = await Produto.findByPk(String(produtoId || ""));
  if (!produto) return { erro: "Produto não encontrado. Use buscar_produtos_gestao para achar o id." };
  const mudar = lerAlteracoes(alteracoes);
  const atual = resumoGestao(produto);
  const deCampo = { precoVenda: atual.precoVendaUnidade, custo: atual.custoUnidade, unidadesPacote: atual.unidadesPorPacote, estoque: atual.estoqueUnidades };
  const mudancas = Object.entries(mudar)
    .map(([campo, para]) => ({ campo: CAMPOS_EDITAVEIS[campo], de: campo in deCampo ? deCampo[campo] : produto[campo], para }))
    .filter((m) => String(m.de ?? "") !== String(m.para ?? ""));
  if (!mudancas.length) return { erro: "Nenhuma mudança: os valores já são esses." };
  if (!confirmado || !confirmouAgora(historico)) return { ...NAO_CONFIRMOU, produto: produto.nome, mudancas };

  const { estoque, arquivado, ...cadastro } = mudar;
  if (Object.keys(cadastro).length) await atualizarProduto(produto.id, cadastro, usuario);
  if (arquivado !== undefined) await produto.update({ arquivado, atualizadoPor: usuario.nome });
  if (estoque !== undefined) {
    await sequelize.transaction(async (transaction) => {
      const travado = await Produto.findByPk(produto.id, { transaction, lock: transaction.LOCK.UPDATE });
      const delta = Math.round(estoque) - Number(travado.estoque);
      if (delta) await movimentar({ produto: travado, delta, tipo: "AJUSTE", motivo: "Ajuste pelo Giraldo (voz/assistente)", usuario, transaction });
    });
  }
  return { gravado: true, produto: resumoGestao(await Produto.findByPk(produto.id)), mudancas };
};

export const cadastrarProduto = async ({ dados = {}, confirmado }, { usuario, historico }) => {
  const nome = String(dados.nome || "").trim();
  const categoria = String(dados.categoria || "").trim();
  const preco = Number(String(dados.precoVenda ?? "").replace(",", "."));
  const faltando = [!nome && "nome", !categoria && "categoria", !(preco >= 0) && "preço por unidade"].filter(Boolean);
  if (faltando.length) return { erro: `Falta: ${faltando.join(", ")}. Pergunte ao administrador (uma coisa por vez).` };
  const corpo = {
    sku: String(dados.sku || "").trim() || `GK${Date.now().toString(36).toUpperCase()}`,
    nome,
    categoria,
    precoVenda: preco,
    unidadesPacote: Math.max(1, Math.round(Number(dados.unidadesPacote) || 1)),
    pesoPacoteGramas: Math.max(0, Math.round(Number(dados.pesoPacoteGramas) || 0)),
    descricao: String(dados.descricao || "").trim() || nome,
    custo: dados.custo != null && dados.custo !== "" ? Number(String(dados.custo).replace(",", ".")) : undefined,
    estoque: Math.max(0, Math.round(Number(dados.estoque) || 0)),
    licenciado: dados.licenciado === true,
    modoVenda: String(dados.modoVenda || "").toUpperCase() === "ENCOMENDA" ? "ENCOMENDA" : "PADRAO",
  };
  if (!confirmado || !confirmouAgora(historico)) return { ...NAO_CONFIRMOU, novoProduto: corpo, observacao: "Sem foto: depois dá para colocar a foto em Gerenciar Produtos." };
  const criado = await criarProduto(corpo, usuario);
  return { gravado: true, produto: resumoGestao(criado) };
};

export const marcarCategoriaLicenciada = async ({ categoria, licenciado = true, confirmado }, { usuario, historico }) => {
  const nome = String(categoria || "").trim();
  const cat = (await Categoria.findOne({ where: { nome: { [Op.iLike]: nome } } })) || (await Categoria.findOne({ where: { nome: { [Op.iLike]: `%${nome}%` } } }));
  if (!cat) return { erro: "Categoria não encontrada.", categorias: (await Categoria.findAll({ attributes: ["nome"], order: [["nome", "ASC"]] })).map((c) => c.nome) };
  const total = await Produto.count({ where: { categoria: cat.nome, arquivado: false } });
  const valor = licenciado !== false;
  if (!confirmado || !confirmouAgora(historico)) return { ...NAO_CONFIRMOU, categoria: cat.nome, produtos: total, licenciado: valor };
  await sequelize.transaction(async (transaction) => {
    await Produto.update({ licenciado: valor, atualizadoPor: usuario.nome }, { where: { categoria: cat.nome }, transaction });
    await cat.update({ licenciado: valor }, { transaction });
  });
  return { gravado: true, categoria: cat.nome, produtos: total, licenciado: valor };
};

const ATRIBUTOS_CLIENTE = ["id", "nome", "email", "telefone", "documento", "documentoTipo", "cep", "rua", "numero", "complemento", "bairro", "cidade", "estado", "etiquetas", "observacaoComercial", "credito", "role"];

export const buscarClientes = async ({ busca = "" }) => {
  const t = String(busca).trim().slice(0, 80);
  if (t.length < 2) return { erro: "Diga pelo menos 2 letras do nome, o CPF/CNPJ ou o telefone." };
  const digitos = somenteDigitos(t);
  const clientes = await Usuario.findAll({
    where: {
      role: "CLIENTE",
      [Op.or]: [
        { nome: { [Op.iLike]: `%${t}%` } },
        { email: { [Op.iLike]: `%${t}%` } },
        ...(digitos.length >= 4 ? [{ documento: { [Op.like]: `%${digitos}%` } }, { telefone: { [Op.like]: `%${digitos}%` } }] : []),
      ],
    },
    attributes: ATRIBUTOS_CLIENTE,
    order: [["nome", "ASC"]],
    limit: 8,
  });
  return {
    encontrados: clientes.length,
    clientes: clientes.map((c) => ({ id: c.id, nome: c.nome, documento: c.documento, cidade: c.cidade ? `${c.cidade}/${c.estado || ""}` : null, telefone: c.telefone })),
  };
};

export const clienteParaCheckout = async (id) => {
  const c = await Usuario.findOne({ where: { id: String(id || ""), role: "CLIENTE" }, attributes: ATRIBUTOS_CLIENTE });
  return c ? c.toJSON() : null;
};

export const consultarPedidos = async ({ busca = "" }) => {
  const t = String(busca).trim().slice(0, 80);
  const numero = /^\d+$/.test(t) ? Number(t) : null;
  const pedidos = await Pedido.findAll({
    where: { tipo: "PEDIDO", ...(t ? { [Op.or]: [...(numero ? [{ numero }] : []), { clienteNome: { [Op.iLike]: `%${t}%` } }] } : {}) },
    attributes: ["id", "numero", "tipo", "clienteNome", "total", "formaPagamento", "metodoEnvio", "statusVendas", "statusFinanceiro", "statusExpedicao", "createdAt", "codigoRastreio", "licenciado"],
    order: [["numero", "DESC"]],
    limit: 8,
  });
  return {
    pedidos: pedidos.map((p) => ({
      numero: formatarNumero(p),
      cliente: p.clienteNome,
      data: p.createdAt,
      total: arredondar(Number(p.total)),
      pagamento: p.formaPagamento,
      entrega: p.metodoEnvio,
      vendas: p.statusVendas,
      financeiro: p.statusFinanceiro,
      expedicao: p.statusExpedicao,
      rastreio: p.codigoRastreio,
      licenciado: Boolean(p.licenciado),
    })),
  };
};

export const INSTRUCOES_ADMIN = `

MODO ADMINISTRADOR (o usuário é administrador da loja; pode falar por voz)
Além de ajudar a comprar, você gerencia a loja de forma inteligente:
- EDITAR PRODUTO: use buscar_produtos_gestao para achar o produto certo (se houver mais de um parecido, pergunte qual). Chame editar_produto SEM confirmado para ver a prévia, mostre em uma frase o que muda (ex.: "Bolinha 32mm: preço por unidade R$ 0,61 → R$ 0,65. Posso gravar?") e só depois do "sim" chame editar_produto com confirmado=true. Nunca diga que gravou sem o retorno "gravado: true". Preço e custo são POR UNIDADE (se ele falar preço do pacote, divida pelas unidades do pacote e diga a conta). Estoque é em unidades.
- CADASTRAR PRODUTO: precisa de nome, categoria e preço por unidade (unidades por pacote padrão 1; peso, custo, estoque e descrição são opcionais). Pergunte só o que faltar, uma coisa por vez; depois mostre o resumo e peça o "sim" antes de chamar cadastrar_produto com confirmado=true.
- CATEGORIA LICENCIADA: marcar_categoria_licenciada (marca/desmarca todos os produtos da categoria de uma vez), também com prévia e "sim".
- TIRAR PEDIDO PARA UM CLIENTE: buscar_clientes; se houver mais de um, pergunte qual; com o cliente definido use a ação escolher_cliente (clienteId) — o carrinho abre com os dados dele. Depois adicione os produtos (buscar_produtos + adicionar_carrinho) e siga o fechamento normal (entrega, pagamento, "Posso finalizar?", finalizar_pedido).
- CONSULTAR PEDIDO: consultar_pedidos (número ou nome do cliente) e responda o status em uma frase.
- Itens licenciados não se misturam com outros no carrinho e pagam só com a forma LICENCIADO.
- Respostas curtas (são lidas em voz alta): uma ou duas frases.`;

export const FERRAMENTAS_ADMIN = [
  {
    type: "function",
    function: {
      name: "buscar_produtos_gestao",
      description: "ADMIN: busca produtos do cadastro (inclusive arquivados) com preço, custo, estoque e flags, para editar.",
      parameters: { type: "object", properties: { busca: { type: "string", description: "Nome, SKU ou categoria." } }, required: ["busca"] },
    },
  },
  {
    type: "function",
    function: {
      name: "editar_produto",
      description: "ADMIN: altera campos de um produto. Sem confirmado devolve a prévia; com confirmado=true (só depois do sim do administrador) grava.",
      parameters: {
        type: "object",
        properties: {
          produtoId: { type: "string" },
          alteracoes: {
            type: "object",
            description: "Campos a mudar: nome, descricao, categoria, precoVenda (por unidade), custo (por unidade), unidadesPacote, pesoPacoteGramas, estoqueMinimo, modoVenda (PADRAO|ENCOMENDA), destaque, licenciado, blackFriday, precoBlackFriday, precoOriginalBlackFriday, arquivado, estoque (unidades).",
          },
          confirmado: { type: "boolean" },
        },
        required: ["produtoId", "alteracoes"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cadastrar_produto",
      description: "ADMIN: cadastra um produto novo. Sem confirmado devolve a prévia; com confirmado=true (depois do sim) grava.",
      parameters: {
        type: "object",
        properties: {
          dados: {
            type: "object",
            description: "nome, categoria, precoVenda (por unidade), unidadesPacote, pesoPacoteGramas, custo, estoque (unidades), descricao, sku, licenciado, modoVenda.",
          },
          confirmado: { type: "boolean" },
        },
        required: ["dados"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "marcar_categoria_licenciada",
      description: "ADMIN: marca (ou desmarca) todos os produtos de uma categoria como licenciados. Prévia sem confirmado; grava com confirmado=true depois do sim.",
      parameters: {
        type: "object",
        properties: { categoria: { type: "string" }, licenciado: { type: "boolean" }, confirmado: { type: "boolean" } },
        required: ["categoria"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_clientes",
      description: "ADMIN: busca clientes cadastrados por nome, e-mail, CPF/CNPJ ou telefone (para tirar pedido por eles).",
      parameters: { type: "object", properties: { busca: { type: "string" } }, required: ["busca"] },
    },
  },
  {
    type: "function",
    function: {
      name: "consultar_pedidos",
      description: "ADMIN: consulta pedidos por número ou nome do cliente (status de vendas, financeiro, expedição, rastreio).",
      parameters: { type: "object", properties: { busca: { type: "string" } }, required: ["busca"] },
    },
  },
];

export const executarFerramentaAdmin = async (nome, args, ctx) => {
  if (nome === "buscar_produtos_gestao") return buscarProdutosGestao(args);
  if (nome === "editar_produto") return editarProduto(args, ctx);
  if (nome === "cadastrar_produto") return cadastrarProduto(args, ctx);
  if (nome === "marcar_categoria_licenciada") return marcarCategoriaLicenciada(args, ctx);
  if (nome === "buscar_clientes") return buscarClientes(args);
  if (nome === "consultar_pedidos") return consultarPedidos(args);
  return null;
};
