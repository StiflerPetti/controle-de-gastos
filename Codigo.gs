/**
 * Finanças MaRa — Google Apps Script (v2)
 * Mantém a primeira aba existente para gastos e cria/usa uma aba separada
 * chamada "Investimentos". Os comprovantes ficam privados no Google Drive.
 *
 * Novidades da v2 (compatíveis com o app antigo):
 *  - clientId: cada envio do app traz um identificador único. Se o mesmo
 *    envio chegar duas vezes (internet instável, fila offline), o segundo
 *    é ignorado e responde "duplicate". O ID fica na coluna F da aba de
 *    gastos e na coluna M da aba Investimentos.
 *  - Edição/exclusão conferem se a linha ainda é o lançamento esperado
 *    (data, descrição e valor). Se as linhas tiverem mudado de posição,
 *    o script localiza o lançamento certo em vez de alterar outro.
 *  - LockService nas inclusões para evitar gravações simultâneas.
 */

var COL_CLIENT_ID_GASTOS = 6;          // coluna F
var COL_CLIENT_ID_INVEST = 13;         // coluna M
var JANELA_DEDUPE = 1500;              // últimas linhas verificadas

function obterChaveEsperada() {
  var props = PropertiesService.getScriptProperties();
  var chave = props.getProperty("API_TOKEN");
  if (!chave) {
    chave = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
    props.setProperty("API_TOKEN", chave);
  }
  return chave;
}

function tokenValido(tokenRecebido) {
  var esperada = obterChaveEsperada();
  return Boolean(tokenRecebido && String(tokenRecebido) === String(esperada));
}

function respostaJson(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function formatarDataISO(valor) {
  if (Object.prototype.toString.call(valor) === "[object Date]" && !isNaN(valor.getTime())) {
    return Utilities.formatDate(valor, "America/Sao_Paulo", "yyyy-MM-dd");
  }
  var s = String(valor || "").trim().split("T")[0];
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
    var p = s.split("/");
    return p[2] + "-" + p[1] + "-" + p[0];
  }
  return s;
}

/* ---------------- deduplicação por clientId ---------------- */
function cidValido(cid) {
  return typeof cid === "string" && /^[A-Za-z0-9-]{8,64}$/.test(cid);
}
function jaProcessado(cid, sheet, coluna) {
  if (!cidValido(cid)) return false;
  var cache = CacheService.getScriptCache();
  if (cache.get("cid_" + cid)) return true;
  if (!sheet || !coluna) return false;
  var last = sheet.getLastRow();
  if (last < 1) return false;
  var inicio = Math.max(1, last - JANELA_DEDUPE + 1);
  var ids = sheet.getRange(inicio, coluna, last - inicio + 1, 1).getValues();
  for (var i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]) === cid) return true;
  }
  return false;
}
function marcarProcessado(cid) {
  if (cidValido(cid)) CacheService.getScriptCache().put("cid_" + cid, "1", 21600);
}

/* ---------------- localizar a linha certa ---------------- */
function linhaConfere(rowVals, data) {
  if (data.expectDesc === undefined && data.expectValor === undefined) return true; // app antigo
  var okDesc = data.expectDesc === undefined || String(rowVals[1]) === String(data.expectDesc);
  var okValor = data.expectValor === undefined || Math.abs((parseFloat(rowVals[3]) || 0) - (parseFloat(data.expectValor) || 0)) < 0.005;
  var okData = !data.expectData || formatarDataISO(rowVals[0]) === formatarDataISO(data.expectData);
  return okDesc && okValor && okData;
}
function localizarLinhaGasto(sheet, data) {
  var row = parseInt(data.rowId, 10);
  var last = sheet.getLastRow();
  if (!isNaN(row) && row >= 1 && row <= last) {
    var vals = sheet.getRange(row, 1, 1, 5).getValues()[0];
    if (linhaConfere(vals, data)) return row;
  }
  if (data.expectDesc === undefined) return -1;
  // A posição mudou: procura o mesmo lançamento mais próximo da linha informada.
  var todas = sheet.getRange(1, 1, last, 5).getValues();
  var melhor = -1, dist = Infinity;
  for (var i = 0; i < todas.length; i++) {
    if (linhaConfere(todas[i], data)) {
      var d = Math.abs((i + 1) - (isNaN(row) ? 0 : row));
      if (d < dist) { dist = d; melhor = i + 1; }
    }
  }
  return melhor;
}

function obterAbaInvestimentos(ss) {
  var nome = "Investimentos";
  var sheet = ss.getSheetByName(nome);
  if (!sheet) sheet = ss.insertSheet(nome);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow([
      "ID", "Data", "Tipo", "Ativo", "Valor", "Quantidade",
      "Preço unitário", "Custos", "Observações", "Comprovante URL",
      "Arquivo ID", "Criado em", "Client ID"
    ]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function listarInvestimentos(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, 12).getValues();
  return values.filter(function(r) { return r[0]; }).map(function(r) {
    return {
      id: String(r[0]),
      data: formatarDataISO(r[1]),
      tipo: String(r[2] || "Compra"),
      ativo: String(r[3] || ""),
      valor: Number(r[4]) || 0,
      quantidade: Number(r[5]) || 0,
      preco: Number(r[6]) || 0,
      custos: Number(r[7]) || 0,
      observacoes: String(r[8] || ""),
      comprovanteUrl: String(r[9] || ""),
      arquivoId: String(r[10] || "")
    };
  });
}

function doGet(e) {
  try {
    var token = (e && e.parameter) ? e.parameter.token : "";
    if (!tokenValido(token)) {
      return respostaJson({ error: "unauthorized", gastos: [], investimentos: [], meta: 3000 });
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetFinancas = ss.getSheets()[0];
    var lastRow = sheetFinancas.getLastRow();
    // Lê só as 5 colunas usadas (antes lia a aba inteira).
    var rowsFinancas = lastRow > 0 ? sheetFinancas.getRange(1, 1, lastRow, 5).getValues() : [];

    var metaVal = 3000;
    try {
      var parsedMeta = parseFloat(sheetFinancas.getRange("G1").getValue());
      if (!isNaN(parsedMeta) && parsedMeta > 0) metaVal = parsedMeta;
    } catch (err) {}

    var gastos = [];
    var inicioFin = (rowsFinancas.length > 0 && isNaN(parseFloat(rowsFinancas[0][3]))) ? 1 : 0;
    for (var i = inicioFin; i < rowsFinancas.length; i++) {
      if (rowsFinancas[i][1] || rowsFinancas[i][3] || rowsFinancas[i][3] === 0) {
        gastos.push({
          rowId: i + 1,
          data: formatarDataISO(rowsFinancas[i][0]),
          desc: rowsFinancas[i][1] || "Sem descrição",
          cat: rowsFinancas[i][2] || "Outros",
          valor: parseFloat(rowsFinancas[i][3]) || 0,
          imagemUrl: rowsFinancas[i][4] || ""
        });
      }
    }

    var sheetInvestimentos = obterAbaInvestimentos(ss);
    var investimentos = listarInvestimentos(sheetInvestimentos);

    return respostaJson({ gastos: gastos, investimentos: investimentos, meta: metaVal });
  } catch (err) {
    return respostaJson({ gastos: [], investimentos: [], meta: 3000, error: String(err) });
  }
}

function salvarComprovanteInvestimento(data) {
  if (!data.comprovanteBase64) return { url: "", id: "" };

  var partes = String(data.comprovanteBase64).split(",");
  if (partes.length < 2) throw new Error("Comprovante em formato inválido.");
  var match = partes[0].match(/data:([^;]+);base64/i);
  var mime = match ? match[1].toLowerCase() : "application/octet-stream";
  var permitidos = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
  if (permitidos.indexOf(mime) === -1) throw new Error("Formato de comprovante não permitido.");

  var bytes = Utilities.base64Decode(partes[1]);
  if (bytes.length > 8 * 1024 * 1024) throw new Error("O comprovante ultrapassa o limite de 8 MB.");

  var dataPartes = String(data.data || "").split("-");
  var ano = /^\d{4}$/.test(dataPartes[0] || "") ? dataPartes[0] : String(new Date().getFullYear());
  var mes = parseInt(dataPartes[1], 10);
  if (isNaN(mes) || mes < 1 || mes > 12) mes = new Date().getMonth() + 1;
  var meses = ["01 - Janeiro", "02 - Fevereiro", "03 - Março", "04 - Abril", "05 - Maio", "06 - Junho", "07 - Julho", "08 - Agosto", "09 - Setembro", "10 - Outubro", "11 - Novembro", "12 - Dezembro"];

  var raiz = getOrCreateFolder(DriveApp.getRootFolder(), "Comprovantes_MaRa");
  var pastaInvestimentos = getOrCreateFolder(raiz, "Investimentos");
  var pastaAno = getOrCreateFolder(pastaInvestimentos, ano);
  var pastaMes = getOrCreateFolder(pastaAno, meses[mes - 1]);

  var extensao = mime === "application/pdf" ? ".pdf" : (mime === "image/png" ? ".png" : (mime === "image/webp" ? ".webp" : ".jpg"));
  var nomeBase = String(data.comprovanteNome || "comprovante").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 70);
  var nome = "investimento_" + Utilities.formatDate(new Date(), "America/Sao_Paulo", "yyyyMMdd_HHmmss") + "_" + nomeBase;
  if (!/\.[a-z0-9]{2,5}$/i.test(nome)) nome += extensao;
  var blob = Utilities.newBlob(bytes, mime, nome);
  var arquivo = pastaMes.createFile(blob);
  return { url: arquivo.getUrl(), id: arquivo.getId() };
}

function excluirInvestimentoPorId(sheet, id) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  var ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(id)) {
      var row = i + 2;
      var fileId = sheet.getRange(row, 11).getValue();
      if (fileId) {
        try { DriveApp.getFileById(String(fileId)).setTrashed(true); } catch (e) {}
      }
      sheet.deleteRow(row);
      return true;
    }
  }
  return false;
}

function doPost(e) {
  var lock = null;
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return respostaJson({ result: "error", error: "empty_body" });
    }
    var data = JSON.parse(e.postData.contents);
    if (!tokenValido(data.token)) return respostaJson({ result: "unauthorized", error: "invalid_token" });

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetFinancas = ss.getSheets()[0];
    var cid = data.clientId;

    lock = LockService.getScriptLock();
    lock.waitLock(25000);

    if (data.action === "updateMeta") {
      var novaMeta = parseFloat(data.meta);
      if (isNaN(novaMeta) || novaMeta <= 0) return respostaJson({ result: "error", error: "invalid_meta" });
      sheetFinancas.getRange("G1").setValue(novaMeta);
      return respostaJson({ result: "meta_updated" });
    }

    if (data.action === "update") {
      if (jaProcessado(cid)) return respostaJson({ result: "duplicate" });
      var row = localizarLinhaGasto(sheetFinancas, data);
      if (row < 1) return respostaJson({ result: "error", error: data.expectDesc === undefined ? "invalid_row" : "row_changed" });
      sheetFinancas.getRange(row, 1, 1, 4).setValues([[data.data, data.desc, data.cat, parseFloat(data.valor) || 0]]);
      marcarProcessado(cid);
      return respostaJson({ result: "updated" });
    }

    if (data.action === "delete") {
      if (jaProcessado(cid)) return respostaJson({ result: "duplicate" });
      var rowDel = localizarLinhaGasto(sheetFinancas, data);
      if (rowDel < 1) {
        // Já não existe (ex.: excluído em outro aparelho): considera concluído.
        marcarProcessado(cid);
        return respostaJson({ result: data.expectDesc === undefined ? "error" : "not_found", error: "invalid_row" });
      }
      sheetFinancas.deleteRow(rowDel);
      marcarProcessado(cid);
      return respostaJson({ result: "deleted" });
    }

    if (data.action === "investimentoCreate") {
      var sheetInv = obterAbaInvestimentos(ss);
      if (jaProcessado(cid, sheetInv, COL_CLIENT_ID_INVEST)) return respostaJson({ result: "duplicate" });
      var valorInv = Number(data.valor);
      var ativo = String(data.ativo || "").trim();
      var tipo = String(data.tipo || "Compra");
      var dataInv = formatarDataISO(data.data);
      if (!ativo || !dataInv || !isFinite(valorInv) || valorInv <= 0) {
        return respostaJson({ result: "error", error: "invalid_investment" });
      }
      if (["Compra", "Venda", "Resgate"].indexOf(tipo) === -1) {
        return respostaJson({ result: "error", error: "invalid_operation_type" });
      }
      var comprovante = salvarComprovanteInvestimento(data);
      sheetInv.appendRow([
        Utilities.getUuid(), dataInv, tipo, ativo, valorInv,
        Number(data.quantidade) || 0, Number(data.preco) || 0,
        Number(data.custos) || 0, String(data.observacoes || "").slice(0, 250),
        comprovante.url, comprovante.id,
        Utilities.formatDate(new Date(), "America/Sao_Paulo", "yyyy-MM-dd HH:mm:ss"),
        cidValido(cid) ? cid : ""
      ]);
      marcarProcessado(cid);
      return respostaJson({ result: "investment_created" });
    }

    if (data.action === "investimentoDelete") {
      if (!data.id) return respostaJson({ result: "error", error: "missing_investment_id" });
      var sheetInvDel = obterAbaInvestimentos(ss);
      var excluido = excluirInvestimentoPorId(sheetInvDel, data.id);
      return respostaJson({ result: excluido ? "investment_deleted" : "not_found" });
    }

    // Inclusão de gasto (fluxo original + clientId).
    if (jaProcessado(cid, sheetFinancas, COL_CLIENT_ID_GASTOS)) return respostaJson({ result: "duplicate" });
    var fileUrlGasto = "";
    if (data.imagemBase64) {
      var mainFolderFin = getOrCreateFolder(DriveApp.getRootFolder(), "Comprovantes_MaRa");
      var partesData = String(data.data || "").split("-");
      var anoGasto = (partesData[0] && partesData[0].length === 4) ? partesData[0] : new Date().getFullYear().toString();
      var yearFolderFin = getOrCreateFolder(mainFolderFin, anoGasto);
      var mesNum = parseInt(partesData[1], 10);
      if (isNaN(mesNum) || mesNum < 1 || mesNum > 12) mesNum = new Date().getMonth() + 1;
      var mesesFin = ["01 - Janeiro", "02 - Fevereiro", "03 - Março", "04 - Abril", "05 - Maio", "06 - Junho", "07 - Julho", "08 - Agosto", "09 - Setembro", "10 - Outubro", "11 - Novembro", "12 - Dezembro"];
      var monthFolderFin = getOrCreateFolder(yearFolderFin, mesesFin[mesNum - 1]);
      var partesBase64Fin = String(data.imagemBase64).split(",");
      var matchMime = partesBase64Fin[0].match(/:(.*?);/);
      var mimeTypeFin = (matchMime && matchMime[1]) ? matchMime[1] : "application/pdf";
      var extFin = mimeTypeFin.indexOf("pdf") !== -1 ? ".pdf" : (mimeTypeFin.indexOf("png") !== -1 ? ".png" : (mimeTypeFin.indexOf("webp") !== -1 ? ".webp" : ".jpg"));
      var blobFin = Utilities.newBlob(Utilities.base64Decode(partesBase64Fin[1]), mimeTypeFin, "gasto_" + Date.now() + extFin);
      var fileFin = monthFolderFin.createFile(blobFin);
      fileUrlGasto = fileFin.getUrl();
    }
    var linhaNova = [data.data, data.desc, data.cat, parseFloat(data.valor) || 0, fileUrlGasto];
    if (cidValido(cid)) linhaNova.push(cid);
    sheetFinancas.appendRow(linhaNova);
    marcarProcessado(cid);
    return respostaJson({ result: "success" });
  } catch (err) {
    return respostaJson({ result: "error", error: String(err) });
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (x) {} }
  }
}

function getOrCreateFolder(parentFolder, folderName) {
  var folders = parentFolder.getFoldersByName(folderName);
  return folders.hasNext() ? folders.next() : parentFolder.createFolder(folderName);
}
