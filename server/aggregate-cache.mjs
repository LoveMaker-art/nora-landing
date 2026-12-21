const inFlight=new WeakMap();
const quotaKey='https://noratavern.com/__nora_cache/d1-read-limit-v1';
const tavernRevKey='https://noratavern.com/__nora_cache/tavern-internal-rev-v1';
const whalenestRevKey='https://noratavern.com/__nora_cache/whalenest-internal-rev-v1';
const DAY=86400000;
const quotaError=error=>/D1.*daily row read limit|exceeded.*daily.*row.*read/i.test(String(error?.message||''));
function client(response,state){
 if(response.headers.get('X-Nora-Cache')==='stale')state='stale';
 const headers=new Headers(response.headers);headers.set('Cache-Control','no-store');headers.set('X-Nora-Cache',state);
 return new Response(response.body,{status:response.status,headers});
}
async function lastResult(cache,key,limited){
 const saved=await match(cache,key)||(key.includes('/aggregate-last-v2/')?await match(cache,key.replace('/aggregate-last-v2/','/aggregate-last-v1/')):null);if(!saved?.ok)return limited;
 try{
  const body=await saved.json(),error=await limited.clone().json();
  return Response.json({...body,stale:{reason:error.error,retry_at:error.retry_at}},
   {headers:{'Cache-Control':'no-store','X-Nora-Cache':'stale'}});
 }catch{return limited;}
}
async function match(cache,key){try{return await cache?.match(key);}catch{return null;}}
async function put(cache,key,response,ttl){
 if(!cache)return;
 const headers=new Headers(response.headers);headers.set('Cache-Control','public, max-age='+ttl);
 try{await cache.put(key,new Response(response.clone().body,{status:response.status,headers}));}catch{console.warn('Aggregate cache write unavailable.');}
}

export async function bumpTavernCacheRevision({cache=globalThis.caches?.default,rev=String(Date.now())}={}){
 await put(cache,tavernRevKey,Response.json({rev}),30*86400);
}

export async function bumpWhalenestCacheRevision({cache=globalThis.caches?.default,rev=String(Date.now())}={}){
 await put(cache,whalenestRevKey,Response.json({rev}),30*86400);
}

// Call only after authentication, and only for aggregate statistics, not raw logs.
export async function aggregateRead(request,load,{cache=globalThis.caches?.default,ttl=1800}={}){
 const url=new URL(request.url);
 if(url.pathname==='/api/tavern/stats'){
  const revSaved=await match(cache,tavernRevKey);
  if(revSaved?.ok){try{const {rev}=await revSaved.json();if(rev)url.searchParams.set('__rev',String(rev));}catch{}}
 }else if(url.pathname==='/api/whalenest/stats'){
  const revSaved=await match(cache,whalenestRevKey);
  if(revSaved?.ok){try{const {rev}=await revSaved.json();if(rev)url.searchParams.set('__rev',String(rev));}catch{}}
 }
 url.searchParams.sort();
 // Schema rollouts refresh only the affected aggregates, not the installation funnel.
 const version=url.pathname==='/api/stats'||url.pathname==='/api/tavern/stats'||url.pathname==='/api/whalenest/stats'||url.pathname==='/api/launcher/stats'&&url.searchParams.get('view')==='problems'?'v2':'v1';
 url.pathname='/__nora_cache/aggregate-'+version+url.pathname;
 const key=url.href,lastKey=key.replace('/aggregate-'+version,'/aggregate-last-'+version),saved=await match(cache,key);
 if(saved?.ok){await put(cache,lastKey,saved,7*86400);return client(saved,'hit');}
 const limited=await match(cache,quotaKey);
 if(limited)return client(await lastResult(cache,lastKey,limited),'quota');
 let pending=cache&&inFlight.get(cache);
 if(cache&&!pending){pending=new Map();inFlight.set(cache,pending);}
 if(pending?.has(key))return client((await pending.get(key)).clone(),'coalesced');
 const job=(async()=>{
  try{
   const response=await load();
   if(response.ok){await put(cache,key,response,ttl);await put(cache,lastKey,response,7*86400);}
   return response;
  }catch(error){
   if(!quotaError(error))throw error;
   const now=Date.now(),reset=(Math.floor(now/DAY)+1)*DAY,seconds=Math.ceil((reset-now)/1000);
   const response=Response.json({error:'daily_read_limit',retry_at:new Date(reset).toISOString()},
    {status:503,headers:{'Cache-Control':'no-store','Retry-After':String(seconds)}});
   console.warn('D1 daily read quota exhausted; statistics paused until UTC midnight.');
   await put(cache,quotaKey,response,seconds);
   return await lastResult(cache,lastKey,response);
  }
 })();
 pending?.set(key,job);
 try{return client((await job).clone(),'miss');}finally{pending?.delete(key);}
}
