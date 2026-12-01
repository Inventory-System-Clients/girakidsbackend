import { DataTypes } from "sequelize";
import { sequelize } from "../database/connection.js";

// NF-e avulsa: emitida pela tela de Pedidos e Notas Fiscais sem pedido do
// site. Guarda os dados usados na nota (para conferir e baixar a DANFE de
// novo) e, se feita, a postagem dos Correios (etiqueta + declaração), que não
// fica ligada a nenhum pedido nem rastreio de cliente.
const NotaAvulsa = sequelize.define(
  "NotaAvulsa",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    // Sequencial próprio (vai no xPed da nota como "AV<numero>").
    numero: { type: DataTypes.INTEGER, allowNull: false, unique: true },
    // Cliente cadastrado (escolhido ou criado com os dados da nota); opcional.
    clienteId: { type: DataTypes.UUID, allowNull: true },
    clienteNome: { type: DataTypes.STRING(150), allowNull: false },
    documento: { type: DataTypes.STRING(14), allowNull: true },
    // { nome, documento, email, telefone, cep, logradouro, numero, complemento, bairro, cidade, uf }
    destino: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    // [{ codigo, nome, quantidade, valorUnitario, total }]
    itens: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
    // { modFrete, transportadora, qVol, pesoKg, valorFrete }
    transporte: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    totais: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    tPag: { type: DataTypes.STRING(3), allowNull: true },
    infCpl: { type: DataTypes.TEXT, allowNull: true },
    // ENVIADA (aguardando NFeMail/SEFAZ), EMITIDA (autorizada) ou REJEITADA
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: "ENVIADA" },
    mensagem: { type: DataTypes.TEXT, allowNull: true },
    numeroNota: { type: DataTypes.STRING(20), allowNull: true },
    chaveAcesso: { type: DataTypes.STRING(60), allowNull: true },
    danfeArquivoId: { type: DataTypes.UUID, allowNull: true },
    // { idPrePostagem, etiqueta, servico, valorFrete, prazoDias, carga, em, por }
    postagem: { type: DataTypes.JSONB, allowNull: true },
    criadoPor: { type: DataTypes.STRING(150), allowNull: true },
  },
  { tableName: "notas_avulsas", timestamps: true, indexes: [{ fields: ["createdAt"] }, { fields: ["documento"] }] },
);

export default NotaAvulsa;
