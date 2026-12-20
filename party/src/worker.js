// TaeFlix watch party server: one Durable Object per room, WebSocket hibernation API.
// Protocol (JSON): client -> {t:"hello",id,name,pic} | {t:"load",...} | {t:"sync",pos,paused,rate} | {t:"chat",text} | {t:"react",emoji}
// server -> {t:"welcome",you,members,load,sync} | {t:"members",members} | relayed messages with from/name added, sync gets server time "at".
const CODE = /^[A-Z0-9]{4,10}$/;
export default {
  async fetch(req, env){
    const url = new URL(req.url);
    const cors = {"access-control-allow-origin":"*"};
    if (url.pathname === "/" || url.pathname === "/health") return new Response(JSON.stringify({ok:true, app:"taeflix-party", v:1}), {headers:{"content-type":"application/json", ...cors}});
    const m = url.pathname.match(/^\/room\/([A-Za-z0-9]+)$/);
    if (!m) return new Response("not found", {status:404, headers:cors});
    const code = m[1].toUpperCase();
    if (!CODE.test(code)) return new Response("bad room", {status:400, headers:cors});
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", {status:426, headers:cors});
    return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
  }
};
export class Room {
  constructor(state){ this.state = state; }
  members(){ return this.state.getWebSockets().map(ws => ws.deserializeAttachment()).filter(a => a && a.name).map(({id,name,pic}) => ({id,name,pic})); }
  async fetch(req){
    if (this.state.getWebSockets().length >= 20) return new Response("room full", {status:429});
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    server.serializeAttachment({id:null});
    return new Response(null, {status:101, webSocket:client});
  }
  broadcast(msg, except){ const s = JSON.stringify(msg); for (const ws of this.state.getWebSockets()) if (ws !== except && (ws.deserializeAttachment() || {}).name) { try{ ws.send(s); }catch(e){} } }
  async webSocketMessage(ws, raw){
    if (typeof raw !== "string" || raw.length > 8000) return;
    let m; try{ m = JSON.parse(raw); }catch(e){ return; }
    const me = ws.deserializeAttachment() || {};
    if (m.t === "hello"){
      const a = {id:String(m.id||crypto.randomUUID()).slice(0,40), name:String(m.name||"Guest").slice(0,24), pic:String(m.pic||"").slice(0,40)};
      ws.serializeAttachment(a);
      const [load, sync] = await Promise.all([this.state.storage.get("load"), this.state.storage.get("sync")]);
      ws.send(JSON.stringify({t:"welcome", you:a.id, members:this.members(), load:load||null, sync:sync||null, now:Date.now()}));
      this.broadcast({t:"members", members:this.members(), joined:a.name}, ws);
      return;
    }
    if (!me.name) return;
    const out = {...m, from:me.id, name:me.name};
    if (m.t === "load"){ out.at = Date.now(); await this.state.storage.put("load", out); await this.state.storage.put("sync", {t:"sync", pos:+m.pos||0, paused:!!m.paused, rate:+m.rate||1, at:out.at, from:me.id, name:me.name}); }
    else if (m.t === "sync"){ out.at = Date.now(); out.pos = +m.pos||0; out.paused = !!m.paused; out.rate = +m.rate||1; await this.state.storage.put("sync", out); }
    else if (m.t === "chat"){ out.text = String(m.text||"").slice(0,300); }
    else if (m.t === "react"){ out.emoji = String(m.emoji||"").slice(0,8); }
    else if (m.t === "ping"){ ws.send(JSON.stringify({t:"pong", now:Date.now(), c:m.c})); return; }
    else return;
    this.broadcast(out, m.t === "chat" || m.t === "react" ? null : ws);
  }
  async webSocketClose(ws){ const a = ws.deserializeAttachment() || {}; try{ ws.close(); }catch(e){} this.broadcast({t:"members", members:this.members().filter(x => x.id !== a.id), left:a.name}); if (!this.state.getWebSockets().length) await this.state.storage.setAlarm(Date.now() + 6*3600e3); }
  async webSocketError(ws){ return this.webSocketClose(ws); }
  async alarm(){ if (!this.state.getWebSockets().length) await this.state.storage.deleteAll(); }
}
