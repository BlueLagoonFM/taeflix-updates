// Local playback engine: lets the built-in player handle any file (MKV, Dolby/DTS audio, HEVC)
// by remuxing on the fly with ffmpeg. Video is copied untouched (hardware decoded by the computer);
// only audio that Chromium can't decode is converted to AAC. Everything stays on this computer.
"use strict";
const http = require("http");
const cp = require("child_process");
const spawn = (cmd, args, o) => cp.spawn(cmd, args, { windowsHide: true, ...o });   // no console windows flashing up on Windows
const { Readable } = require("stream");

const DIRECT_AUDIO = new Set(["aac", "mp3"]);                       // fine to play as-is in MP4
const COPY_AUDIO = new Set(["aac", "mp3", "opus", "flac"]);          // can be copied into fMP4
const TEXT_SUBS = /^(subrip|srt|ass|ssa|mov_text|webvtt|text)$/;     // subtitle tracks ffmpeg can turn into WebVTT
const COPY_VIDEO = new Set(["h264", "hevc", "av1", "vp9"]);          // Chromium decodes these (HEVC only with a capable graphics chip: see canCopy)

function isHttp(u){ try{ const p = new URL(u).protocol; return p === "https:" || p === "http:"; }catch(e){ return false; } }

function parseProbe(stderr){
  const out = { duration: 0, container: "", video: null, audio: [], subs: [] };
  const d = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (d) out.duration = (+d[1]) * 3600 + (+d[2]) * 60 + parseFloat(d[3]);
  const c = stderr.match(/Input #0,\s*([^,]+)/); if (c) out.container = c[1].trim();
  let ai = 0, si = 0;
  const re = /Stream #0:(\d+)(?:\[[^\]]*\])?(?:\(([a-z]{2,3})\))?:\s*(Video|Audio|Subtitle):\s*([a-z0-9_]+)([^\n]*)/gi;
  let m;
  while ((m = re.exec(stderr))){
    const [, idx, lang, kind, codec, rest] = m;
    if (kind === "Video" && !out.video && !/attached pic/.test(rest)) out.video = { index: +idx, codec, desc: rest.trim().slice(0, 80), bits10: /p010|10le|10be/.test(rest), hdr: /smpte2084|arib-std-b67/.test(rest) };
    else if (kind === "Audio"){
      const ch = (rest.match(/Hz,\s*([^,]+)/) || [])[1] || "";
      out.audio.push({ n: ai++, index: +idx, lang: lang || "", codec, channels: ch, default: /\(default\)/.test(rest) });
    }
    else if (kind === "Subtitle") out.subs.push({ n: si++, index: +idx, lang: lang || "", codec });
  }
  return out;
}

function create(ffmpegPath, log = () => {}, opts = {}){
  let port = 0;
  const procs = new Set();
  const probeCache = new Map();
  // Subtitle tracks picked up while playing. A video file has to be read from end to end to get its subtitles,
  // so the ffmpeg that plays it writes them out too, and /esub?k=<run> serves them from memory.
  // Cue times are counted from the asked-for start plus an hour: a line already on screen there starts before zero, which WebVTT can't hold.
  const VTT = ["-c:s", "webvtt", "-avoid_negative_ts", "disabled", "-output_ts_offset", "3600", "-flush_packets", "1", "-f", "webvtt"];
  const runs = new Map();                                              // run id -> { subs: Map(stream index -> text), ready, over, wake }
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
        else args.push("-c:a", "aac", "-b:a", "320k", "-ac", "2");   // Dolby/DTS -> stereo AAC
      }
      args.push("-sn", "-dn", "-max_muxing_queue_size", "4096",
                "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "2000000", "pipe:1");
      const run = q.get("k") ? getRun(q.get("k")) : null;
      const tracks = run ? info.subs.filter(x => TEXT_SUBS.test(x.codec)) : [];
      const subArgs = tracks.flatMap((x, i) => ["-map", `0:${x.index}`, ...VTT, `pipe:${4 + i}`]);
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
        ff = spawn(ffmpegPath, all, { stdio: ["ignore", "pipe", "pipe", ...(withSubs ? ["pipe", ...tracks.map(() => "pipe")] : [])] });
        const me = ff; procs.add(me);
        let err = "", sent = false;
        me.stderr.on("data", d => { err = (err + d).slice(-4000); });
        me.stdout.once("data", () => { sent = true; });
        me.stdout.pipe(res, { end: false });
        if (run){
          run.subs = new Map(withSubs ? tracks.map(x => [x.index, ""]) : []); run.ready = true; run.over = false;
          run.early = withSubs && copied ? null : 0;
          if (withSubs && copied){
            let txt = ""; const p3 = me.stdio[3]; p3.on("error", () => {});
            p3.on("data", d => { txt += d; const m = /^\d+,\s*(-?\d+)/m.exec(txt), tb = /#tb 0: (\d+)\/(\d+)/.exec(txt); if (m && tb && txt.endsWith("\n")){ run.early = Math.max(0, -m[1] * tb[1] / tb[2]); run.wake(); } });
          }
          if (withSubs) tracks.forEach((x, i) => {
            const pipe = me.stdio[4 + i], subs = run.subs; pipe.setEncoding("utf8");
            pipe.on("data", d => { subs.set(x.index, subs.get(x.index) + d); run.wake(); });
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
  async function runSubs(req, res, k, idx){
    const run = getRun(k);
    let closed = false;
    res.on("close", () => { closed = true; run.wake(); });
    if (!run.ready && !run.over) await woken(run, 30000);                        // asked before the video started
    if (!run.subs.has(idx)) return closed;
    res.writeHead(200, { "content-type": "text/vtt; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" });
    for (let at = 0; !closed;){
      const text = run.subs.get(idx) || "";                                // a restarted run writes the same text again, so the position still holds
      if (text.length > at){ res.write(text.slice(at)); at = text.length; }
      if (run.over) break;
      await woken(run);
    }
    res.end();
    return true;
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
      fs.createReadStream(full, { start: s, end: e }).pipe(res);
    } else {
      res.writeHead(200, { "content-length": size, "accept-ranges": "bytes", "content-type": "video/x-matroska" });
      if (req.method === "HEAD") return res.end();
      fs.createReadStream(full).pipe(res);
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/local") return serveLocal(req, res, url.searchParams.get("f"));
    const u = url.searchParams.get("u");
    if (url.pathname !== "/start" && (!u || !isHttp(u))){ res.writeHead(400); return res.end(); }
    if (url.pathname === "/src") return proxy(req, res, u);
    if (url.pathname === "/probe"){
      return probe(u).then(info => {
        const body = JSON.stringify({ ...info, plan: info.ok ? plan(info, u) : null });
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }); res.end(body);
      });
    }
    if (url.pathname === "/start") return runStart(res, url.searchParams.get("k"));
    if (url.pathname === "/play") return play(req, res, url.searchParams);
    if (url.pathname === "/esub"){   // stream an embedded text subtitle track as WebVTT, starting at ss
      const idx = parseInt(url.searchParams.get("i") || "-1", 10);
      const k = url.searchParams.get("k");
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
    stopAll(){ for (const p of procs) p.kill("SIGKILL"); procs.clear(); for (const r of runs.values()){ r.over = true; r.wake(); } runs.clear(); },
    close(){ this.stopAll(); server.close(); }
  };
}

module.exports = { create, parseProbe };
