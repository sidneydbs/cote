/* Dex Scan — serveur du Fil (Cloudflare Worker + KV)
   Liaison KV obligatoire : nom de variable FEED.
   Routes (toutes sous /feed) :
     GET  /feed?f=all|re|new&id=ID      → {posts}
     GET  /feed/img/POST_ID              → la photo (JPEG)   (POST_ID-COMMENTAIRE : photo d'un commentaire)
     POST /feed/post   {id,key,name,pk,lv,tag,text,img,shop,price} → {post}
     POST /feed/like   {id,key,post}     → {post}
     POST /feed/vote   {id,key,post,v}   → {post}   (v = "ok" | "ko")
     POST /feed/del    {id,key,post}     → {ok}
     POST /feed/report {id,key,post}     → {ok}
     POST /feed/comment   {id,key,post,name,pk,lv,text} → {post}   (commentaire)
     POST /feed/uncomment {id,key,post,c}                → {post}   (par son auteur ou l'auteur du post)
     POST /feed/pvote  {id,key,post,o}   → {post}   (sondage : o = numéro de l'option)
   Médias (photo ou courte vidéo d'une annonce ou d'une proposition d'échange), envoyés tels quels, gardés 1 an :
     POST /feed/up?id=…&key=…  (corps = le fichier, content-type image/* ou video/*) → {url}
     GET  /feed/m/CLÉ                     → le fichier
   Messages privés (KV "dm:A:B" = la conversation, "inbox:ID" = mes conversations) :
     POST /feed/dm/send   {id,key,to,toName,toPk,name,pk,text,card,media} → {msg}
     POST /feed/dm/list   {id,key}            → {threads:[{with,name,pk,last,t,unread}]}
     POST /feed/dm/thread {id,key,with}       → {msgs}   (et marque la conversation comme lue)
   Échanges automatiques (KV "tw:ID", "tw:index") :
     POST /feed/trade/sync  {id,key,on,name,pk,lv,give[],want[]} → {ok}
     POST /feed/trade/match {id,key}      → {matches:[{uid,name,pk,lv,give[],want[]}]}
     POST /feed/trade/get   {id,key,uid}  → {want[],give[]}
   Sauvegarde chiffrée (KV "bk:EMPREINTE") :
     GET  /feed/bk/EMPREINTE                → le bloc chiffré
     POST /feed/bk/EMPREINTE {d,iv,z,n,app,force} → {ok,t,n}  (409 si n < moitié de l'ancienne sans force)
   Modes (tag) : talk, re, new, trade, card, col, open, want, sell, poll.
   att (pièce jointe) selon le mode : card/want {card} · trade {give,want} · sell {card,ask} · col {n,val,sets,cards[]}
   · open {prod,cost,cards[]} · poll {opts[]}. Une carte = {id,name,set,num,img,price,rar}.
   Identité : l'id et la clé du profil de dresseur du téléphone. La 1re fois, le serveur retient
   l'empreinte de la clé ; ensuite seule cette clé peut publier ou réagir avec cet id. */
const TAGS = ["talk","re","new","trade","card","col","open","want","sell","poll"];
const MAX_POSTS = 300, HIDE_AT = 3, PER_HOUR = 12, MAX_CM = 200, CM_PER_HOUR = 40;
const CORS = {"access-control-allow-origin":"*", "access-control-allow-methods":"GET,POST,OPTIONS", "access-control-allow-headers":"content-type"};
const json = (o, s=200) => new Response(JSON.stringify(o), {status:s, headers:{"content-type":"application/json; charset=utf-8", "cache-control":"no-store", ...CORS}});
const err = (m, s=400) => json({error:m}, s);
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
async function sha(s){ const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join(""); }
async function auth(env, id, key){
  id = clean(id, 64); key = String(key || "");
  if(!/^[\w-]{6,64}$/.test(id) || key.length < 8) throw new Error("Profil de dresseur invalide");
  const h = await sha(key), k = "key:" + id, old = await env.FEED.get(k);
  if(!old) await env.FEED.put(k, h); else if(old !== h) throw new Error("Ce profil appartient à un autre téléphone");
  return id;
}
// médias joints : seulement des adresses de ce serveur (/feed/m/…), 4 au plus
const mediaOf = (a, base) => (Array.isArray(a) ? a : []).filter(x => typeof x === "string" && x.startsWith(base + "/feed/m/") && /^[\w:/.-]{10,200}$/.test(x)).slice(0, 4);
const MEDIA_MAX = {image: 3e6, video: 20e6}, UP_PER_HOUR = 30;
const num = (v, max=1e7) => v == null || v === "" || !isFinite(+v) ? undefined : Math.max(0, Math.min(max, Math.round(+v * 100) / 100));
function card(c){ if(!c || typeof c !== "object") return undefined; const img = typeof c.img === "string" && /^https:\/\/[^\s"'<>]{4,300}$/.test(c.img) ? c.img : undefined;
  const o = {id:clean(c.id, 48), name:clean(c.name, 60), set:clean(c.set, 60) || undefined, num:clean(c.num, 16) || undefined, img, price:num(c.price), rar:clean(c.rar, 40) || undefined};
  return o.name ? o : undefined; }
function attOf(tag, a){
  if(!a || typeof a !== "object") return undefined;
  if(tag === "card" || tag === "want" || tag === "talk"){ const c = card(a.card); return c ? {card:c} : undefined; }
  if(tag === "trade"){ const g = card(a.give), w = card(a.want); return g && w ? {give:g, want:w} : undefined; }
  if(tag === "sell"){ const c = card(a.card); return c ? {card:c, ask:num(a.ask)} : undefined; }
  if(tag === "col"){ const l = (Array.isArray(a.cards) ? a.cards : []).slice(0, 9).map(card).filter(Boolean); return l.length ? {n:num(a.n, 1e6), val:num(a.val), sets:num(a.sets, 5000), cards:l} : undefined; }
  if(tag === "open"){ const l = (Array.isArray(a.cards) ? a.cards : []).slice(0, 12).map(card).filter(Boolean); return {prod:clean(a.prod, 60) || undefined, cost:num(a.cost), cards:l}; }
  if(tag === "poll"){ const o = (Array.isArray(a.opts) ? a.opts : []).map(x => clean(x, 60)).filter(Boolean).slice(0, 4); return o.length >= 2 ? {opts:o} : undefined; }
}
// réactions (émoticônes) : une par personne et par post / commentaire / message ; rx = {id: émoticône}
const RX = ["❤️", "😂", "😆", "😮", "😢", "😭", "👍", "🔥", "😡", "🙏"];
const rxSum = o => { const c = {}; for(const e of Object.values(o?.rx || {})) if(RX.includes(e)) c[e] = (c[e] || 0) + 1; return c; };
const rxSet = (o, me, e) => { o.rx ||= {}; if(!RX.includes(e) || o.rx[me] === e) delete o.rx[me]; else o.rx[me] = e; };
const load = async env => (await env.FEED.get("posts", "json")) || [];
const save = (env, l) => env.FEED.put("posts", JSON.stringify(l.slice(0, MAX_POSTS)));
function view(p, me, base){
  const v = p.votes || {}, vals = Object.values(v);
  return {id:p.id, uid:p.uid, name:p.name, pk:p.pk, lv:p.lv, tag:p.tag, text:p.text, shop:p.shop, price:p.price, t:p.t,
    img: p.img ? base + "/feed/img/" + p.id : undefined,
    likes:(p.likers||[]).length, liked: !!me && (p.likers||[]).includes(me), rx:rxSum(p), mrx: me ? (p.rx?.[me] || null) : null,
    ok: vals.filter(x=>x==="ok").length, ko: vals.filter(x=>x==="ko").length, my: me ? (v[me] || null) : null,
    cm: (p.cm||[]).map(c => ({id:c.id, uid:c.uid, name:c.name, pk:c.pk, lv:c.lv, text:c.text, card:c.card, t:c.t, re:c.re, reName:c.reName,
      img: c.img ? base + "/feed/img/" + p.id + "-" + c.id : undefined,
      likes:(c.likers||[]).length, liked: !!me && (c.likers||[]).includes(me), rx:rxSum(c), mrx: me ? (c.rx?.[me] || null) : null})),
    att:p.att, city:p.city, media: p.media?.length ? p.media : undefined,
    pv: p.att?.opts ? p.att.opts.map((_, i) => Object.values(p.pv||{}).filter(x => x === i).length) : undefined,
    mpv: me && p.pv && p.pv[me] != null ? p.pv[me] : null};
}
/* ---- notifications sur les téléphones : envoyées par le guetteur (liaison de service PUSH, clé INT_KEY) ---- */
function notif(env, path, body){
  if(!env.PUSH || !env.INT_KEY) return;
  const p = env.PUSH.fetch("https://guetteur/push/int/" + path, {method:"POST", headers:{"content-type":"application/json", "x-int":env.INT_KEY}, body:JSON.stringify(body)}).catch(()=>{});
  env.__ctx ? env.__ctx.waitUntil(p) : null;
}
const TAG_TXT = {talk:"💬 Discussion", re:"🔔 Réassort", new:"✨ Nouveauté", trade:"⇄ Échange", card:"🃏 Ma carte", col:"📚 Ma collec", open:"🎁 Ouverture", want:"🔍 Je cherche", sell:"💰 Je vends", poll:"📊 Sondage"};
/* ---- messages privés ---- */
const DM_MAX = 400, DM_PER_HOUR = 120;
const dmKey = (a, b) => "dm:" + [a, b].sort().join(":");
const inboxOf = async (env, id) => (await env.FEED.get("inbox:" + id, "json")) || [];
/* Présence « en ligne » : "pr:ID" = {t: dernière activité, hide}. Écrite au plus toutes les 15 min par profil
   (l'offre gratuite limite les écritures KV à ~1 000/jour) ; entre deux écritures, l'activité est gardée en mémoire de l'isolat. */
const PRES = new Map(), ONLINE_MS = 3 * 60e3, PRES_WRITE = 15 * 60e3, ONLINE_KV = PRES_WRITE + 60e3;
const presGet = async (env, u) => { try{ return (await env.FEED.get("pr:" + u, "json")) || {t:0}; }catch(e){ return {t:0}; } };
async function touch(env, me){
  const now = Date.now(), w = PRES_W.get(me) || 0; PRES.set(me, now); if(now - w < PRES_WRITE) return;
  PRES_W.set(me, now); const pr = await presGet(env, me); if(now - (pr.t || 0) < PRES_WRITE) return;
  pr.t = now; await env.FEED.put("pr:" + me, JSON.stringify(pr));
}
const PRES_W = new Map();
// en mémoire (précis) si cet isolat a vu passer la personne, sinon la dernière écriture KV (à 15 min près)
const presOf = (pr, u) => { if(pr?.hide) return {on:null, last:null}; const m = u ? PRES.get(u) || 0 : 0, t = Math.max(pr?.t || 0, m); if(!t) return {on:null, last:null};
  return {on: m && m >= (pr?.t || 0) ? Date.now() - m < ONLINE_MS : Date.now() - t < ONLINE_KV, last: t}; };
async function dm(env, me, act, b, base){
  if(act === "list"){ const l = (await inboxOf(env, me)).sort((x, y) => y.t - x.t);
    await Promise.all(l.slice(0, 40).map(async t => Object.assign(t, presOf(await presGet(env, t.with), t.with))));
    return json({threads: l, hide: !!(await presGet(env, me)).hide}); }
  const other = clean(b.with ?? b.to, 64); if(!/^[\w-]{6,64}$/.test(other) || other === me) return err("Destinataire invalide");
  if(act === "thread"){
    const k = dmKey(me, other), l = (await env.FEED.get(k, "json")) || [];
    const ib = await inboxOf(env, me), e = ib.find(x => x.with === other); if(e && e.unread){ e.unread = 0; await env.FEED.put("inbox:" + me, JSON.stringify(ib)); }
    // accusés de lecture : "dms:CLÉ" = {id: dernière lecture}. On n'écrit que s'il y a du nouveau de l'autre côté.
    const sk = "dms:" + k, seen = (await env.FEED.get(sk, "json")) || {}, now = Date.now();
    const lastIn = l.reduce((t, m) => m.from === other && m.t > t ? m.t : t, 0);
    if(lastIn && !(seen[me] >= lastIn)){
      seen[me] = now; await env.FEED.put(sk, JSON.stringify(seen));
      // la conversation de l'autre affiche « Vu » sans ouvrir le fil
      const ob = await inboxOf(env, other), oe = ob.find(x => x.with === me); if(oe){ oe.seenT = now; await env.FEED.put("inbox:" + other, JSON.stringify(ob)); }
    }
    return json({msgs: l.slice(-200), seen: seen[other] || 0, ...presOf(await presGet(env, other), other)});
  }
  if(act === "react"){
    const k = dmKey(me, other), l = (await env.FEED.get(k, "json")) || [], m = l.find(x => x.id === b.m);
    if(!m) return err("Message introuvable", 404);
    rxSet(m, me, b.e); await env.FEED.put(k, JSON.stringify(l));
    if(m.from !== me && m.rx?.[me]) notif(env, "send", {kind:"dm", to:m.from, tag:"dm-" + me, title:`${m.rx[me]} ${clean(b.name, 24) || "Un Hunter"} a réagi`, body:(m.text || "🃏 " + (m.card?.name || "Carte")).slice(0, 120), url:`app:?msg=${encodeURIComponent(me)}`});
    return json({msg: m});
  }
  if(act === "send"){
    const text = clean(b.text, 1000), c = card(b.card), media = mediaOf(b.media, base); if(!text && !c && !media.length) return err("Message vide");
    const now = Date.now(), rk = "dmr:" + me, r = (await env.FEED.get(rk, "json")) || {h:0, n:0};
    if(now - r.h > 36e5){ r.h = now; r.n = 0; } if(++r.n > DM_PER_HOUR) return err("Trop de messages : réessaie dans un moment", 429);
    await env.FEED.put(rk, JSON.stringify(r));
    const m = {id: now.toString(36) + Math.random().toString(36).slice(2, 6), from:me, text, card:c, media: media.length ? media : undefined, t:now};
    const k = dmKey(me, other), l = (await env.FEED.get(k, "json")) || []; l.push(m); await env.FEED.put(k, JSON.stringify(l.slice(-DM_MAX)));
    const last = text || (c ? "🃏 " + c.name : media.length ? "📷 Photo" : "🃏 Carte");
    const upd = async (owner, w, name, pk, unread) => { const ib = await inboxOf(env, owner); let e = ib.find(x => x.with === w);
      if(!e){ e = {with:w, unread:0}; ib.push(e); } if(name) e.name = clean(name, 24); if(pk) e.pk = clean(pk, 40); e.last = last.slice(0, 120); e.t = now; e.unread = unread ? (e.unread||0) + 1 : 0; e.mine = !unread;
      await env.FEED.put("inbox:" + owner, JSON.stringify(ib.sort((x, y) => y.t - x.t).slice(0, 200))); };
    await upd(me, other, b.toName, b.toPk, false);
    await upd(other, me, b.name, b.pk, true);
    notif(env, "send", {kind:"dm", to:other, tag:"dm-" + me, title:`💬 ${clean(b.name, 24) || "Un Hunter"}`, body:last.slice(0, 200), url:`app:?msg=${encodeURIComponent(me)}`});
    return json({msg: m});
  }
  return err("action inconnue", 404);
}
/* Échanges automatiques : chaque Hunter qui l'active publie ses doubles (give) et sa liste de souhaits (want).
   KV "tw:ID" = {name,pk,lv,give[],want[],t} ; "tw:index" = la liste des ID participants. */
async function trade(env, me, act, b){
  const idxGet = async () => { try{ return JSON.parse(await env.FEED.get("tw:index") || "[]"); }catch(e){ return []; } };
  const twGet = async u => { try{ return JSON.parse(await env.FEED.get("tw:" + u) || "null"); }catch(e){ return null; } };
  if(act === "sync"){
    const idx = await idxGet();
    if(!b.on){ await env.FEED.delete("tw:" + me); if(idx.includes(me)) await env.FEED.put("tw:index", JSON.stringify(idx.filter(x => x !== me))); return json({ok:true, on:false}); }
    const cl = (l, n) => (Array.isArray(l) ? l : []).slice(0, n).map(card).filter(c => c && c.id);
    const o = {name:clean(b.name, 24) || "Hunter", pk:clean(b.pk, 40), lv:num(b.lv, 999) || 1, give:cl(b.give, 400), want:cl(b.want, 300), t:Date.now()};
    await env.FEED.put("tw:" + me, JSON.stringify(o));
    if(!idx.includes(me)){ idx.push(me); await env.FEED.put("tw:index", JSON.stringify(idx.slice(-3000))); }
    return json({ok:true, on:true});
  }
  if(act === "match"){
    const mine = await twGet(me); if(!mine) return json({matches:[], off:true});
    const want = new Set(mine.want.map(c => c.id)), give = new Set(mine.give.map(c => c.id));
    const ids = (await idxGet()).filter(x => x !== me).slice(-400), now = Date.now(), out = [];
    const all = await Promise.all(ids.map(async u => [u, await twGet(u)]));
    for(const [u, o] of all){
      if(!o || now - o.t > 60 * 864e5) continue;
      const g = o.give.filter(c => want.has(c.id)), w = o.want.filter(c => give.has(c.id));
      if(g.length || w.length) out.push({uid:u, name:o.name, pk:o.pk, lv:o.lv, give:g.slice(0, 24), want:w.slice(0, 24), t:o.t});
    }
    const both = m => m.give.length && m.want.length ? 1 : 0;
    out.sort((x, y) => both(y) - both(x) || (y.give.length + y.want.length) - (x.give.length + x.want.length) || y.t - x.t);
    return json({matches:out.slice(0, 40), n:ids.length});
  }
  if(act === "get"){ const o = await twGet(clean(b.uid, 64)); return json(o ? {name:o.name, want:o.want, give:o.give, t:o.t} : {want:[], give:[], off:true}); }
  return err("action inconnue", 404);
}
async function backup(req, env, hid){
  if(!/^[0-9a-f]{64}$/.test(hid)) return err("code de sauvegarde invalide");
  const k = "bk:" + hid;
  if(req.method === "GET"){
    const d = await env.FEED.get(k);
    return d ? new Response(d, {headers:{"content-type":"application/json; charset=utf-8", "cache-control":"no-store", ...CORS}}) : err("Aucune sauvegarde pour ce code", 404);
  }
  if(req.method !== "POST") return err("route inconnue", 404);
  const t = await req.text(); if(t.length > 8e6) return err("sauvegarde trop lourde (8 Mo max)", 413);
  let b; try{ b = JSON.parse(t); }catch(e){ return err("requête illisible"); }
  if(typeof b.d !== "string" || typeof b.iv !== "string" || b.d.length < 16) return err("sauvegarde illisible");
  const n = Math.max(0, Math.round(+b.n || 0)), old = await env.FEED.getWithMetadata(k);
  const om = old?.metadata || null;
  // garde-fou : un téléphone presque vide n'écrase pas une grosse collection sans le demander
  if(!b.force && om && om.n >= 20 && n < om.n * 0.5) return json({error:"moins de cartes que la sauvegarde en ligne", shrink:true, n:om.n, t:om.t}, 409);
  const now = Date.now(), v = JSON.stringify({d:b.d, iv:b.iv, z:!!b.z, n, t:now, app:clean(b.app, 12)});
  await env.FEED.put(k, v, {metadata:{n, t:now}});
  return json({ok:true, t:now, n});
}
export default {
  async fetch(req, env, ctx){
    const u = new URL(req.url), base = u.origin; env.__ctx = ctx;
    if(req.method === "OPTIONS") return new Response(null, {headers:CORS});
    if(!env.FEED) return err("Liaison KV « FEED » manquante sur le Worker", 500);
    const path = u.pathname.replace(/\/+$/, "") || "/";
    try{
      if(req.method === "GET" && (path === "/feed" || path === "/")){
        const f = u.searchParams.get("f") || "all", me = clean(u.searchParams.get("id"), 64);
        let l = (await load(env)).filter(p => (p.reports||[]).length < HIDE_AT && (f === "all" || p.tag === f));
        if(u.searchParams.get("peek")) l = l.slice(0, 1);
        return json({posts: l.slice(0, 150).map(p => view(p, me, base))});
      }
      if(req.method === "GET" && path.startsWith("/feed/img/")){
        const d = await env.FEED.get("img:" + path.slice(10));
        if(!d) return new Response("introuvable", {status:404, headers:CORS});
        const m = d.match(/^data:(image\/[\w+.-]+);base64,(.+)$/); if(!m) return new Response("illisible", {status:500, headers:CORS});
        const bin = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
        return new Response(bin, {headers:{"content-type":m[1], "cache-control":"public, max-age=31536000, immutable", ...CORS}});
      }
      // sauvegarde du téléphone, chiffrée sur le téléphone : le serveur ne garde qu'un bloc illisible,
      // rangé sous l'empreinte du code de sauvegarde (le code lui-même ne quitte jamais le téléphone)
      if(path.startsWith("/feed/bk/")) return await backup(req, env, path.slice(9));
      if(req.method === "GET" && path.startsWith("/feed/m/")){
        const k = path.slice(8); if(!/^[\w-]{6,60}$/.test(k)) return new Response("introuvable", {status:404, headers:CORS});
        const r = await env.FEED.getWithMetadata("m:" + k, "arrayBuffer"); if(!r.value) return new Response("introuvable", {status:404, headers:CORS});
        return new Response(r.value, {headers:{"content-type": r.metadata?.ct || "application/octet-stream", "cache-control":"public, max-age=31536000, immutable", ...CORS}});
      }
      if(req.method === "POST" && path === "/feed/up"){
        const me = await auth(env, u.searchParams.get("id"), u.searchParams.get("key"));
        const ct = String(req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(), kind = ct.split("/")[0];
        if(!/^(image\/(jpeg|png|webp|heic|heif)|video\/(mp4|quicktime|webm))$/.test(ct)) return err("Photo ou vidéo seulement");
        const len = +req.headers.get("content-length") || 0; if(len > MEDIA_MAX[kind]) return err(kind === "video" ? "Vidéo trop lourde : 20 Mo au plus (filme 15 à 20 secondes)" : "Photo trop lourde", 413);
        const now = Date.now(), rk = "upr:" + me, r = (await env.FEED.get(rk, "json")) || {h:0, n:0};
        if(now - r.h > 36e5){ r.h = now; r.n = 0; } if(++r.n > UP_PER_HOUR) return err("Trop d'envois : réessaie dans un moment", 429);
        const buf = await req.arrayBuffer(); if(!buf.byteLength || buf.byteLength > MEDIA_MAX[kind]) return err("Fichier vide ou trop lourd", 413);
        await env.FEED.put(rk, JSON.stringify(r));
        const k = (kind === "video" ? "v" : "i") + now.toString(36) + Math.random().toString(36).slice(2, 10);
        await env.FEED.put("m:" + k, buf, {expirationTtl: 365 * 864e2, metadata:{ct, by:me, t:now}});
        return json({url: base + "/feed/m/" + k});
      }
      if(req.method !== "POST" || !path.startsWith("/feed/")) return err("route inconnue", 404);
      const b = await req.json().catch(()=>null); if(!b) return err("requête illisible");
      const me = await auth(env, b.id, b.key), act = path.slice(6);
      if(act === "presence"){ const pr = await presGet(env, me); pr.hide = !!b.hide; pr.t = Date.now(); PRES.set(me, pr.t); await env.FEED.put("pr:" + me, JSON.stringify(pr)); return json({ok:true, hide:pr.hide}); }
      await touch(env, me);
      if(act.startsWith("dm/")) return await dm(env, me, act.slice(3), b, base);
      if(act.startsWith("trade/")) return await trade(env, me, act.slice(6), b);
      // relie l'abonnement aux notifications de ce téléphone à ce profil (pour recevoir ses messages privés)
      if(act === "pushlink"){ if(!/^https:\/\/[^\s]{10,1000}$/.test(String(b.endpoint || ""))) return err("Abonnement invalide");
        if(!env.PUSH || !env.INT_KEY) return err("Notifications indisponibles", 503);
        const r = await env.PUSH.fetch("https://guetteur/push/int/link", {method:"POST", headers:{"content-type":"application/json", "x-int":env.INT_KEY}, body:JSON.stringify({uid:me, endpoint:b.endpoint})}).then(r=>r.json()).catch(()=>({}));
        return json({ok: !!r.ok}); }
      let l = await load(env);
      if(act === "post"){
        const now = Date.now();
        if(l.filter(p => p.uid === me && now - p.t < 36e5).length >= PER_HOUR) return err("Trop de publications : réessaie dans un moment", 429);
        const text = clean(b.text, 500), img = typeof b.img === "string" && b.img.startsWith("data:image/") && b.img.length < 900000 ? b.img : null;
        const tag = TAGS.includes(b.tag) ? b.tag : "talk", att = attOf(tag, b.att);
        if(["trade","card","col","want","sell","poll"].includes(tag) && !att) return err("Il manque la carte ou les options de ta publication");
        if(text.length < 3 && !img && !att && !mediaOf(b.media, base).length) return err("Publication vide");
        const p = {id: now.toString(36) + Math.random().toString(36).slice(2, 7), uid:me, name:clean(b.name, 24) || "Dresseur",
          pk:clean(b.pk, 40) || undefined, lv:Math.max(1, Math.min(999, b.lv|0)), tag, text, att, city:clean(b.city, 40) || undefined,
          shop: tag === "re" ? clean(b.shop, 60) || undefined : undefined,
          price: tag === "re" && isFinite(+b.price) && b.price != null ? Math.round(+b.price * 100) / 100 : undefined,
          t:now, likers:[], votes:{}, reports:[], img: !!img, media: mediaOf(b.media, base)};
        if(!p.media.length) delete p.media;
        if(img) await env.FEED.put("img:" + p.id, img);
        l.unshift(p);
        for(const x of l.slice(MAX_POSTS)) if(x.img) await env.FEED.delete("img:" + x.id);
        await save(env, l);
        const what = p.att?.card?.name || p.att?.give?.name || p.att?.prod || (p.tag === "re" && p.shop ? p.shop : "");
        notif(env, "send", {kind:"post", except:me, tag:"post-" + p.id, title:`${TAG_TXT[tag] || "Fil"} · ${p.name}`, body:(text || what || "Nouvelle publication sur le Fil").slice(0, 200), url:`app:?post=${p.id}`});
        return json({post: view(p, me, base)});
      }
      const p = l.find(x => x.id === b.post); if(!p) return err("Ce post n'existe plus", 404);
      if(act === "like"){ p.likers ||= []; const i = p.likers.indexOf(me); i < 0 ? p.likers.push(me) : p.likers.splice(i, 1); }
      else if(act === "vote"){ if(p.tag !== "re") return err("Vote réservé aux réassorts"); const v = b.v === "ko" ? "ko" : "ok"; p.votes ||= {}; p.votes[me] === v ? delete p.votes[me] : p.votes[me] = v; }
      else if(act === "del"){ if(p.uid !== me) return err("Ce n'est pas ton post", 403); l = l.filter(x => x !== p); if(p.img) await env.FEED.delete("img:" + p.id); for(const c of (p.cm||[])) if(c.img) await env.FEED.delete("img:" + p.id + "-" + c.id); await save(env, l); return json({ok:true}); }
      else if(act === "comment"){
        const text = clean(b.text, 300), cimg = typeof b.img === "string" && b.img.startsWith("data:image/") && b.img.length < 700000 ? b.img : null;
        if(!text && !b.card && !cimg) return err("Commentaire vide");
        const now = Date.now(); let n = 0; for(const x of l) for(const c of (x.cm||[])) if(c.uid === me && now - c.t < 36e5) n++;
        if(n >= CM_PER_HOUR) return err("Trop de commentaires : réessaie dans un moment", 429);
        p.cm ||= []; if(p.cm.length >= MAX_CM) return err("Ce post a trop de commentaires");
        const to = b.re ? p.cm.find(x => x.id === b.re) : null, who = clean(b.name, 24) || "Hunter";
        const cid = now.toString(36) + Math.random().toString(36).slice(2, 6);
        if(cimg) await env.FEED.put("img:" + p.id + "-" + cid, cimg);
        p.cm.push({id: cid, uid:me, name:who, pk:clean(b.pk, 40) || undefined, lv:Math.max(1, Math.min(999, b.lv|0)), text, card:card(b.card), t:now,
          re: to ? to.id : undefined, reName: to ? to.name : undefined, img: cimg ? true : undefined});
        // notifications : la personne à qui on répond, et l'auteur du post
        const body = (text || (cimg ? "📷 Photo" : "🃏 " + (card(b.card)?.name || "Carte"))).slice(0, 200);
        if(to && to.uid !== me) notif(env, "send", {kind:"to", to:to.uid, tag:"cm-" + p.id, title:`↩️ ${who} t'a répondu`, body, url:`app:?post=${p.id}&cm=1`});
        if(p.uid !== me && p.uid !== to?.uid) notif(env, "send", {kind:"to", to:p.uid, tag:"cm-" + p.id, title:`💬 ${who} a commenté ton post`, body, url:`app:?post=${p.id}&cm=1`});
      }
      else if(act === "react") rxSet(p, me, b.e);
      else if(act === "cmreact"){ const c = (p.cm||[]).find(x => x.id === b.c); if(!c) return err("Commentaire introuvable", 404); rxSet(c, me, b.e); }
      else if(act === "cmlike"){ const c = (p.cm||[]).find(x => x.id === b.c); if(!c) return err("Commentaire introuvable", 404); c.likers ||= []; const i = c.likers.indexOf(me); i < 0 ? c.likers.push(me) : c.likers.splice(i, 1); }
      else if(act === "uncomment"){ const c = (p.cm||[]).find(x => x.id === b.c); if(!c) return err("Commentaire introuvable", 404); if(c.uid !== me && p.uid !== me) return err("Ce n'est pas ton commentaire", 403); p.cm = p.cm.filter(x => x !== c); if(c.img) await env.FEED.delete("img:" + p.id + "-" + c.id); }
      else if(act === "pvote"){ const n = p.att?.opts?.length || 0, o = b.o|0; if(!n || o < 0 || o >= n) return err("Option inconnue"); p.pv ||= {}; p.pv[me] === o ? delete p.pv[me] : p.pv[me] = o; }
      else if(act === "report"){ p.reports ||= []; if(!p.reports.includes(me)) p.reports.push(me); await save(env, l); return json({ok:true}); }
      else return err("action inconnue", 404);
      await save(env, l);
      return json({post: view(p, me, base)});
    }catch(e){ return err(e.message || "erreur serveur", 400); }
  }
};
