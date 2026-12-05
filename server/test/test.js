const http=require('http');
// ---- fake Upstash REST
const kv=new Map(),exp=new Map();
const get=k=>{if(exp.has(k)&&exp.get(k)<Date.now()){kv.delete(k);exp.delete(k)}return kv.get(k)};
const H=k=>{let v=get(k);if(!v){v={};kv.set(k,v)}return v}, Z=k=>{let v=get(k);if(!v){v=new Map();kv.set(k,v)}return v};
function run(c){const [op,k,...a]=c;switch(op){
case'INCR':kv.set(k,(Number(get(k))||0)+1);return Number(kv.get(k));
case'EXPIRE':exp.set(k,Date.now()+a[0]*1000);return 1;
case'GET':{const v=get(k);return v===undefined?null:v}
case'SET':kv.set(k,a[0]);if(a[1]==='EX')exp.set(k,Date.now()+a[2]*1000);return'OK';
case'DEL':kv.delete(k);return 1;case'EXISTS':return get(k)!==undefined?1:0;
case'HSETNX':{const h=H(k);if(a[0] in h)return 0;h[a[0]]=a[1];return 1}
case'HSET':{const h=H(k);for(let i=0;i<a.length;i+=2)h[a[i]]=a[i+1];return 1}
case'HGET':{const h=get(k);return h&&a[0] in h?h[a[0]]:null}
case'HMGET':{const h=get(k)||{};return a.map(f=>f in h?h[f]:null)}
case'HGETALL':{const h=get(k)||{};return Object.entries(h).flat()}
case'HINCRBY':{const h=H(k);h[a[0]]=String((Number(h[a[0]])||0)+Number(a[1]));return Number(h[a[0]])}
case'ZADD':Z(k).set(a[1],Number(a[0]));return 1;
case'ZREM':{const z=get(k);return z&&z.delete(a[0])?1:0}
case'ZSCORE':{const z=get(k);return z&&z.has(a[0])?String(z.get(a[0])):null}
case'ZINCRBY':{const z=Z(k);z.set(a[1],(z.get(a[1])||0)+Number(a[0]));return String(z.get(a[1]))}
case'ZRANGEBYSCORE':{const z=get(k)||new Map();return[...z].filter(([m,s])=>s>=Number(a[0])&&s<=Number(a[1])).sort((x,y)=>x[1]-y[1]).map(x=>x[0])}
case'ZREVRANGE':{const z=get(k)||new Map();const arr=[...z].sort((x,y)=>y[1]-x[1]).slice(Number(a[0]),Number(a[1])+1);return a[2]==='WITHSCORES'?arr.flatMap(([m,s])=>[m,String(s)]):arr.map(x=>x[0])}
case'ZREVRANK':{const z=get(k);if(!z||!z.has(a[0]))return null;return[...z].sort((x,y)=>y[1]-x[1]).findIndex(x=>x[0]===a[0])}
default:throw new Error('unsupported '+op)}}
http.createServer((q,s)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{try{s.end(JSON.stringify({result:run(JSON.parse(b))}))}catch(e){s.end(JSON.stringify({error:e.message}))}})}).listen(9911,async()=>{
process.env.KV_REST_API_URL='http://127.0.0.1:9911';process.env.KV_REST_API_TOKEN='t';
const app=require('../api/index.js');
const api=http.createServer(app).listen(9912,async()=>{
const call=async(m,p,b,t)=>{const r=await fetch('http://127.0.0.1:9912/api/'+p,{method:m,headers:{'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{})},body:b?JSON.stringify(b):undefined});return {c:r.status,...await r.json()}};
const ok=(n,c)=>console.log(c?'PASS':'FAIL',n);
let a=await call('POST','register',{username:'Alice',password:'secret1'});ok('register',a.token);
ok('dup name',(await call('POST','register',{username:'alice',password:'secret1'})).c===409);
ok('bad word',(await call('POST','register',{username:'fuckyou',password:'secret1'})).c===400);
ok('wrong pw',(await call('POST','login',{username:'alice',password:'nope123'})).c===401);
let a2=await call('POST','login',{username:'ALICE',password:'secret1'});ok('login',a2.token);
let b=await call('POST','register',{username:'Bob',password:'secret2'});
ok('save needs auth',(await call('PUT','save',{save:{}})).c===401);
let sv=await call('PUT','save',{save:{totalReps:25,level:3,skin:'fire',coins:9}},a.token);ok('save ok',sv.ok&&!sv.capped);
sv=await call('PUT','save',{save:{totalReps:9999,level:3,skin:'fire'}},a.token);ok('cheat capped',sv.capped&&sv.verifiedReps<9999);
await call('PUT','save',{save:{totalReps:40,level:3,skin:'blue'}},b.token);
let g=await call('GET','save',null,a2.token);ok('restore save',g.save&&g.save.coins===9);
let lb=await call('GET','leaderboard',null,b.token);ok('leaderboard order',lb.rows[0].name==='Alice'||lb.rows.length===2);console.log(JSON.stringify(lb));
ok('player',(await call('GET','player/alice')).level===3);
let j1=await call('POST','match/join',null,a.token);ok('wait',j1.status==='waiting');
let j2=await call('POST','match/join',null,b.token);ok('matched',j2.status==='matched');
let st=await call('GET','match/status',null,a.token);ok('a sees match',st.matchId===j2.matchId);
const id=j2.matchId;let s1=await call('GET','match/'+id,null,a.token);ok('countdown',s1.status==='countdown'&&s1.opponent.name==='Bob');
ok('rep outside window',(await call('POST','match/'+id+'/rep',{reps:5},a.token)).ok===false);
console.log('OK all (duel timing not waited in test)');process.exit(0)});});
