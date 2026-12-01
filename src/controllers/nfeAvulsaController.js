import * as avulsa from "../services/nfeAvulsaService.js";
import { montarTxt } from "../services/nfeEmissaoService.js";
import { emitenteDaUltimaNota } from "../services/nfemailService.js";
import { responderErro } from "../utils/helpers.js";

// NF-e avulsa (sem pedido) + etiqueta/declaração dos Correios opcionais.

// Erros de preenchimento vindos da API dos Correios viram 400.
const validacaoCorreios = (error) => {
  if (!error.status && /^Preencha|inválido|Informe|Peso deve|não está disponível|indisponível/.test(error.message || "")) error.status = 400;
  return error;
};

const acao = (fn, mensagem) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (error) {
    responderErro(res, validacaoCorreios(error), mensagem);
  }
};

export const listar = acao((req) => avulsa.listarAvulsas({ busca: req.query.busca }), "Erro ao carregar as notas avulsas");

export const previa = acao(async (req) => {
  const nota = await avulsa.prepararAvulsa(req.body || {});
  const txt = nota.bloqueios.length ? null : montarTxt({ ...nota, pedido: { numero: "AVULSA" } }, await emitenteDaUltimaNota());
  return { ...nota, txt };
}, "Erro ao montar a nota avulsa");

export const emitir = acao((req) => avulsa.emitirAvulsa(req.body || {}, req.usuario), "Erro ao emitir a nota avulsa");
export const danfe = acao((req) => avulsa.danfeAvulsa(req.params.id, req.usuario), "Erro ao baixar a DANFE");
export const cotar = acao((req) => avulsa.cotarAvulsa(req.params.id, req.body?.carga || req.body || {}), "Erro ao cotar nos Correios");
export const postar = acao((req) => avulsa.postarAvulsa(req.params.id, req.body || {}, req.usuario), "Erro ao gerar a etiqueta");
export const pdfs = acao((req) => avulsa.pdfsPostagemAvulsa(req.params.id), "Erro ao baixar os PDFs");
