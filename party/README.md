# TaeFlix watch party server

A tiny Cloudflare Worker that keeps everyone in a TaeFlix watch party in sync (play, pause, position, chat, reactions).
It only relays titles and timestamps. It never sees a TorBox key or any video.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/BlueLagoonFM/taeflix-updates/tree/main/party)

After it deploys, copy the `https://taeflix-party.<name>.workers.dev` address into TaeFlix › Admin › Watch party server and press **Save & test**.
Runs on Cloudflare's free plan (Durable Objects with SQLite storage).
