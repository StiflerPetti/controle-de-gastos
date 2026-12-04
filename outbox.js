/*
 * Finanças MaRa — fila de envio (outbox)
 * Compartilhado entre a página e o service worker (importScripts).
 * Cada envio vira um item no IndexedDB e só é apagado quando a
 * planilha confirma o recebimento. O clientId permite ao Apps Script
 * ignorar reenvios do mesmo item (evita lançamentos duplicados).
 */
(function (g) {
  'use strict';
  var DB = 'mara-db', ST = 'outbox', LOCK = 'mara-outbox-lock';
  var OK = ['success', 'updated', 'deleted', 'meta_updated', 'investment_created', 'investment_deleted', 'duplicate', 'not_found', 'config_updated'];
  var memoria = null; // fallback se o IndexedDB estiver indisponível

  function abrir() {
    return new Promise(function (res, rej) {
      if (!g.indexedDB) return rej(new Error('sem indexedDB'));
      var r = g.indexedDB.open(DB, 1);
      r.onupgradeneeded = function () {
        if (!r.result.objectStoreNames.contains(ST)) r.result.createObjectStore(ST, { keyPath: 'clientId' });
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function tx(modo, fn) {
    return abrir().then(function (db) {
      return new Promise(function (res, rej) {
        var t = db.transaction(ST, modo), saida;
        var req = fn(t.objectStore(ST));
        if (req) req.onsuccess = function () { saida = req.result; };
        t.oncomplete = function () { db.close(); res(saida); };
        t.onerror = t.onabort = function () { db.close(); rej(t.error); };
      });
    }).catch(function (e) {
      if (!memoria) memoria = new Map();
      return fn(null, e);
    });
  }
  function listar() {
    return tx('readonly', function (s) {
      if (!s) return null;
      return s.getAll();
    }).then(function (v) {
      var lista = v || (memoria ? Array.from(memoria.values()) : []);
      return lista.sort(function (a, b) { return a.createdAt - b.createdAt; });
    });
  }
  function salvar(item) {
    return tx('readwrite', function (s) { if (!s) { memoria.set(item.clientId, item); return null; } return s.put(item); });
  }
  function apagar(id) {
    return tx('readwrite', function (s) { if (!s) { memoria.delete(id); return null; } return s.delete(id); });
  }

  function traduzir(err) {
    var m = {
      invalid_row: 'Linha inválida na planilha', row_changed: 'A linha mudou na planilha (recarregue e tente de novo)',
      invalid_meta: 'Teto inválido', invalid_investment: 'Dados do investimento inválidos',
      invalid_operation_type: 'Tipo de operação inválido', missing_investment_id: 'Registro sem identificação',
      empty_body: 'Envio vazio', invalid_brapi_token: 'Token da brapi em formato inválido'
    };
    return m[err] || String(err || 'Erro desconhecido').slice(0, 160);
  }

  function enviar(item) {
    var corpo = JSON.stringify(Object.assign({}, item.payload, { clientId: item.clientId }));
    return fetch(item.url, {
      method: 'POST', body: corpo, redirect: 'follow', cache: 'no-store',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }
    }).then(function (res) {
      if (!res.ok) return { tipo: 'rede', msg: 'HTTP ' + res.status };
      return res.json().then(function (j) {
        var r = String((j && j.result) || '');
        if (OK.indexOf(r) !== -1) return { tipo: 'ok', result: r };
        if (r === 'unauthorized') return { tipo: 'auth', msg: 'Chave de acesso inválida' };
        var e = String((j && j.error) || 'erro');
        if (/lock|timed out|tempo|service invoked|servi[cç]o|too many/i.test(e)) return { tipo: 'rede', msg: e };
        return { tipo: 'falha', msg: traduzir(e) };
      }, function () { return { tipo: 'rede', msg: 'Resposta inesperada do servidor' }; });
    }, function () {
      // Falha de rede ou de leitura (CORS). Se o aparelho está online,
      // tenta o envio "cego" usado pela versão anterior. O Apps Script
      // atualizado descarta duplicados pelo clientId.
      var online = !g.navigator || g.navigator.onLine !== false;
      if (!online) return { tipo: 'rede', msg: 'Sem conexão' };
      return fetch(item.url, { method: 'POST', mode: 'no-cors', body: corpo, headers: { 'Content-Type': 'text/plain;charset=utf-8' } })
        .then(function () { return { tipo: 'ok', result: 'sem_confirmacao' }; }, function () { return { tipo: 'rede', msg: 'Sem conexão' }; });
    });
  }

  function flush(opts) {
    opts = opts || {};
    var aviso = opts.onProgress || function () {};
    var rodar = function () {
      return listar().then(function (itens) {
        var enviados = 0, parou = null, i = 0;
        function proximo() {
          if (i >= itens.length || parou) return Promise.resolve();
          var it = itens[i++];
          if (it.status === 'falhou' || it.status === 'auth') return proximo();
          it.status = 'enviando'; it.attempts = (it.attempts || 0) + 1; it.lastTry = Date.now();
          return salvar(it).then(function () { aviso(); return enviar(it); }).then(function (r) {
            if (r.tipo === 'ok') { enviados++; return apagar(it.clientId).then(function () { aviso(); return proximo(); }); }
            it.lastError = r.msg;
            if (r.tipo === 'rede') { it.status = 'fila'; parou = 'rede'; }
            else if (r.tipo === 'auth') { it.status = 'auth'; parou = 'auth'; }
            else { it.status = 'falhou'; }
            return salvar(it).then(function () { aviso(); return proximo(); });
          });
        }
        return proximo().then(function () {
          return listar().then(function (resto) {
            return {
              enviados: enviados, parou: parou, restantes: resto.length,
              aguardandoRede: resto.filter(function (x) { return x.status === 'fila' || x.status === 'enviando'; }).length
            };
          });
        });
      });
    };
    if (g.navigator && g.navigator.locks && g.navigator.locks.request) {
      return g.navigator.locks.request(LOCK, rodar);
    }
    return rodar();
  }

  function trocarToken(token) {
    return listar().then(function (itens) {
      return Promise.all(itens.map(function (it) {
        it.payload.token = token;
        if (it.status === 'auth') { it.status = 'fila'; it.lastError = ''; }
        return salvar(it);
      }));
    });
  }

  g.MaraOutbox = { listar: listar, salvar: salvar, apagar: apagar, flush: flush, trocarToken: trocarToken };
})(typeof self !== 'undefined' ? self : this);
