/* Finanças MaRa — service worker
 * 1) Abre o app mesmo sem internet (cache do "casco" do app).
 * 2) Envia a fila de lançamentos quando a conexão volta, inclusive com
 *    o app fechado, nos navegadores com Background Sync (Chrome/Edge/Android).
 */
importScripts('./outbox.js');

var VERSAO = 'mara-v10';
var SHARE_DB = 'mara-share', SHARE_ST = 'recebidos';

function shareDB() {
  return new Promise(function (res, rej) {
    var r = indexedDB.open(SHARE_DB, 1);
    r.onupgradeneeded = function () { if (!r.result.objectStoreNames.contains(SHARE_ST)) r.result.createObjectStore(SHARE_ST, { keyPath: 'id' }); };
    r.onsuccess = function () { res(r.result); };
    r.onerror = function () { rej(r.error); };
  });
}
function guardarCompartilhados(itens) {
  return shareDB().then(function (db) {
    return new Promise(function (res, rej) {
      var tx = db.transaction(SHARE_ST, 'readwrite');
      itens.forEach(function (i) { tx.objectStore(SHARE_ST).put(i); });
      tx.oncomplete = function () { db.close(); res(); };
      tx.onerror = function () { db.close(); rej(tx.error); };
    });
  });
}
// Recebe os arquivos que o Android manda pelo menu "Compartilhar" e guarda para a
// página abrir no formulário de novo gasto. (Funciona com o app instalado pelo Chrome.)
function receberCompartilhamento(req) {
  var destino = new URL('./?compartilhado=1', self.registration.scope);
  return req.formData().then(function (fd) {
    var arquivos = fd.getAll('arquivo').concat(fd.getAll('arquivos')).filter(function (f) { return f && typeof f === 'object' && f.size > 0; });
    if (!arquivos.length) { destino.searchParams.set('compartilhado', '0'); return Response.redirect(destino.href, 303); }
    var agora = Date.now();
    return guardarCompartilhados(arquivos.map(function (f, i) {
      return { id: 'c' + agora.toString(36) + i + Math.random().toString(36).slice(2, 8), nome: f.name || 'comprovante', mime: f.type || 'application/octet-stream', tamanho: f.size, blob: f, recebidoEm: agora };
    })).then(function () { return Response.redirect(destino.href, 303); });
  }).catch(function () { destino.searchParams.set('compartilhado', 'erro'); return Response.redirect(destino.href, 303); });
}
var CASCO = ['./', './index.html', './outbox.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
var CDN = /^https:\/\/(cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//;

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSAO).then(function (c) { return c.addAll(CASCO); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== VERSAO; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method === 'POST' && url.origin === self.location.origin && url.pathname.endsWith('/compartilhar')) {
    e.respondWith(receberCompartilhamento(req));
    return;
  }
  if (req.method !== 'GET') return;

  // Página: abre na hora pelo cache e busca a versão nova em segundo plano
  // (a atualização aparece na próxima abertura). Sem cache, vai à rede.
  if (req.mode === 'navigate') {
    e.respondWith(caches.open(VERSAO).then(function (c) {
      return c.match('./index.html').then(function (hit) {
        var rede = fetch(req).then(function (res) {
          if (res && res.ok) c.put('./index.html', res.clone());
          return res;
        });
        if (hit) { e.waitUntil(rede.catch(function () {})); return hit; }
        return rede.catch(function () { return caches.match('./index.html'); });
      });
    }));
    return;
  }

  // Arquivos do próprio app e bibliotecas de CDN: cache imediato + atualiza em segundo plano.
  if (url.origin === self.location.origin || CDN.test(req.url)) {
    e.respondWith(caches.open(VERSAO).then(function (c) {
      return c.match(req).then(function (hit) {
        var rede = fetch(req).then(function (res) {
          if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone());
          return res;
        }).catch(function () { return hit; });
        return hit || rede;
      });
    }));
  }
  // Planilha, cotações e brapi: sempre rede (sem cache), tratados pela página.
});

function avisarPaginas(msg) {
  return self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (cs) {
    cs.forEach(function (c) { c.postMessage(msg); });
  });
}

function processarFila() {
  return MaraOutbox.flush({ onProgress: function () { avisarPaginas({ type: 'outbox-progress' }); } }).then(function (r) {
    return avisarPaginas({ type: 'outbox-done', resultado: r }).then(function () {
      // Lançar erro faz o navegador tentar de novo mais tarde.
      if (r.parou === 'rede') throw new Error('sem conexão — nova tentativa agendada');
    });
  });
}

self.addEventListener('sync', function (e) {
  if (e.tag === 'mara-outbox') e.waitUntil(processarFila());
});

self.addEventListener('message', function (e) {
  if (e.data && e.data.type === 'flush') e.waitUntil(processarFila().catch(function () {}));
});
