/* JMComic 工具箱封面缓存 Service Worker：缓存跨域封面图，2 天后自动清理 */
'use strict';

var COVER_CACHE = 'jm-cover-cache-v1';
var META_CACHE = 'jm-cover-meta-v1';
var COVER_TTL = 2 * 24 * 60 * 60 * 1000; /* 封面缓存有效期：2 天 */
var META_PREFIX = 'https://jm-cover-meta.local/?u=';
var LAST_CLEAN_KEY = 'https://jm-cover-meta.local/__last_cleanup';
var COVER_RE = /\/media\/albums\/[^/]+\.(?:jpe?g|png|webp)(?:\?|$)/i;

function isCoverUrl(url){ return COVER_RE.test(String(url || '')); }
function metaKey(url){ return META_PREFIX + encodeURIComponent(String(url)); }

/* 读取封面缓存时间戳；过期则同时删除图片缓存和元数据 */
async function matchFreshCover(url){
  var metaCache = await caches.open(META_CACHE);
  var coverCache = await caches.open(COVER_CACHE);
  var metaRes = await metaCache.match(metaKey(url));
  if(!metaRes){ return null; }
  var ts = 0;
  try { ts = parseInt(await metaRes.text(), 10) || 0; } catch(e){}
  if(!ts || Date.now() - ts > COVER_TTL){
    await coverCache.delete(url);
    await metaCache.delete(metaKey(url));
    return null;
  }
  return await coverCache.match(url);
}

/* 保存封面响应（允许 opaque 跨域响应），并记录下载时间 */
async function putCover(url, response){
  var metaCache = await caches.open(META_CACHE);
  var coverCache = await caches.open(COVER_CACHE);
  await coverCache.put(url, response);
  await metaCache.put(metaKey(url), new Response(String(Date.now()), { headers: { 'Content-Type': 'text/plain' } }));
}

async function ensureCoverCached(url, force){
  if(!isCoverUrl(url)) return false;
  if(!force){
    var hit = await matchFreshCover(url);
    if(hit) return true;
  }
  try {
    var resp = await fetch(url, { mode: 'no-cors', credentials: 'omit' });
    if(resp && (resp.ok || resp.type === 'opaque')){
      await putCover(url, resp.clone());
      return true;
    }
  } catch(e){}
  return false;
}

/* 清理超过 2 天的封面缓存，并移除没有时间戳记录的孤立缓存 */
async function cleanupCoverCache(){
  var metaCache = await caches.open(META_CACHE);
  var coverCache = await caches.open(COVER_CACHE);
  var now = Date.now();
  var metaKeys = await metaCache.keys();
  for(var i = 0; i < metaKeys.length; i++){
    var req = metaKeys[i];
    if(req.url === LAST_CLEAN_KEY) continue;
    var ts = 0, url = '';
    try {
      var r = await metaCache.match(req);
      ts = parseInt(await r.text(), 10) || 0;
    } catch(e){}
    try { url = decodeURIComponent(req.url.slice(META_PREFIX.length)); } catch(e){ url = ''; }
    if(!url || !ts || now - ts > COVER_TTL){
      if(url) await coverCache.delete(url);
      await metaCache.delete(req);
    }
  }
  var coverKeys = await coverCache.keys();
  for(var j = 0; j < coverKeys.length; j++){
    var ck = coverKeys[j];
    if(!(await metaCache.match(metaKey(ck.url)))) await coverCache.delete(ck);
  }
  await metaCache.put(LAST_CLEAN_KEY, new Response(String(now), { headers: { 'Content-Type': 'text/plain' } }));
}

self.addEventListener('install', function(){
  self.skipWaiting();
});

self.addEventListener('activate', function(event){
  event.waitUntil((async function(){
    await cleanupCoverCache();
    await self.clients.claim();
  })());
});

/* 拦截封面请求：命中 2 天内缓存直接返回；未命中只透传，仅收到 CACHE_COVER 的胜出封面写入缓存 */
self.addEventListener('fetch', function(event){
  var req = event.request;
  if(req.method !== 'GET' || !isCoverUrl(req.url)) return;
  event.respondWith((async function(){
    try {
      var hit = await matchFreshCover(req.url);
      if(hit) return hit;
    } catch(e){}
    try {
      return await fetch(req);
    } catch(e){
      return Response.error();
    }
  })());
});

self.addEventListener('message', function(event){
  var data = event.data || {};
  if(data.type === 'CLEAN_COVER_CACHE'){
    event.waitUntil(cleanupCoverCache());
  } else if(data.type === 'CACHE_COVER' && data.url){
    var replyPort = event.ports && event.ports[0];
    event.waitUntil(ensureCoverCached(data.url, false).then(function(ok){
      try { if(replyPort) replyPort.postMessage(ok ? 'ok' : 'fail'); } catch(e){}
      return ok;
    }));
  }
});