// Local playback engine: lets the built-in player handle any file (MKV, Dolby/DTS audio, HEVC)
// by remuxing on the fly with ffmpeg. Video is copied untouched (hardware decoded by the computer);
// only audio that Chromium can't decode is converted to AAC. Everything stays on this computer.
"use strict";
const http = require("http");
const cp = require("child_process");
const spawn = (cmd, args, o) => cp.spawn(cmd, args, { windowsHide: true, ...o });   // no console windows flashing up on Windows
const { Readable, pipeline } = require("stream");

const DIRECT_AUDIO = new Set(["aac", "mp3"]);                       // fine to play as-is in MP4
const COPY_AUDIO = new Set(["aac", "mp3", "opus", "flac"]);          // can be copied into fMP4
const TEXT_SUBS = /^(subrip|srt|ass|ssa|mov_text|webvtt|text)$/;     // subtitle tracks ffmpeg can turn into WebVTT
const STYLED_SUBS = /^(ass|ssa)$/;                                   // text subtitles with their own look, also handed over as they are
const PICTURE_SUBS = /^(hdmv_pgs_subtitle|pgssub)$/;                  // Blu-ray subtitles are pictures: the page draws them itself
const COPY_VIDEO = new Set(["h264", "hevc", "av1", "vp9"]);          // Chromium decodes these (HEVC only with a capable graphics chip: see canCopy)

function isHttp(u){ try{ const p = new URL(u).protocol; return p === "https:" || p === "http:"; }catch(e){ return false; } }

function parseProbe(stderr){
  const out = { duration: 0, container: "", video: null, audio: [], subs: [], chapters: [], fonts: [] };
  const d = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (d) out.duration = (+d[1]) * 3600 + (+d[2]) * 60 + parseFloat(d[3]);
  const c = stderr.match(/Input #0,\s*([^,]+)/); if (c) out.container = c[1].trim();
  let ai = 0, si = 0, cur = null;
  const re = /^\s*Stream #0:(\d+)(?:\[[^\]]*\])?(?:\(([a-z]{2,3})\))?:\s*(Video|Audio|Subtitle|Data|Attachment):\s*([a-z0-9_]+)(.*)/i;
  for (const line of stderr.split(/\r?\n/)){
    const m = re.exec(line), c = !m && /^\s*Chapter #\d+[:.]\d+: start ([\d.]+), end ([\d.]+)/.exec(line);
    if (c){ out.chapters.push(cur = { start: +c[1], end: +c[2] }); continue; }
    if (!m){   // the lines under a stream describe it: "title : Signs & Songs"
      const t = cur && !cur.title && /^\s+title\s*: (.*)/.exec(line);
      if (t) cur.title = t[1].trim().slice(0, 80);
      if (/^\S/.test(line)) cur = null;
      continue;
    }
    const [, idx, lang, kind, codec, rest] = m;
    cur = null;
    if (kind === "Video" && !out.video && !/attached pic/.test(rest)) out.video = { index: +idx, codec, desc: rest.trim().slice(0, 80), bits10: /p010|10le|10be/.test(rest), hdr: /smpte2084|arib-std-b67/.test(rest) };
    else if (kind === "Audio"){
      const ch = (rest.match(/Hz,\s*([^,]+)/) || [])[1] || "";
      out.audio.push(cur = { n: ai++, index: +idx, lang: lang || "", codec, channels: ch.replace(/\s*\(.*$/, ""), default: /\(default\)/.test(rest) });
    }
    else if (kind === "Subtitle") out.subs.push(cur = { n: si++, index: +idx, lang: lang || "", codec, forced: /\(forced\)/.test(rest) });
    else if (kind === "Attachment" && /^(ttf|otf)$/i.test(codec)) out.fonts.push(+idx);
  }
  return out;
}

// ---- the buffer: what's around the moment being watched stays in memory ----
// Every skip starts a new ffmpeg, which reads the start of the file, its index and then the new spot. Without this, each of
// those was a fresh trip over the internet (link lookup included). Now a skip nearby comes from memory, the link is looked
// up once, and loading runs ahead of the picture so a slow patch in the connection doesn't stop the film.
const BLOCK = 512 * 1024;
const HEAD = 8, TAIL = 16;                                             // blocks at each end that are never dropped: headers and the skip index
const sleep = ms => new Promise(r => setTimeout(r, ms));

function createSource(link, capBytes, log){
  const cap = Math.max(64, Math.floor(capBytes / BLOCK)), ahead = Math.floor((cap - HEAD - TAIL) * 0.6);
  const blocks = new Map();                                            // block number -> bytes
  const readers = new Set(), fetchers = new Set(), waiting = new Set();
  let real = link, size = 0, count = 0, type = "", play = 0, closed = false, opening = null, lost = false;     // lost: the file host can't be reached any more
  const wake = () => { for (const f of [...waiting]) f(); };
  const change = () => new Promise(r => { const f = () => { waiting.delete(f); r(); }; waiting.add(f); });
  const pinned = b => b < HEAD || b >= count - TAIL;
  const lengthOf = b => Math.min(BLOCK, size - b * BLOCK);

  // Ask the file host for everything from `from` on. The address behind the link is remembered, and looked up again if it stops working.
  async function request(from, signal){
    for (;;){
      const again = real !== link;
      try{
        const r = await fetch(real, { headers: { "user-agent": "SofaClub/1.0", "accept-encoding": "identity", range: `bytes=${from}-` }, redirect: "follow", signal });
        if (r.ok){ real = r.url || link; return r; }
        if (r.body) r.body.cancel().catch(() => {});
        if (!again) throw new Error("the file host answered " + r.status);
      }catch(e){ if (signal.aborted || !again) throw e; }
      real = link;
    }
  }

  function store(b, buf){
    blocks.set(b, buf); lost = false;
    while (blocks.size > cap){                                         // drop what's furthest from the moment being watched
      let worst = -1, far = -1;
      for (const k of blocks.keys()){ if (pinned(k)) continue; const d = k < play ? (play - k) * 1.5 : k - play; if (d > far){ far = d; worst = k; } }
      if (worst < 0) break;
      blocks.delete(worst);
    }
  }

  // One connection, loading block after block until it meets something already loaded
  function startFetch(b, first){
    const ctl = new AbortController(), f = { next: b, buf: null, filled: 0, failed: false, stop(){ fetchers.delete(f); ctl.abort(); wake(); } };
    fetchers.add(f);
    (async () => {
      try{
        const r = first || await request(b * BLOCK, ctl.signal);
        if (!first && (r.status !== 206 || !(r.headers.get("content-range") || "").endsWith("/" + size))) throw new Error("the file host sent something else");
        const rd = r.body.getReader(); ctl.signal.addEventListener("abort", () => rd.cancel().catch(() => {}));
        for (;;){
          const { done, value } = await rd.read(); if (done || ctl.signal.aborted) break;
          for (let at = 0; at < value.length && !ctl.signal.aborted;){
            if (!f.buf){ f.filled = 0; f.buf = Buffer.allocUnsafeSlow(lengthOf(f.next)); }
            const n = Math.min(value.length - at, f.buf.length - f.filled);
            f.buf.set(value.subarray(at, at + n), f.filled); f.filled += n; at += n; f.got = true;
            if (f.filled < f.buf.length) continue;
            store(f.next, f.buf); f.buf = null; f.next++;
            if (f.next >= count || blocks.has(f.next)) return;
            wake();
            while (!ctl.signal.aborted && f.next > play + ahead && ![...readers].some(x => x.wants === f.next)) await change();      // far enough ahead: rest
          }
          wake();
        }
      }catch(e){ if (!ctl.signal.aborted){ f.failed = true; log("source: " + (e.message || e)); } }
      finally{ f.stop(); }
    })();
    return f;
  }

  // Have block b on its way, and connections that no longer lead anywhere closed
  function need(b){
    for (const f of fetchers) if (f.next <= b && b - f.next <= 4) return f;
    for (const f of [...fetchers]) if ((f.next < play || f.next > play + ahead + 1) && ![...readers].some(x => x.wants >= f.next && x.wants - f.next <= 4)) f.stop();
    return startFetch(b);
  }
  // Keep loading ahead of the picture; after a rest or a dropped connection only once a good part has been used up
  function topUp(){
    const end = Math.min(count, play + ahead); let b = play;
    while (b < end && blocks.has(b)) b++;
    if (b >= end || (b - play > ahead / 2 && b < count)) return;
    for (const f of fetchers) if (f.next <= b && b - f.next <= 4) return;
    need(b);
  }

  function open(){                                                     // learn the size; false if the host can't start part-way through a file
    return opening = opening || (async () => {
      const ctl = new AbortController(), r = await request(0, ctl.signal), m = /\/(\d+)$/.exec(r.headers.get("content-range") || "");
      if (r.status !== 206 || !m || !+m[1]){ ctl.abort(); return false; }
      if (closed){ ctl.abort(); throw new Error("closed"); }
      size = +m[1]; count = Math.ceil(size / BLOCK); type = r.headers.get("content-type") || "application/octet-stream";
      startFetch(0, r);
      return true;
    })().catch(e => { opening = null; lost = true; throw e; });
  }

  async function serve(req, res){
    if (!await open()) return false;
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    let at = 0, end = size - 1;
    if (m && m[1]){ at = +m[1]; if (m[2]) end = Math.min(end, +m[2]); } else if (m && m[2]) at = Math.max(0, size - +m[2]);
    if (at > end){ res.writeHead(416, { "content-range": "bytes */" + size }); res.end(); return true; }
    res.writeHead(m ? 206 : 200, { "content-type": type, "accept-ranges": "bytes", "content-length": end - at + 1, ...(m ? { "content-range": `bytes ${at}-${end}/${size}` } : {}) });
    if (req.method === "HEAD"){ res.end(); return true; }
    const me = { wants: -1 }; readers.add(me);
    let gone = res.destroyed, tries = 0, free = null; const drained = () => { if (free) free(); };
    res.on("close", () => { gone = true; readers.delete(me); drained(); wake(); }); res.on("drain", drained); res.on("error", () => {});
    while (at <= end && !gone && !closed){
      const b = Math.floor(at / BLOCK), off = at - b * BLOCK;
      if (!pinned(b) && b !== play){ play = b; wake(); }
      let buf = blocks.get(b), have = buf ? buf.length : 0;
      if (!buf) for (const f of fetchers) if (f.next === b && f.buf && f.filled > off){ buf = f.buf; have = f.filled; break; }     // still arriving: use what's here
      if (!buf){
        me.wants = b; const f = need(b);
        await change();
        if (f.failed && !f.told){                                      // connection lost: try a few times before giving up
          f.told = true; if (f.got) tries = 0;
          if (++tries > 4){ lost = true; res.destroy(); break; }
          await sleep(300 * tries);
        }
        continue;
      }
      me.wants = -1; tries = 0;
      if (!pinned(b)) topUp();
      const n = Math.min(have - off, end - at + 1); at += n;
      if (!res.write(buf.subarray(off, off + n)) && !gone) await new Promise(r => { free = r; });
    }
    readers.delete(me);
    if (closed) res.destroy(); else res.end();
    return true;
  }
  return { serve, get busy(){ return readers.size > 0; }, get lost(){ return lost; }, close(){ closed = true; for (const f of [...fetchers]) f.stop(); blocks.clear(); wake(); } };
}

function create(ffmpegPath, log = () => {}, opts = {}){
  let port = 0;
  const procs = new Set();
  const probeCache = new Map();
  // Subtitle tracks picked up while playing. A video file has to be read from end to end to get its subtitles,
  // so the ffmpeg that plays it writes them out too, and /esub?k=<run> serves them from memory.
  // Cue times are counted from the asked-for start plus an hour: a line already on screen there starts before zero, which WebVTT can't hold.
  const VTT = ["-c:s", "webvtt", "-avoid_negative_ts", "disabled", "-output_ts_offset", "3600", "-flush_packets", "1", "-f", "webvtt"];
  // The same two kinds as they are in the file: styled text (ass) and Blu-ray pictures (sup)
  const RAW = f => ["-c:s", "copy", "-avoid_negative_ts", "disabled", "-output_ts_offset", "3600", "-flush_packets", "1", ...(f === "ass" ? ["-ignore_readorder", "1"] : []), "-f", f];
  const runs = new Map();                                              // run id -> { subs: Map(stream index, or "raw" + index -> chunks), ready, over, wake }
  function getRun(k){
    let r = runs.get(k);
    if (!r){
      r = { subs: new Map(), early: null, ready: false, over: false, waiting: new Set(), wake(){ for (const f of [...r.waiting]) f(); } };
      runs.set(k, r);
      while (runs.size > 4){ const [old, o] = runs.entries().next().value; runs.delete(old); o.over = true; o.wake(); }
    }
    return r;
  }
  const srcUrl = u => `http://127.0.0.1:${port}/src?u=${encodeURIComponent(u)}`;

  // Film buffers. Memory only: a 24th of what the computer has, between 192 and 768 MB (341 MB on an 8 GB Mac, about 4 minutes of a 1080p film)
  const bufferBytes = opts.bufferBytes || Math.min(768, Math.max(192, require("os").totalmem() / 24 / 1048576)) * 1048576;
  const sources = new Map();
  function sourceFor(u){
    let s = sources.get(u);
    if (!s){
      for (const [k, o] of sources) if (!o.busy){ o.close(); sources.delete(k); }
      sources.set(u, s = createSource(u, bufferBytes, log));
    }
    return s;
  }
  async function source(req, res, u){
    if (new URL(u).host === `127.0.0.1:${port}`) return proxy(req, res, u);      // a downloaded film is already here
    try{ if (await sourceFor(u).serve(req, res)) return; }
    catch(e){ log("source: " + (e.message || e)); if (res.headersSent) return res.destroy(); }
    proxy(req, res, u);
  }

  // Range-capable proxy so ffmpeg always talks plain HTTP to us; we follow redirects (Torrentio -> TorBox CDN)
  async function proxy(req, res, u){
    const ctl = new AbortController();
    req.on("close", () => ctl.abort());
    try{
      const headers = { "user-agent": "SofaClub/1.0" };
      if (req.headers.range) headers.range = req.headers.range;
      const r = await fetch(u, { headers, redirect: "follow", signal: ctl.signal });
      const h = {};
      for (const k of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"]){ const v = r.headers.get(k); if (v) h[k] = v; }
      res.writeHead(r.status, h);
      if (req.method === "HEAD" || !r.body) return res.end();
      Readable.fromWeb(r.body).on("error", () => res.destroy()).pipe(res);
    }catch(e){ if (!res.headersSent) res.writeHead(502); res.end(); }
  }

  function probe(u){
    if (probeCache.has(u)) return probeCache.get(u);
    const p = new Promise((resolve) => {
      const ff = spawn(ffmpegPath, ["-hide_banner", "-nostdin", "-probesize", "5M", "-analyzeduration", "5M", "-i", srcUrl(u)]);
      let err = "";
      ff.stderr.setEncoding("utf8");
      ff.stderr.on("data", d => { err += d; if (err.length > 200000) ff.kill("SIGKILL"); });
      const t = setTimeout(() => ff.kill("SIGKILL"), 25000);
      ff.on("close", () => { clearTimeout(t); const info = parseProbe(err); info.ok = !!(info.video || info.audio.length); if (!info.ok) info.error = (err.split("\n").filter(Boolean).pop() || "").slice(0, 200); resolve(info); });
      ff.on("error", e => { clearTimeout(t); resolve({ ok: false, error: String(e.message || e) }); });
    });
    probeCache.set(u, p);
    p.then(i => { if (!i.ok) probeCache.delete(u); });
    return p;
  }

  // Every Mac decodes HEVC, but older PCs can't: main.js reports what the browser engine says it can play
  let can = { hevc: true, hevc10: true };
  const canCopy = v => COPY_VIDEO.has(v.codec) && (v.codec !== "hevc" || (v.bits10 ? can.hevc10 : can.hevc));
  const encodeArgs = v => {
    if (process.platform === "darwin") return ["-c:v", "h264_videotoolbox", "-b:v", "8M"];
    // software encoding, so keep it to 1080p; HDR is mapped to normal colours or it looks washed out
    const f = ["scale=-2:'min(1080,ih)'"];
    if (v.hdr) f.push("zscale=t=linear:npl=100", "format=gbrpf32le", "zscale=p=bt709", "tonemap=hable:desat=0", "zscale=t=bt709:m=bt709:r=tv");
    f.push("format=yuv420p");
    return ["-vf", f.join(","), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-maxrate", "16M", "-bufsize", "32M", "-g", "48"];
  };

  // Decide whether the browser can play the original file directly
  function plan(info, url){
    const a = info.audio.find(x => x.default) || info.audio[0];
    const mp4 = /mp4|mov/.test(info.container);
    const vOk = !info.video || canCopy(info.video);
    const direct = mp4 && vOk && (!a || DIRECT_AUDIO.has(a.codec));
    return { direct, needsVideoEncode: !vOk, defaultAudio: a ? a.n : null };
  }

  function play(req, res, q){
    const u = q.get("u"); const ss = Math.max(0, parseFloat(q.get("ss") || "0") || 0);
    const an = parseInt(q.get("a") || "-1", 10);
    probe(u).then(info => {
      if (!info.ok){ res.writeHead(502); return res.end(); }
      const audio = info.audio.find(x => x.n === an) || info.audio.find(x => x.default) || info.audio[0];
      const args = ["-hide_banner", "-nostdin", "-loglevel", "error"];
      if (ss > 0) args.push("-ss", String(ss));
      args.push("-probesize", "5M", "-analyzeduration", "5M", "-i", srcUrl(u));
      if (info.video) args.push("-map", `0:${info.video.index}`);
      if (audio) args.push("-map", `0:${audio.index}`);
      if (info.video){
        if (canCopy(info.video)) { args.push("-c:v", "copy"); if (info.video.codec === "hevc") args.push("-tag:v", "hvc1"); }
        else args.push(...encodeArgs(info.video));
      }
      if (audio){
        if (COPY_AUDIO.has(audio.codec)) args.push("-c:a", "copy");
        else {                                                       // Dolby/DTS -> AAC, in surround when the speakers can play it (ch)
          const have = /7\.1/.test(audio.channels) ? 8 : /5\.1/.test(audio.channels) ? 6 : 2, room = parseInt(q.get("ch"), 10) || 2;
          const ch = have === 8 && room >= 8 ? 8 : have >= 6 && room >= 6 ? 6 : 2;
          args.push("-c:a", "aac", "-b:a", ch > 2 ? ch * 96 + "k" : "320k", ...(ch === 6 ? ["-af", "aformat=channel_layouts=5.1"] : ch === 8 ? ["-af", "aformat=channel_layouts=7.1"] : ["-ac", "2"]));
        }
      }
      args.push("-sn", "-dn", "-max_muxing_queue_size", "4096",
                "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "2000000", "pipe:1");
      const run = q.get("k") ? getRun(q.get("k")) : null;
      const tracks = run ? info.subs.filter(x => TEXT_SUBS.test(x.codec)) : [];
      // picture tracks are tens of MB each and a film can have thirty, so only the one that's switched on (g) is read
      const pic = info.subs.find(x => x.index === parseInt(q.get("g"), 10) && PICTURE_SUBS.test(x.codec));
      const outs = !run ? [] : [...tracks.map(x => ({ key: x.index, x, to: VTT })), ...tracks.filter(x => STYLED_SUBS.test(x.codec)).map(x => ({ key: "raw" + x.index, x, to: RAW("ass") })), ...(pic ? [{ key: "raw" + pic.index, x: pic, to: RAW("sup") }] : [])];
      const subArgs = outs.flatMap((o, i) => ["-map", `0:${o.x.index}`, ...o.to, `pipe:${4 + i}`]);
      // Copied video can only start at a full picture, up to several seconds before the asked-for moment. The first packet tells how much.
      const copied = run && info.video && canCopy(info.video) && ss > 0;
      if (run) subArgs.unshift(...(copied ? ["-map", `0:${info.video.index}`, "-c:v", "copy", "-frames:v", "1", "-avoid_negative_ts", "disabled", "-f", "framecrc", "pipe:3"] : []));
      res.writeHead(200, { "content-type": "video/mp4", "cache-control": "no-store", "access-control-allow-origin": "*" });
      let gone = false, ff = null;
      const kill = () => { gone = true; if (ff && ff.exitCode === null) ff.kill("SIGKILL"); };
      req.on("close", kill); res.on("close", kill);
      const start = withSubs => {
        const all = withSubs ? args.concat(subArgs) : args;
        log("ffmpeg " + all.join(" "));
        ff = spawn(ffmpegPath, all, { stdio: ["ignore", "pipe", "pipe", ...(withSubs ? ["pipe", ...outs.map(() => "pipe")] : [])] });
        const me = ff; procs.add(me);
        let err = "", sent = false;
        me.stderr.on("data", d => { err = (err + d).slice(-4000); });
        me.stdout.once("data", () => { sent = true; });
        me.stdout.pipe(res, { end: false });
        if (run){
          run.subs = new Map(withSubs ? outs.map(o => [o.key, []]) : []); run.ready = true; run.over = false;
          run.early = withSubs && copied ? null : 0;
          if (withSubs && copied){
            let txt = ""; const p3 = me.stdio[3]; p3.on("error", () => {});
            p3.on("data", d => { txt += d; const m = /^\d+,\s*(-?\d+)/m.exec(txt), tb = /#tb 0: (\d+)\/(\d+)/.exec(txt); if (m && tb && txt.endsWith("\n")){ run.early = Math.max(0, -m[1] * tb[1] / tb[2]); run.wake(); } });
          }
          if (withSubs) outs.forEach((o, i) => {
            const pipe = me.stdio[4 + i], list = run.subs.get(o.key);
            pipe.on("data", d => { list.push(d); run.wake(); });
            pipe.on("error", () => {});
          });
          run.wake();
        }
        me.on("error", e => { log("ffmpeg: " + e.message); });
        me.on("close", code => {
          procs.delete(me);
          if (code && err) log("ffmpeg exited " + code + ": " + err.trim().split("\n").pop());
          if (code && withSubs && !sent && !gone) return start(false);      // an odd subtitle track must never stop the film
          if (run && code === 0){ run.over = true; run.wake(); }
          res.end();
        });
      };
      if (!gone) start(subArgs.length > 0);
    });
  }

  const woken = (run, ms) => new Promise(r => {
    const done = () => { clearTimeout(t); run.waiting.delete(done); r(); };
    const t = ms ? setTimeout(done, ms) : null; run.waiting.add(done);
  });
  // How many seconds before the asked-for start the picture really begins
  async function runStart(res, k){
    const run = getRun(k), end = Date.now() + 30000;
    while (run.early == null && !run.over && Date.now() < end) await woken(run, end - Date.now());
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }); res.end(JSON.stringify({ early: run.early || 0 }));
  }

  // Send one subtitle track of a run as it comes in. Returns false if that run doesn't have it.
  async function runSubs(req, res, k, key){
    const run = getRun(k);
    let closed = false;
    res.on("close", () => { closed = true; run.wake(); });
    if (!run.ready && !run.over) await woken(run, 30000);                        // asked before the video started
    if (!run.subs.has(key)) return closed;
    res.writeHead(200, { "content-type": typeof key === "string" ? "application/octet-stream" : "text/vtt; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" });
    for (let at = 0; !closed;){
      const list = run.subs.get(key) || [];
      while (at < list.length) res.write(list[at++]);
      if (run.over) break;
      await woken(run);
    }
    res.end();
    return true;
  }

  // Fonts packed into the file for its styled subtitles. All are read in one go: they sit together at the start of an MKV.
  const fontCache = new Map();
  function fonts(u){
    if (fontCache.has(u)) return fontCache.get(u);
    const p = probe(u).then(info => new Promise(resolve => {
      const fs = require("fs"), path = require("path"), got = new Map();
      if (!info.ok || !info.fonts.length) return resolve(got);
      const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "sofaclub-fonts-")), file = i => path.join(dir, String(i));   // never the name in the file
      const ff = spawn(ffmpegPath, ["-hide_banner", "-nostdin", "-loglevel", "error", ...info.fonts.flatMap(i => [`-dump_attachment:${i}`, file(i)]), "-i", srcUrl(u)], { stdio: "ignore" });
      procs.add(ff);
      const t = setTimeout(() => ff.kill("SIGKILL"), 30000);
      let over = false;
      const done = () => {
        if (over) return; over = true; clearTimeout(t); procs.delete(ff);
        for (const i of info.fonts) try{ got.set(i, fs.readFileSync(file(i))); }catch(e){}
        fs.rmSync(dir, { recursive: true, force: true }); resolve(got);
      };
      ff.on("close", done); ff.on("error", done);
    }));
    fontCache.set(u, p); while (fontCache.size > 2) fontCache.delete(fontCache.keys().next().value);
    return p;
  }
  async function font(res, u, i){
    const b = (await fonts(u)).get(i);
    res.writeHead(b ? 200 : 404, { "content-type": "font/sfnt", "access-control-allow-origin": "*" }); res.end(b);
  }

  // The styled subtitle renderer (JASSUB, see ass/README.md). An update puts its files next to this one instead of in ass/.
  const ASS_FILES = { "ass-page.js": "text/javascript", "ass-worker.js": "text/javascript", "ass-libass.js": "text/javascript", "ass-libass.wasm": "application/wasm", "ass-font.woff2": "font/woff2" };
  function serveAss(res, name){
    const fs = require("fs"), path = require("path");
    const f = Object.hasOwn(ASS_FILES, name) && [path.join(__dirname, name), path.join(__dirname, "ass", name)].find(x => fs.existsSync(x));
    res.writeHead(f ? 200 : 404, { "access-control-allow-origin": "*", ...(f ? { "content-type": ASS_FILES[name] } : {}) }); res.end(f ? fs.readFileSync(f) : "");
  }

  // downloaded files (only inside the downloads folder), with Range support
  function serveLocal(req, res, f){
    const fs = require("fs"), path = require("path");
    const root = opts.localRoot;
    const full = f && root ? path.resolve(f) : null;
    if (!full || !full.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(full)){ res.writeHead(404); return res.end(); }
    const size = fs.statSync(full).size; const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    if (m){
      const s = m[1] ? +m[1] : 0, e = m[2] ? Math.min(+m[2], size-1) : size-1;
      res.writeHead(206, { "content-range": `bytes ${s}-${e}/${size}`, "content-length": e-s+1, "accept-ranges": "bytes", "content-type": "video/x-matroska" });
      if (req.method === "HEAD") return res.end();
      pipeline(fs.createReadStream(full, { start: s, end: e }), res, () => {});   // not .pipe(): that keeps the file open when the player leaves early, and Windows then won't delete it
    } else {
      res.writeHead(200, { "content-length": size, "accept-ranges": "bytes", "content-type": "video/x-matroska" });
      if (req.method === "HEAD") return res.end();
      pipeline(fs.createReadStream(full), res, () => {});
    }
  }

  // Loaded from here because main.js can't be updated from inside the app. Tests run this file without Electron, so without downloads.
  const downloads = process.versions.electron && opts.localRoot ? require("./downloads.js").create() : null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/local") return serveLocal(req, res, url.searchParams.get("f"));
    if (url.pathname === "/cast"){   // here and not in preload.js, so that it comes with an ordinary update
      if (req.method !== "POST"){ res.writeHead(405); return res.end(); }        // a plain link or picture on a web page can't use it
      return Promise.resolve().then(() => require("./cast.js").control(url.searchParams.get("do"), url.searchParams.get("v"))).catch(e => ({ ok: false, error: String(e.message || e) }))
        .then(r => { res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }); res.end(JSON.stringify(r)); });
    }
    if (url.pathname === "/dl" && downloads) return downloads.serve(res, url.searchParams.get("id"), url.searchParams.get("f"));      // a download's pictures and subtitles
    if (url.pathname.startsWith("/ass/")) return serveAss(res, url.pathname.slice(5));
    const u = url.searchParams.get("u");
    if (url.pathname !== "/start" && (!u || !isHttp(u))){ res.writeHead(400); return res.end(); }
    if (url.pathname === "/src") return source(req, res, u);
    if (url.pathname === "/lost"){                                      // when playing stops: is that the end of the film, or of the connection?
      const s = sources.get(u); res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
      return res.end(JSON.stringify({ lost: !!(s && s.lost) }));
    }
    if (url.pathname === "/probe"){
      return probe(u).then(info => {
        const body = JSON.stringify({ ...info, plan: info.ok ? plan(info, u) : null });
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }); res.end(body);
      });
    }
    if (url.pathname === "/font") return font(res, u, parseInt(url.searchParams.get("i"), 10));
    if (url.pathname === "/start") return runStart(res, url.searchParams.get("k"));
    if (url.pathname === "/play") return play(req, res, url.searchParams);
    if (url.pathname === "/esub"){   // stream an embedded text subtitle track as WebVTT, starting at ss
      const idx = parseInt(url.searchParams.get("i") || "-1", 10);
      const k = url.searchParams.get("k");
      if (k && url.searchParams.has("raw")) return runSubs(req, res, k, "raw" + idx).then(ok => { if (!ok){ res.writeHead(404, { "access-control-allow-origin": "*" }); res.end(); } });
      if (k && !url.searchParams.has("alone")) return runSubs(req, res, k, idx).then(ok => {
        if (!ok){ req.url += "&alone=1"; server.emit("request", req, res); }                 // not in that run: read it separately
      });
      const ss = Math.max(0, parseFloat(url.searchParams.get("ss") || "0") || 0);
      const args = ["-hide_banner", "-nostdin", "-loglevel", "error"];
      if (ss > 0) args.push("-ss", String(ss));
      args.push("-i", srcUrl(u), "-map", `0:${idx}`, ...VTT, "pipe:1");
      const ff = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "ignore"] });
      procs.add(ff);
      res.writeHead(200, { "content-type": "text/vtt; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" });
      ff.stdout.pipe(res);
      const kill = () => { if (ff.exitCode === null) ff.kill("SIGKILL"); };
      req.on("close", kill); res.on("close", kill);
      ff.on("close", () => { procs.delete(ff); res.end(); });
      return;
    }
    if (url.pathname === "/sub"){   // fetch a subtitle file for the renderer (avoids CORS), decoded as UTF-8 or Latin-1
      return fetch(u, { redirect: "follow", headers: { "user-agent": "SofaClub/1.0" } }).then(async r => {
        const buf = Buffer.from(await r.arrayBuffer());
        let text = buf.toString("utf8");
        if (text.includes("\uFFFD")) text = buf.toString("latin1");
        res.writeHead(r.ok ? 200 : 502, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" }); res.end(text);
      }).catch(() => { res.writeHead(502); res.end(); });
    }
    res.writeHead(404); res.end();
  });

  return {
    start(){ return new Promise(r => server.listen(0, "127.0.0.1", () => { port = server.address().port; r(port); })); },
    get port(){ return port; },
    setDecoders(c){ can = { ...can, ...c }; },
    stopAll(){ for (const p of procs) p.kill("SIGKILL"); procs.clear(); for (const s of sources.values()) s.close(); sources.clear(); for (const r of runs.values()){ r.over = true; r.wake(); } runs.clear(); },
    close(){ this.stopAll(); server.close(); }
  };
}

module.exports = { create, parseProbe };
