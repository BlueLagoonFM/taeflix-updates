// Chromecast discovery and playback (AirPlay video needs Apple pairing, so AirPlay is offered via macOS mirroring)
"use strict";
let ChromecastAPI = null;
try { ChromecastAPI = require("chromecast-api"); }
catch (e) {   // an updated copy of this file lives in the user's data folder: take the library from the app itself
  try { ChromecastAPI = require("module").createRequire(require("path").join(require("electron").app.getAppPath(), "package.json"))("chromecast-api"); } catch (e2) {}
}
let client = null, now = null;       // now: the TV that's playing
function ensure(){
  if (!ChromecastAPI) return null;
  if (!client){ client = new ChromecastAPI(); client.on("error", () => {}); }
  return client;
}
async function list(){
  const c = ensure(); if (!c) return [];
  if (!c.devices.length) { try { c.update(); } catch (e) {} await new Promise(r => setTimeout(r, 2500)); }
  return c.devices.map(d => ({ id: d.host + "|" + d.name, name: d.friendlyName || d.name, kind: "chromecast" }));
}
function play(id, url, startAt, title){
  return new Promise(resolve => {
    const c = ensure(); if (!c) return resolve({ ok: false, error: "Chromecast support missing" });
    const d = c.devices.find(x => x.host + "|" + x.name === id);
    if (!d) return resolve({ ok: false, error: "TV not found" });
    const media = { url, contentType: "video/mp4", metadata: { type: 0, metadataType: 0, title: title || "Sofa Club" } };
    d.play(media, { startTime: Math.max(0, Math.floor(startAt || 0)) }, err => { if (!err) now = d; resolve(err ? { ok: false, error: String(err.message || err) } : { ok: true }); });
  });
}
// The remote control for what play() started: state, pause, resume, seek (to a second), volume (0 to 1), stop
function control(cmd, value){
  return new Promise(resolve => {
    const d = now; if (!d) return resolve({ ok: false, over: true });
    const t = setTimeout(() => resolve({ ok: false, error: "The TV didn't answer" }), 8000);
    const done = (err, s) => {
      clearTimeout(t);
      if (cmd === "stop" && now === d) now = null;
      if (err) return resolve({ ok: false, error: String(err.message || err), over: /no session/i.test(err.message || "") });
      // what the TV says: IDLE with a reason means it finished, failed or was stopped with its own remote
      if (s && s.playerState === "IDLE" && s.idleReason && cmd !== "stop"){ if (now === d) now = null; return resolve({ ok: true, over: true, reason: s.idleReason }); }
      resolve({ ok: true, ...(s ? { at: s.currentTime, paused: s.playerState === "PAUSED", waiting: s.playerState === "BUFFERING", duration: s.media && s.media.duration } : {}) });
    };
    try {
      if (cmd === "state") d.getStatus(done);
      else if (cmd === "pause") d.pause(done);
      else if (cmd === "resume") d.resume(done);
      else if (cmd === "seek") d.seekTo(Math.max(0, +value || 0), done);
      else if (cmd === "volume") d.setVolume(Math.min(1, Math.max(0, +value || 0)), e => done(e));
      else if (cmd === "stop") d.stop(done);
      else done(new Error("unknown command"));
    } catch (e) { done(e); }
  });
}
module.exports = { list, play, control };
