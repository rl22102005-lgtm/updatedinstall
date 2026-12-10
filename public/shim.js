/* StockDesk: makes the POS's shared data (items, bills, purchases, suppliers, codes) live on the server.
   The POS code keeps calling localStorage exactly as before; this file answers those calls from a server-backed copy.
   Per-device things (held bills, settings) stay in the browser. */
(function () {
  "use strict";
  if (window.__sdShim) return; window.__sdShim = true;
  var KEYS = { inventory_products: 1, sales_bills: 1, gst_purchase_bills: 1, suppliers: 1, coupons: 1 };
  var LITE = { sales_bills: 1 }; // append-only: tracked by id only (keeps memory low)
  var real = window.localStorage, CID = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var cache = {}, bm = {}, bj = {}, outbox = [], sending = false, timer = 0, fatal = false, lastSeq = 0, evq = {}, gapTimer = 0, migrating = false, failTimer = 0;
  var r3 = function (v) { return Math.round(v * 1000) / 1000; };
  var parse = function (s) { try { var a = JSON.parse(s); return Array.isArray(a) ? a : []; } catch (e) { return []; } };
  var keys = Object.keys(KEYS);

  function bar(msg) {
    var b = document.getElementById("sd-bar");
    if (!msg) { if (b) b.remove(); return; }
    if (!b) { b = document.createElement("div"); b.id = "sd-bar"; b.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:99999;background:#c54848;color:#fff;text-align:center;padding:8px;font:600 14px sans-serif"; (document.body || document.documentElement).appendChild(b); }
    b.textContent = msg;
  }
  var dot = null, lastSaved = "";
  function badge(state) { // small dot, bottom-left: green = connected and saved, amber = saving, red = not reaching the server
    if (!dot) {
      dot = document.createElement("div");
      dot.style.cssText = "position:fixed;left:8px;bottom:8px;width:11px;height:11px;border-radius:50%;z-index:99998;opacity:.85";
      (document.body || document.documentElement).appendChild(dot);
    }
    dot.style.background = state === "ok" ? "#2f9e68" : state === "busy" ? "#d69e2e" : "#c54848";
    dot.title = state === "ok" ? "Connected to the POS server. Data is saved on the server" + (lastSaved ? " (last save " + lastSaved + ")" : "") : state === "busy" ? "Saving..." : "Cannot reach the POS server";
  }
  document.addEventListener("DOMContentLoaded", function () { if (snap) badge("ok"); });
  function showFatal(msg) {
    fatal = true;
    document.addEventListener("DOMContentLoaded", function () {
      var d = document.createElement("div");
      d.style.cssText = "position:fixed;inset:0;background:#fff;z-index:99999;display:flex;align-items:center;justify-content:center;text-align:center;font:18px sans-serif;padding:24px";
      d.innerHTML = "<div><h2>" + msg + "</h2><p>Check that the host computer is on and on the same Wi-Fi, then <a href=''>reload</a>.</p></div>";
      document.body.appendChild(d);
    });
  }
  function track(k, arr) { // remember what the server is known to have (as of our last send)
    bm[k] = {}; bj[k] = {};
    arr.forEach(function (o) { if (o && o.id != null) { bm[k][o.id] = LITE[k] ? 1 : o; if (!LITE[k]) bj[k][o.id] = JSON.stringify(o); } });
  }

  /* ---- load everything once, synchronously, so the unchanged POS code can start normally ---- */
  var snap = null;
  try { var x = new XMLHttpRequest(); x.open("GET", "/api/snapshot", false); x.send(); if (x.status === 200) snap = JSON.parse(x.responseText); } catch (e) {}
  if (!snap) { keys.forEach(function (k) { cache[k] = "[]"; track(k, []); }); showFatal("Cannot reach the POS server"); }
  else {
    lastSeq = snap._seq;
    keys.forEach(function (k) { var a = snap[k] || []; cache[k] = JSON.stringify(a); track(k, a); });
    // first run only: bring data that already exists in this browser over to the server
    if (!snap.inventory_products.length && !snap.sales_bills.length && !real.getItem("__sd_migrated")) {
      var any = false, loc = {};
      keys.forEach(function (k) { var a = parse(real.getItem(k)); loc[k] = a; if (a.length) any = true; });
      if (any) { keys.forEach(function (k) { cache[k] = JSON.stringify(loc[k]); }); migrating = true; timer = setTimeout(flush, 0); }
    }
  }

  /* ---- send local changes: compare with what the server has, send only the differences ---- */
  function diff(k) {
    var nw = parse(cache[k]), up = [], seen = {}, lite = LITE[k];
    nw.forEach(function (n) {
      if (!n || n.id == null) return; seen[n.id] = 1;
      if (!(n.id in bm[k])) { up.push({ op: "add", obj: n }); return; }
      if (lite) return;
      if (JSON.stringify(n) === bj[k][n.id]) return;
      var o = bm[k][n.id];
      if (k === "inventory_products") { // stock travels as a +/- change, never as an absolute number, so two cashiers can't overwrite each other
        var p = {}; Object.keys(n).forEach(function (f) { if (f !== "qty" && f !== "id" && JSON.stringify(n[f]) !== JSON.stringify(o[f])) p[f] = n[f]; });
        up.push({ op: "edit", id: n.id, patch: p, dq: r3((+n.qty || 0) - (+o.qty || 0)) });
      } else up.push({ op: "edit", obj: n });
    });
    var del = Object.keys(bm[k]).filter(function (id) { return !seen[id]; });
    if (!up.length && !del.length) return null;
    track(k, nw);
    return { upsert: up, del: del };
  }
  function flush() {
    timer = 0; if (fatal) return;
    var ch = {}, any = false;
    keys.forEach(function (k) { var d = diff(k); if (d) { ch[k] = d; any = true; } });
    if (any) outbox.push({ mig: migrating, body: { tx: CID + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6), cid: CID, changes: ch } });
    if (any) migrating = false;
    pump();
  }
  function pump() {
    if (sending || !outbox.length) return;
    sending = true; var item = outbox[0]; badge("busy");
    fetch("/api/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item.body) })
      .then(function (r) { return r.json().then(function (j) { return { r: r, j: j }; }); })
      .then(function (z) {
        outbox.shift(); sending = false;
        if (z.r.ok) { bar(""); lastSaved = new Date().toLocaleTimeString(); badge("ok"); if (item.mig) real.setItem("__sd_migrated", "1"); queueEvent(z.j); pump(); }
        else { alert("The server did not accept a change: " + ((z.j && z.j.error) || z.r.status) + "\nThe latest data will be reloaded."); location.reload(); }
      })
      .catch(function () { sending = false; badge("bad"); bar("Server not reachable - retrying. Your changes are kept until it reconnects."); clearTimeout(failTimer); failTimer = setTimeout(pump, 3000); });
  }
  window.addEventListener("beforeunload", function (e) { if (outbox.length || timer) { e.preventDefault(); e.returnValue = ""; } });

  /* ---- receive changes (from this device's own saves and from other devices), strictly in order ---- */
  function fire(k) { try { window.dispatchEvent(new StorageEvent("storage", { key: k })); } catch (e) {} }
  function queueEvent(ev) {
    if (!ev) return;
    if (ev.reload) { location.reload(); return; }
    if (!ev.seq || ev.seq <= lastSeq) return;
    evq[ev.seq] = ev; drain();
  }
  function drain() {
    while (evq[lastSeq + 1]) { var e = evq[lastSeq + 1]; delete evq[lastSeq + 1]; lastSeq = e.seq; applyEvent(e); }
    if (Object.keys(evq).length && !gapTimer) gapTimer = setTimeout(function () { gapTimer = 0; if (Object.keys(evq).length) resync(); }, 1500);
  }
  function applyEvent(e) { Object.keys(e.changes || {}).forEach(function (k) { applyRemote(k, e.changes[k].upsert || [], e.changes[k].del || []); }); }
  function applyRemote(k, ups, dels) {
    var changed = false;
    if (LITE[k] && !dels.length && ups.length && ups.every(function (r) { return !(r.id in bm[k]); })) { // fast path: new bills go to the front
      cache[k] = "[" + ups.map(function (r) { return JSON.stringify(r); }).join(",") + (cache[k].length > 2 ? "," : "") + cache[k].slice(1);
      ups.forEach(function (r) { bm[k][r.id] = 1; }); fire(k); return;
    }
    var arr = parse(cache[k]), idx = {}, front = [];
    arr.forEach(function (x, i) { idx[x.id] = i; });
    ups.forEach(function (r) {
      var i = idx[r.id], o = bm[k][r.id];
      if (i === undefined) { (k === "sales_bills" ? front : arr).push(r); }
      else if (k === "inventory_products" && o && JSON.stringify(arr[i]) !== bj[k][r.id]) // this device has an unsent stock change: keep it on top of the server's number
        arr[i] = Object.assign({}, r, { qty: r3(r.qty + (arr[i].qty - o.qty)) });
      else arr[i] = r;
      bm[k][r.id] = LITE[k] ? 1 : r; if (!LITE[k]) bj[k][r.id] = JSON.stringify(r); changed = true;
    });
    dels.forEach(function (id) { if (idx[id] !== undefined) { arr[idx[id]] = null; changed = true; } delete bm[k][id]; if (bj[k]) delete bj[k][id]; });
    if (changed) { cache[k] = JSON.stringify(front.concat(arr.filter(Boolean))); fire(k); }
  }
  function resync() { // full catch-up (after a disconnect, a server restart, or returning to a sleeping tab)
    if (outbox.length || sending || timer) { setTimeout(resync, 1500); return; }
    fetch("/api/snapshot").then(function (r) { return r.json(); }).then(function (s) {
      lastSeq = s._seq; evq = {};
      keys.forEach(function (k) {
        var ups = [], seen = {};
        (s[k] || []).forEach(function (o) { seen[o.id] = 1; if (LITE[k] ? !(o.id in bm[k]) : JSON.stringify(o) !== bj[k][o.id]) ups.push(o); });
        var dels = Object.keys(bm[k]).filter(function (id) { return !seen[id]; });
        if (ups.length || dels.length) applyRemote(k, ups, dels);
      });
    }).catch(function () {});
  }
  function connect() {
    if (!window.EventSource || fatal) return;
    var es = new EventSource("/api/events");
    es.onmessage = function (m) { var d; try { d = JSON.parse(m.data); } catch (e) { return; } if (d.hello) { if (d.seq !== lastSeq) resync(); return; } queueEvent(d); };
  }
  document.addEventListener("visibilitychange", function () {
    if (document.hidden || fatal) return;
    fetch("/api/seq").then(function (r) { return r.json(); }).then(function (j) { if (j.seq !== lastSeq) resync(); }).catch(function () {});
  });

  /* ---- the storage object the POS sees ---- */
  var shim = {
    getItem: function (k) { return KEYS[k] ? cache[k] : real.getItem(k); },
    setItem: function (k, v) { if (KEYS[k]) { if (!fatal) { cache[k] = String(v); if (!timer) timer = setTimeout(flush, 0); } } else real.setItem(k, v); },
    removeItem: function (k) { if (KEYS[k]) this.setItem(k, "[]"); else real.removeItem(k); },
    clear: function () { real.clear(); },
    key: function (i) { return real.key(i); }
  };
  Object.defineProperty(shim, "length", { get: function () { return real.length; } });
  try { Object.defineProperty(window, "localStorage", { configurable: true, get: function () { return shim; } }); } catch (e) {}
  if (window.localStorage !== shim && snap) showFatal("This browser is not supported");
  else connect();
})();