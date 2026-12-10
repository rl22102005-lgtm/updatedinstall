"use strict";
/* StockDesk POS server: Express + JSON files. One copy of the data, shared by every device on the LAN. */
const express = require("express"), fs = require("fs"), path = require("path"), os = require("os");
const PORT = +process.env.PORT || 5000, ROOT = __dirname, PUB = path.join(ROOT, "public");
const DATA = process.env.SD_DATA || path.join(ROOT, "data"), BK = process.env.SD_BACKUPS || path.join(ROOT, "backups");
for (const d of [DATA, BK]) fs.mkdirSync(d, { recursive: true });

/* ---------- storage ---------- */
const NAMES = ["items", "bills", "customers", "purchases", "stock_movements", "settings"];
const DEF = () => ({ items: [], bills: [], customers: [], purchases: [], stock_movements: [], settings: { suppliers: [], coupons: [] } });
// browser storage key -> [file, field]
const MAP = { inventory_products: ["items"], sales_bills: ["bills"], gst_purchase_bills: ["purchases"], suppliers: ["settings", "suppliers"], coupons: ["settings", "coupons"] };
const fileOf = n => path.join(DATA, n + ".json");
const okShape = (n, v) => n === "settings" ? !!v && typeof v === "object" && !Array.isArray(v) : Array.isArray(v);
const fix = (n, v) => { if (n === "settings") { v.suppliers = Array.isArray(v.suppliers) ? v.suppliers : []; v.coupons = Array.isArray(v.coupons) ? v.coupons : []; } return v; };
// write to a temp file, then rename: a crash or power cut can never leave a half-written database
function atomicWrite(f, text) {
  const t = f + ".tmp"; fs.writeFileSync(t, text);
  try { fs.renameSync(t, f); } catch (e) { fs.copyFileSync(t, f); fs.unlinkSync(t); }
}
const snaps = () => fs.readdirSync(BK, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
function fromBackup(n) {
  for (const s of snaps().reverse()) { try { const v = JSON.parse(fs.readFileSync(path.join(BK, s, n + ".json"), "utf8")); if (okShape(n, v)) return v; } catch (e) {} }
  return null;
}
function load(n) {
  const f = fileOf(n);
  if (!fs.existsSync(f)) { const v = DEF()[n]; atomicWrite(f, JSON.stringify(v)); return v; }
  try { const v = JSON.parse(fs.readFileSync(f, "utf8")); if (!okShape(n, v)) throw new Error("wrong format"); return fix(n, v); }
  catch (e) {
    const bad = f + ".corrupt-" + Date.now(); fs.renameSync(f, bad); // never overwrite: keep the damaged file
    console.error(`[data] ${n}.json is damaged (${e.message}); kept as ${bad}`);
    const v = fromBackup(n);
    if (v) { console.error(`[data] restored ${n}.json from the latest backup`); atomicWrite(f, JSON.stringify(v)); return fix(n, v); }
    console.error("[data] no usable backup found. Repair or restore the file by hand, then start again."); process.exit(2);
  }
}
let S = {}; NAMES.forEach(n => S[n] = load(n));
let dirty = false, seq = Date.now() * 1000; // seq is monotonic across restarts
const persist = names => { for (const n of names) atomicWrite(fileOf(n), JSON.stringify(S[n])); dirty = true; };
const reloadAll = () => NAMES.forEach(n => S[n] = load(n));

/* ---------- backups ---------- */
const stamp = () => new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
function snapshot(label) {
  const name = stamp() + (label ? "-" + label : ""), d = path.join(BK, name);
  fs.mkdirSync(d, { recursive: true });
  for (const n of NAMES) fs.copyFileSync(fileOf(n), path.join(d, n + ".json"));
  snaps().slice(0, -60).forEach(s => fs.rmSync(path.join(BK, s), { recursive: true, force: true })); // keep newest 60
  dirty = false; return name;
}

/* ---------- validation ---------- */
const bad = m => { const e = new Error(m); e.status = 400; throw e; };
const isId = v => typeof v === "string" && v.length > 0 && v.length < 100;
const num = v => typeof v === "number" && isFinite(v);
function checkObj(k, o) {
  if (!o || typeof o !== "object" || !isId(o.id)) bad(k + ": every record needs an id");
  if (k === "inventory_products") { if (typeof o.name !== "string" || !o.name.trim()) bad("item needs a name"); if (!num(o.price) || o.price < 0) bad("item price is invalid"); if (!num(o.qty) || o.qty < 0) bad("item quantity is invalid"); }
  else if (k === "sales_bills") { if (typeof o.invoice !== "string" || !Array.isArray(o.items) || !o.items.length || !num(o.total) || o.total < 0) bad("bill is invalid"); }
  else if (k === "gst_purchase_bills") { if (typeof o.pid !== "string" || typeof o.supplierBillNumber !== "string" || !Array.isArray(o.items) || !num(o.total)) bad("purchase is invalid"); }
  else if (k === "suppliers") { if (typeof o.name !== "string" || !o.name.trim()) bad("supplier needs a name"); }
  else if (k === "coupons") { if (typeof o.code !== "string" || !num(o.pct)) bad("redeem code is invalid"); }
}
const mkid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ---------- customers (built from bills that carry a phone number) ---------- */
function addCustomer(b) {
  const phone = String(b.customerPhone || "").replace(/\D/g, ""); if (phone.length < 6) return false;
  let c = S.customers.find(x => x.phone === phone);
  if (!c) { c = { id: phone, phone, name: "", visits: 0, totalSpent: 0, firstSeen: b.date || new Date().toISOString() }; S.customers.push(c); }
  if (b.customerName) c.name = b.customerName;
  c.visits++; c.totalSpent = Math.round((c.totalSpent + (b.total || 0)) * 100) / 100; c.lastBillAt = b.date; c.lastInvoice = b.invoice;
  return true;
}
const rebuildCustomers = bills => { S.customers = []; bills.slice().reverse().forEach(addCustomer); };

/* ---------- the one write path: apply a batch of changes atomically ---------- */
const recent = new Map(); // tx -> result, so a retried request can never be applied twice
function applySync(b) {
  if (!b || typeof b !== "object" || !b.changes || typeof b.changes !== "object") bad("Invalid request");
  if (typeof b.tx === "string" && recent.has(b.tx)) return recent.get(b.tx);
  const ch = b.changes;
  for (const k of Object.keys(ch)) { // validate everything first so a bad batch changes nothing
    if (!MAP[k]) bad("Unknown collection: " + k);
    const c = ch[k]; if (!c || !Array.isArray(c.upsert || []) || !Array.isArray(c.del || [])) bad("Invalid changes for " + k);
    for (const op of c.upsert || []) {
      if (!op || typeof op !== "object") bad("Invalid operation");
      if (op.op === "add") checkObj(k, op.obj);
      else if (op.op === "edit") {
        if (k === "inventory_products") {
          if (!isId(op.id) || !op.patch || typeof op.patch !== "object" || (op.dq !== undefined && !num(op.dq))) bad("Invalid item edit");
          if (op.patch.price !== undefined && (!num(op.patch.price) || op.patch.price < 0)) bad("item price is invalid");
          if (op.patch.name !== undefined && (typeof op.patch.name !== "string" || !op.patch.name.trim())) bad("item needs a name");
        } else checkObj(k, op.obj);
      } else bad("Invalid operation");
    }
    for (const id of c.del || []) if (!isId(id)) bad("Invalid id");
  }
  const now = new Date().toISOString(), arrOf = k => { const [m, f] = MAP[k]; return f ? S[m][f] : S[m]; };
  const sb = ch.sales_bills, pb = ch.gst_purchase_bills; let reason = "adjustment", ref = "";
  if (sb && (sb.upsert || []).some(o => o.op === "add")) { reason = "sale"; ref = sb.upsert.filter(o => o.op === "add").map(o => o.obj.invoice).join(", "); }
  else if (pb && ((pb.upsert || []).length || (pb.del || []).length)) { reason = (pb.upsert || []).length ? "purchase" : "purchase-reversal"; ref = (pb.upsert || []).map(o => o.obj && o.obj.pid).filter(Boolean).join(", "); }
  const moves = [], touched = new Set(), ev = { seq: 0, origin: b.cid || "", changes: {} };
  const mv = (it, change) => moves.push({ id: mkid(), at: now, productId: it.id, name: it.name, change, qtyAfter: it.qty, reason, ref });
  try {
    for (const k of Object.keys(ch)) {
      const c = ch[k], arr = arrOf(k), idx = new Map(arr.map(x => [x.id, x])), out = { upsert: [], del: [] }, adds = [], dels = new Set();
      const nf = k === "sales_bills" ? "invoice" : k === "gst_purchase_bills" ? "pid" : null, nums = nf ? new Set(arr.map(x => x[nf])) : null;
      for (const op of c.upsert || []) {
        if (k === "inventory_products" && op.op === "edit") {
          const it = idx.get(op.id); if (!it) continue; // deleted meanwhile
          const p = Object.assign({}, op.patch); delete p.id; delete p.qty; Object.assign(it, p);
          if (op.dq) { const before = it.qty, after = Math.max(0, Math.round((it.qty + op.dq) * 1000) / 1000); it.qty = after; if (after !== before) mv(it, Math.round((after - before) * 1000) / 1000); }
          out.upsert.push(it); continue;
        }
        const o = op.obj, cur = idx.get(o.id);
        if (nf && !cur && nums.has(o[nf])) { // two counters issued the same number at the same moment
          const m = o[nf].match(/^(.*-\d{8}-)\d+$/), pre = m ? m[1] : o[nf] + "-"; let n = [...nums].filter(s => s.startsWith(pre)).length + 1, v;
          do { v = pre + String(n++).padStart(4, "0"); } while (nums.has(v)); o[nf] = v;
        }
        if (nf) nums.add(o[nf]);
        if (cur) arr[arr.indexOf(cur)] = o; else adds.push(o);
        idx.set(o.id, o); out.upsert.push(o);
        if (k === "inventory_products" && !cur && o.qty > 0) mv(o, o.qty);
        if (k === "sales_bills" && !cur && addCustomer(o)) touched.add("customers");
      }
      for (const id of c.del || []) if (idx.has(id)) { dels.add(id); out.del.push(id); }
      let next = arr; if (dels.size) next = next.filter(x => !dels.has(x.id));
      if (adds.length) next = k === "sales_bills" ? adds.concat(next) : next.concat(adds);
      const [m, f] = MAP[k]; if (f) S[m][f] = next; else S[m] = next;
      if (out.upsert.length || out.del.length) { ev.changes[k] = out; touched.add(m); }
    }
    if (moves.length) { S.stock_movements.push(...moves); touched.add("stock_movements"); if (S.stock_movements.length > 20000) { // archive the oldest half
      const old = S.stock_movements.splice(0, 10000); fs.mkdirSync(path.join(DATA, "archive"), { recursive: true });
      atomicWrite(path.join(DATA, "archive", "stock_movements_" + stamp() + ".json"), JSON.stringify(old)); } }
    if (!Object.keys(ev.changes).length) return { ok: true, seq, changes: {} };
    ev.seq = ++seq; persist(touched);
  } catch (e) { reloadAll(); if (!e.status) { console.error("[sync] could not save:", e.message); e.status = 500; e.message = "Could not save to disk"; } throw e; }
  const res = { ok: true, ...ev }; if (b.tx) { recent.set(b.tx, JSON.parse(JSON.stringify(res))); if (recent.size > 500) recent.delete(recent.keys().next().value); }
  broadcast(ev); return res;
}

/* ---------- live updates (Server-Sent Events) ---------- */
const clients = new Set();
const broadcast = o => { const m = "data: " + JSON.stringify(o) + "\n\n"; for (const c of clients) c.write(m); };
setInterval(() => { for (const c of clients) c.write(":\n\n"); }, 25000).unref();

/* ---------- app ---------- */
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "60mb" }));
const isLocal = req => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
const localOnly = (req, res, next) => isLocal(req) ? next() : res.status(403).json({ error: "This action is only allowed on the host computer" });

// serve the POS: inject the sync script and use local copies of the two CDN libraries (no internet needed)
const VENDOR = { "/vendor/html5-qrcode.min.js": ["html5-qrcode", "html5-qrcode.min.js"], "/vendor/qrcode.js": ["qrcode-generator", "qrcode.js"] };
const vfile = u => path.join(ROOT, "node_modules", VENDOR[u][0], VENDOR[u][1]);
app.get(Object.keys(VENDOR), (req, res) => fs.existsSync(vfile(req.path)) ? res.sendFile(vfile(req.path)) : res.status(404).end());
let ic = { m: 0, html: "" };
function indexHtml() {
  const f = [path.join(PUB, "index.html"), path.join(ROOT, "index.html")].find(x => fs.existsSync(x)); if (!f) return null;
  const m = fs.statSync(f).mtimeMs;
  if (m !== ic.m) {
    let h = fs.readFileSync(f, "utf8");
    if (!h.includes("/shim.js")) h = h.replace(/<head[^>]*>/i, x => x + '\n<script src="/shim.js"></script>');
    if (fs.existsSync(vfile("/vendor/html5-qrcode.min.js"))) h = h.replace(/https:\/\/unpkg\.com\/html5-qrcode@[\d.]+/, "/vendor/html5-qrcode.min.js");
    if (fs.existsSync(vfile("/vendor/qrcode.js"))) h = h.replace(/https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/qrcode-generator\/[\d.]+\/qrcode\.min\.js/, "/vendor/qrcode.js");
    ic = { m, html: h };
  }
  return ic.html;
}
app.get(["/", "/index.html"], (req, res) => {
  console.log("[page] " + req.socket.remoteAddress + " opened the POS"); const h = indexHtml(); if (!h) return res.status(404).type("text").send("Copy your POS index.html into the 'public' folder, then reload.");
  res.set("Cache-Control", "no-cache").type("html").send(h);
});
for (const f of ["shim.js", "sw.js"]) app.get("/" + f, (req, res, next) => { const a = path.join(PUB, f), b = path.join(ROOT, f); const p = fs.existsSync(a) ? a : fs.existsSync(b) ? b : null; p ? res.set("Cache-Control", "no-cache").sendFile(p) : next(); });
app.use(express.static(PUB, { index: false, setHeaders: (res, p) => { if (/(sw\.js|shim\.js|manifest\.json)$/.test(p)) res.set("Cache-Control", "no-cache"); } }));

/* data API */
const snapshotObj = () => ({ _seq: seq, inventory_products: S.items, sales_bills: S.bills, gst_purchase_bills: S.purchases, suppliers: S.settings.suppliers, coupons: S.settings.coupons });
app.get("/api/snapshot", (req, res) => { console.log("[sync] snapshot sent to " + req.socket.remoteAddress); res.json(snapshotObj()); });
app.get("/api/seq", (req, res) => res.json({ seq }));
app.post("/api/sync", (req, res) => {
  try { const r = applySync(req.body); console.log("[sync] saved: " + Object.keys(r.changes || {}).join(", ")); res.json(r); }
  catch (e) { if (!e.status) { console.error(e); e.status = 500; e.message = "Internal error"; } res.status(e.status).json({ error: e.message }); }
});
app.get("/api/events", (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.flushHeaders(); res.write("data: " + JSON.stringify({ hello: true, seq }) + "\n\n");
  clients.add(res); req.on("close", () => clients.delete(res));
});
// read-only views of each file
app.get("/api/items", (req, res) => res.json(S.items));
app.get("/api/bills", (req, res) => {
  const lim = Math.min(+req.query.limit || 200, 5000), ph = String(req.query.phone || "").replace(/\D/g, "");
  res.json(S.bills.filter(b => !ph || String(b.customerPhone || "").replace(/\D/g, "") === ph).slice(0, lim));
});
app.get("/api/customers", (req, res) => res.json(S.customers));
app.get("/api/purchases", (req, res) => res.json(S.purchases));
app.get("/api/stock-movements", (req, res) => {
  const lim = Math.min(+req.query.limit || 200, 5000), pid = req.query.productId;
  res.json(S.stock_movements.filter(m => !pid || m.productId === pid).slice(-lim).reverse());
});
app.get("/api/settings", (req, res) => res.json(S.settings));
app.get("/api/health", (req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()), items: S.items.length, bills: S.bills.length, purchases: S.purchases.length, customers: S.customers.length, clients: clients.size }));
app.get("/api/info", (req, res) => res.json({ port: PORT, ips: lanIps(), data: DATA, backups: BK }));

/* backup / restore (host computer only) */
app.post("/api/backup/create", localOnly, (req, res) => res.json({ ok: true, name: snapshot("manual") }));
app.get("/api/backups", localOnly, (req, res) => res.json(snaps().reverse()));
app.get("/api/backup/download", localOnly, (req, res) => {
  res.attachment("stockdesk-backup-" + stamp() + ".json").type("json").send(JSON.stringify({ app: "StockDesk", format: "server", version: 1, exportedAt: new Date().toISOString(), data: S }));
});
function toStores(d) {
  if (d && d.data && typeof d.data === "object") d = d.data;
  if (!d || typeof d !== "object") bad("Not a StockDesk backup file");
  let n = DEF();
  if (Array.isArray(d.items) || Array.isArray(d.bills)) { for (const k of NAMES) if (d[k] !== undefined) { if (!okShape(k, d[k])) bad(k + " has the wrong format"); n[k] = fix(k, d[k]); } }
  else if (Array.isArray(d.products)) { // backup exported by the POS screen's own Export button
    n.items = d.products; n.bills = Array.isArray(d.sales) ? d.sales : []; n.purchases = Array.isArray(d.gstPurchaseBills) ? d.gstPurchaseBills : [];
    n.settings = { suppliers: Array.isArray(d.suppliers) ? d.suppliers : [], coupons: Array.isArray(d.coupons) ? d.coupons : [] };
  } else bad("Not a StockDesk backup file");
  n.items.forEach(o => checkObj("inventory_products", o)); n.bills.forEach(o => checkObj("sales_bills", o)); n.purchases.forEach(o => checkObj("gst_purchase_bills", o));
  n.settings.suppliers.forEach(o => checkObj("suppliers", o)); n.settings.coupons.forEach(o => checkObj("coupons", o));
  return n;
}
app.post("/api/restore", localOnly, (req, res) => {
  try {
    let n; const b = req.body || {};
    if (b.snapshot) {
      if (!/^[\w.-]+$/.test(b.snapshot) || !snaps().includes(b.snapshot)) bad("Backup not found");
      const raw = {}; for (const k of NAMES) raw[k] = JSON.parse(fs.readFileSync(path.join(BK, b.snapshot, k + ".json"), "utf8")); n = toStores(raw);
    } else n = toStores(b);
    const before = snapshot("pre-restore"); // always keep what we are about to replace
    const old = S; S = n; if (!Array.isArray(b.customers) && !(b.data && b.data.customers) && !b.snapshot) rebuildCustomers(S.bills);
    try { persist(NAMES); } catch (e) { S = old; reloadAll(); bad("Could not write the restored data"); }
    seq++; broadcast({ reload: true, seq }); res.json({ ok: true, previousDataSavedAs: before });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post("/api/shutdown", localOnly, (req, res) => { res.json({ ok: true }); setTimeout(() => stop(0), 100); });
app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.use((err, req, res, next) => res.status(err.status || 400).json({ error: err.type === "entity.parse.failed" ? "Invalid JSON" : err.message }));

/* ---------- start / stop ---------- */
function lanIps() { const o = []; for (const l of Object.values(os.networkInterfaces())) for (const a of l || []) if (a.family === "IPv4" && !a.internal) o.push(a.address); return o; }
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`StockDesk POS running on port ${PORT}`);
  console.log(`  This computer : http://localhost:${PORT}`);
  lanIps().forEach(ip => console.log(`  Other devices : http://${ip}:${PORT}`));
  console.log(`  Data folder   : ${DATA}`);
  try { snapshot("start"); } catch (e) { console.error("[backup]", e.message); }
});
server.on("error", e => { console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is already in use - StockDesk is probably already running.` : e.message); process.exit(e.code === "EADDRINUSE" ? 98 : 1); });
const optHttps = path.join(ROOT, "cert"); // optional HTTPS: put key.pem + cert.pem in ./cert (see README)
if (fs.existsSync(path.join(optHttps, "key.pem")) && fs.existsSync(path.join(optHttps, "cert.pem")))
  require("https").createServer({ key: fs.readFileSync(path.join(optHttps, "key.pem")), cert: fs.readFileSync(path.join(optHttps, "cert.pem")) }, app).listen(5443, "0.0.0.0", () => console.log("  HTTPS (optional): https://<this-ip>:5443"));
setInterval(() => { if (dirty) try { snapshot("auto"); } catch (e) { console.error("[backup]", e.message); } }, 10 * 60 * 1000).unref();
function stop(code) { try { if (dirty) snapshot("shutdown"); } catch (e) {} server.close(); process.exit(code); }
["SIGINT", "SIGTERM", "SIGBREAK"].forEach(s => process.on(s, () => stop(0)));
process.on("uncaughtException", e => { console.error("[fatal]", e); process.exit(1); }); // start.bat restarts us
