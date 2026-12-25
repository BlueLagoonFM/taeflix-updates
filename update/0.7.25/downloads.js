/* Downloads for the Mac and Windows apps: saved to ~/Movies/Sofa Club (Videos\Sofa Club on Windows), a couple at a time.
   A download can be paused, waits out a lost connection, and carries on where it was after the app has been closed.
   Loaded by player-server.js, not main.js, so that it reaches installed apps with an ordinary update. It takes the place of the
   simpler downloads those apps have in main.js by answering the same calls from the page. */
const { app, ipcMain, shell, dialog, BrowserWindow, powerSaveBlocker, net } = require("electron");
const fs = require("fs"), path = require("path"), { once } = require("events");
const WIN = process.platform === "win32";
const AT_ONCE = 2, STALL = +process.env.SOFACLUB_DL_STALL || 60000;
const VIDEO = /^\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|wmv|mpg|mpeg)$/i;
const isHttp = u => { try { return /^https?:$/.test(new URL(u).protocol); } catch (e) { return false; } };
// Windows also refuses names that end in a dot and a few reserved words (a film called "Con", say)
const safeName = s => (String(s || "video").replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 150).replace(/[. ]+$/, "") || "video").replace(/^(con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i, "$1 video");
const size = f => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
// Windows refuses while another app has the file open, so it's tried again for a while: the space should come back
const drop = (f, again = 60) => { try { if (f) fs.rmSync(f, { recursive: true, force: true }); } catch (e) { if (again) setTimeout(drop, 5000, f, again - 1).unref(); } };

function create(){
  const dir = path.join(app.getPath("videos"), "Sofa Club"), indexFile = path.join(app.getPath("userData"), "downloads.json"), extras = path.join(app.getPath("userData"), "download-extras");
  const inside = f => !!f && path.resolve(f).startsWith(dir + path.sep), partOf = d => d.file + ".part";
  let list = [], quitting = false, background = false, awake = null;            // background: the window was closed to finish downloading
  try { list = JSON.parse(fs.readFileSync(indexFile, "utf8")); } catch (e) {}
  if (!Array.isArray(list)) list = [];
  // Older versions couldn't carry on after a restart. What they left half-done has no .part file and starts again from nothing.
  for (const d of list) if (!d.v){ if (d.state !== "completed"){ d.state = "interrupted"; d.old = d.file; d.file = null; d.received = 0; } d.v = 2; }
  for (const d of list) if (d.state === "progressing") d.state = "queued";
  // written beside the real one first: a crash half-way through writing must not lose the list
  const saveNow = () => { try { fs.writeFileSync(indexFile + ".new", JSON.stringify(list, (k, v) => k === "speed" ? undefined : v)); fs.renameSync(indexFile + ".new", indexFile); } catch (e) {} };

  const active = new Map(), running = new Map();                                  // id -> AbortController, and the promise that it has let go of its file
  const find = id => list.find(d => d.id === id);
  const free = () => { try { fs.mkdirSync(dir, { recursive: true }); const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch (e) { return -1; } };
  const windows = () => BrowserWindow.getAllWindows().filter(w => !w.isDestroyed());
  // step: only the numbers moved. The page can take those from here in place of asking for the whole list every second.
  function tell(d, step){ for (const w of windows()) w.webContents.send("dl-update", d ? { id: d.id, state: d.state, ...(step ? { step, received: d.received, total: d.total, speed: d.speed, why: d.why } : {}) } : {}); }

  // while something downloads: keep the computer awake, show progress on the taskbar/Dock, and quit after a background finish
  function activity(){
    if (active.size && awake === null) awake = powerSaveBlocker.start("prevent-app-suspension");
    if (!active.size && awake !== null) { powerSaveBlocker.stop(awake); awake = null; }
    let got = 0, all = 0; for (const id of active.keys()) { const d = find(id); if (d){ got += d.received; all += d.total; } }
    for (const w of windows()) w.setProgressBar(active.size ? (all ? got / all : 2) : -1);
    if (background && !quitting && !list.some(d => d.state === "progressing" || d.state === "queued")) app.quit();
  }
  function changed(d){ saveNow(); activity(); tell(d); }

  function next(){
    if (quitting) return;
    // oldest first, so that a season arrives in order
    for (const d of [...list].reverse()) if (d.state === "queued" && active.size < AT_ONCE && !active.has(d.id)) {
      const ctl = new AbortController(), before = running.get(d.id); active.set(d.id, ctl);
      const p = Promise.resolve(before).then(() => run(d, ctl)).finally(() => { if (running.get(d.id) === p) running.delete(d.id); }); running.set(d.id, p);
    }
  }
  const wait = (ms, signal) => new Promise(r => { if (signal.aborted) return r(); const t = setTimeout(done, ms); function done(){ clearTimeout(t); signal.removeEventListener("abort", done); r(); } signal.addEventListener("abort", done); });
  class Stop extends Error { constructor(why){ super(why); this.why = why; } }      // no use trying again by itself

  async function run(d, ctl){
    if (ctl.signal.aborted) return;                                               // paused or deleted again already
    d.state = "progressing"; d.why = ""; changed(d);
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (d.old){ if (inside(d.old)) drop(d.old); delete d.old; }
      fetchExtras(d);
      for (let tries = 0, refused = 0;;) {
        const before = d.received;
        try { await pull(d, ctl.signal); break; }
        catch (e) {
          if (ctl.signal.aborted) return;
          if (e instanceof Stop) throw e;
          if (e.code === "ENOSPC") throw new Stop("space");
          if (["EACCES", "EPERM", "EROFS", "ENOTDIR"].includes(e.code)) throw new Stop("folder");
          if (d.received > before) tries = refused = 0;
          if (e.refused && ++refused >= e.refused || !e.refused && tries > 20 && net.isOnline()) throw new Stop("link");
          // Wi-Fi dropped or the computer slept: carry on from the same place, however long it takes
          d.speed = 0; d.why = e.refused ? "" : "network"; tell(d);
          await wait(Math.min(30000, 1500 * ++tries), ctl.signal);
          if (ctl.signal.aborted) return;
          if (background && tries > 40) return app.quit();   // nobody is looking and there's no internet: next time
        }
      }
      let file = d.file, n = 2; const ext = path.extname(file), stem = file.slice(0, -ext.length || undefined);
      while (fs.existsSync(file)) file = `${stem} (${n++})${ext}`;
      fs.renameSync(partOf(d), file);
      Object.assign(d, { file, state: "completed", why: "", received: size(file), total: size(file), doneAt: Date.now() });
    } catch (e) {
      if (ctl.signal.aborted) return;
      d.state = "interrupted"; d.why = e.why || "folder";
    } finally {
      delete d.speed;
      if (active.get(d.id) === ctl) active.delete(d.id);
      if (!quitting) { next(); changed(d); }
    }
  }

  function nameFile(d, res){
    const cd = res.headers.get("content-disposition") || "", named = (/filename\*=[^']*''([^;]+)/i.exec(cd) || /filename="?([^";]+)/i.exec(cd) || [])[1];
    const from = [named, new URL(res.url || d.url).pathname, new URL(d.url).pathname].map(x => { try { return path.extname(decodeURIComponent(x || "")); } catch (e) { return ""; } }).find(x => VIDEO.test(x));
    const ext = (from || (/mp4/.test(res.headers.get("content-type") || "") ? ".mp4" : ".mkv")).toLowerCase(), taken = f => fs.existsSync(f) || fs.existsSync(f + ".part") || list.some(x => x !== d && x.file === f);
    let file = path.join(dir, d.name + ext), n = 2;
    while (taken(file)) file = path.join(dir, `${d.name} (${n++})${ext}`);
    d.file = file;
  }

  // One connection. Comes back when the file is whole, throws when it isn't.
  async function pull(d, signal){
    let at = d.file ? size(partOf(d)) : 0; d.received = at;
    const own = new AbortController(), give = () => own.abort(); signal.addEventListener("abort", give);
    let alarm = null, out = null; const alive = () => { clearTimeout(alarm); alarm = setTimeout(give, STALL); };     // connected but silent counts as lost
    try {
      alive();
      const res = await fetch(d.url, { redirect: "follow", signal: own.signal, headers: { "user-agent": "SofaClub/1.0", "accept-encoding": "identity", range: `bytes=${at}-` } });
      const span = /bytes (\d+)-\d+\/(\d+)/.exec(res.headers.get("content-range") || "");
      if (res.status === 416 && at && at === d.total) return;                          // it was whole already
      if (!res.ok || /text\/html|application\/json/.test(res.headers.get("content-type") || "")) {
        const e = new Error("HTTP " + res.status); e.refused = res.status === 416 ? 0 : res.status === 429 || res.status >= 500 ? 8 : 3; if (res.status === 416) drop(d.file && partOf(d)); throw e; }
      const total = span ? +span[2] : +res.headers.get("content-length") || 0;
      // TorBox answers with a short "still preparing" clip when a stream isn't ready
      if (total && total < 6e7 && d.expect > total * 5) throw new Stop("notready");
      if (at && (!span || +span[1] !== at || d.total && total !== d.total)) {           // can't carry on in this one, or it's another file now: from the start
        drop(partOf(d)); d.received = d.total = 0; if (span) { d.why = ""; return await pull(d, signal); } at = 0;
      }
      if (!d.file) nameFile(d, res);
      d.total = total; const room = free();
      if (room >= 0 && total && total - at > room - 2e8) throw new Stop("space");
      d.why = ""; saveNow();
      out = fs.createWriteStream(partOf(d), { flags: at ? "a" : "w" }); let bad = null; out.on("error", e => { bad = e; give(); });
      let shown = 0, markAt = Date.now(), markGot = at;
      for await (const chunk of res.body) {
        alive(); if (bad) throw bad;
        if (!out.write(chunk)) await new Promise(r => { const on = () => { out.off("drain", on); out.off("close", on); r(); }; out.on("drain", on); out.on("close", on); });
        d.received += chunk.length;
        const now = Date.now();
        if (now - markAt > 3000) { const s = (d.received - markGot) / (now - markAt) * 1000; d.speed = d.speed ? d.speed * .6 + s * .4 : s; markAt = now; markGot = d.received; }
        if (now - shown > 1000) { shown = now; activity(); tell(d, true); }
      }
      await new Promise((r, no) => { out.once("error", no); out.end(r); }); if (bad) throw bad;
      d.received = size(partOf(d));
      if (d.total && d.received !== d.total) throw new Error("cut off");
    } catch (e) { throw out && out.errored || e; }
    finally {
      clearTimeout(alarm); signal.removeEventListener("abort", give); own.abort();
      if (out && !out.closed) { out.destroy(); await once(out, "close").catch(() => {}); }                         // Windows can't delete or rename a file that's still open
    }
  }

  // The pictures and subtitles, so that they're there without internet too
  const extra = (id, k) => path.join(extras, id, k);
  const getting = new Set();
  async function fetchExtras(d){
    if (getting.has(d.id)) return; getting.add(d.id);
    const want = [["poster", d.art && d.art.poster], ["thumb", d.art && d.art.thumb], ...(d.subs || []).map((s, i) => ["sub" + i, s.url])].filter(([k, u]) => isHttp(u) && !fs.existsSync(extra(d.id, k)));
    await Promise.all(want.map(async ([k, u]) => {
      try {
        const r = await fetch(u, { headers: { "user-agent": "SofaClub/1.0" }, signal: AbortSignal.timeout(30000) }); if (!r.ok) return;
        const b = Buffer.from(await r.arrayBuffer()); if (!b.length || b.length > 2e7 || !find(d.id)) return;
        fs.mkdirSync(path.join(extras, d.id), { recursive: true }); fs.writeFileSync(extra(d.id, k), b);
      } catch (e) {}
    }));
    getting.delete(d.id); if (want.length) tell(d);
  }

  const stop = d => { const c = active.get(d.id); active.delete(d.id); if (c) c.abort(); };
  const does = {
    pause(d){ if (d.state !== "progressing" && d.state !== "queued") return; stop(d); d.state = "paused"; d.why = ""; },
    resume(d){
      if (d.state === "completed" ? fs.existsSync(d.file) : active.has(d.id)) return;
      if (d.state === "completed") { d.file = null; d.received = d.total = 0; }         // the file was moved or deleted: get it again
      d.state = "queued"; d.why = "";
    },
    remove(d){
      stop(d); list = list.filter(x => x !== d);
      const files = [d.old, d.file, d.file && partOf(d)].filter(inside);
      if (running.has(d.id)) running.get(d.id).then(() => files.forEach(f => drop(f))); else files.forEach(f => drop(f));      // Windows won't delete a file that's still being written
      drop(path.join(extras, d.id));
    },
    reveal(d){ if (d.file && fs.existsSync(d.file)) shell.showItemInFolder(d.file); }
  };
  const act = (what, ids) => { const l = [].concat(ids).map(find).filter(Boolean); l.forEach(does[what]); if (what !== "reveal") { next(); changed(); } return true; };

  let made = 0;
  function start(url, info){
    info = info || {};
    if (info.do === "info") return { ok: true, free: free(), dir };                     // calls the page can make that older apps have no channel for
    if (info.do) return { ok: Object.hasOwn(does, info.do) && act(info.do, info.ids) };
    if (!isHttp(url)) return { ok: false };
    const text = (v, n) => String(v || "").slice(0, n);
    const d = { v: 2, id: "d" + Date.now().toString(36) + (made++).toString(36), url, name: safeName(info.name), meta: info.meta, state: "queued", why: "", received: 0, total: 0, at: Date.now(), file: null,
      quality: text(info.quality, 12), expect: +info.expect || 0, profile: text(info.profile, 60), art: info.art || {}, subs: (info.subs || []).slice(0, 4).map(s => ({ url: s.url, lang: text(s.lang, 12) })) };
    list.unshift(d); fetchExtras(d); next(); changed(d);
    return { ok: true, id: d.id };
  }
  const view = () => list.map(({ url, old, subs, art, v, ...d }) => ({ ...d, exists: !!d.file && fs.existsSync(d.file),
    poster: fs.existsSync(extra(d.id, "poster")), thumb: fs.existsSync(extra(d.id, "thumb")), subs: (subs || []).map((s, i) => ({ lang: s.lang, k: "sub" + i })).filter(s => fs.existsSync(extra(d.id, s.k))) }));

  for (const [name, fn] of Object.entries({ "dl-list": view, "dl-start": (e, url, info) => start(url, info), "dl-cancel": (e, id) => act("remove", id), "dl-remove": (e, id) => act("remove", id), "dl-reveal": (e, id) => act("reveal", id) })) {
    ipcMain.removeHandler(name); ipcMain.handle(name, fn);
  }

  // Closing the window quits the app on Windows. Downloads would carry on next time, but someone waiting for one may want it to finish now.
  const watch = win => {
    win.on("show", () => { background = false; });
    if (WIN) win.on("close", e => {
      const n = active.size; if (quitting || !n) return;
      e.preventDefault();
      const pick = dialog.showMessageBoxSync(win, { type: "question", title: "Sofa Club", noLink: true, defaultId: 0, cancelId: 2,
        message: n === 1 ? "A download is still running" : `${n} downloads are still running`,
        detail: "Sofa Club can close its window, finish downloading in the background and then quit. If you quit now, they carry on next time you open it.",
        buttons: ["Finish in the background", "Quit", "Cancel"] });
      if (pick === 0) { background = true; win.hide(); } else if (pick === 1) app.quit();
    });
  };
  windows().forEach(watch); app.on("browser-window-created", (e, w) => watch(w));
  // Restarting for an update leaves without "before-quit"; the .part files on disk say how far each one got, so nothing is lost then either.
  app.on("before-quit", () => { quitting = true; for (const c of active.values()) c.abort(); for (const d of list) if (d.state === "progressing") d.state = "queued"; saveNow(); });
  setTimeout(() => { next(); activity(); }, 1500);

  return {
    /** A saved picture or subtitle, for the page and the player. */
    serve(res, id, k){
      const f = find(id) && /^(poster|thumb|sub\d)$/.test(k || "") ? extra(id, k) : null;
      fs.readFile(f || "", (e, b) => {
        const type = e || k.startsWith("sub") ? "text/plain" : b[0] === 0x89 ? "image/png" : b.subarray(8, 12).toString() === "WEBP" ? "image/webp" : /^\s*<(svg|\?xml)/.test(b.subarray(0, 60).toString()) ? "image/svg+xml" : "image/jpeg";
        res.writeHead(e ? 404 : 200, { "content-type": type, "cache-control": "max-age=3600", "access-control-allow-origin": "*" }); res.end(e ? "" : b);
      });
    }
  };
}

let one = null;
module.exports = { create: () => one = one || create() };
