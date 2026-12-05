// RepQuest online server: accounts, cloud saves, leaderboard, live duels.
const crypto = require('crypto');
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOK_ = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

async function r(...cmd){
  const res = await fetch(URL_, {method:'POST', headers:{Authorization:'Bearer '+TOK_}, body:JSON.stringify(cmd.map(x=>String(x)))});
  const j = await res.json(); if (j.error) throw new Error(j.error); return j.result;
}
const now = () => Date.now();
const MAX_REPS_PER_SEC = 2.2;       // faster than any real push-up pace
const DUEL_MS = 30000, START_DELAY = 5000;
const BAD = ['fuck','shit','bitch','nigg','cunt','dick','porn','sex','nazi','rape','fag'];

function cors(res){
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT,OPTIONS');
}
function out(res, code, obj){ res.statusCode = code; res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(obj)); }
async function body(req){
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks=[]; for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString()||'{}'); } catch(e){ return {}; }
}
const scrypt = (pw, salt) => new Promise((ok,no)=>crypto.scrypt(pw, salt, 32, {N:16384}, (e,k)=>e?no(e):ok(k.toString('hex'))));
const lc = s => String(s).toLowerCase();
const validName = n => /^[A-Za-z0-9_]{3,16}$/.test(n) && !BAD.some(b=>lc(n).includes(b));

async function limit(key, max, secs){
  const n = Number(await r('INCR','rl:'+key)); if (n===1) await r('EXPIRE','rl:'+key, secs); return n<=max;
}
async function auth(req){
  const h = req.headers.authorization||''; const t = h.startsWith('Bearer ')?h.slice(7):''; if (!/^[a-f0-9]{64}$/.test(t)) return null;
  const u = await r('GET','tok:'+t); return u||null;   // returns lowercase username
}
const ip = req => (req.headers['x-forwarded-for']||'').split(',')[0].trim()||'x';

// ---- accounts
async function register(req,res){
  const b = await body(req); const name = String(b.username||'').trim(), pw = String(b.password||'');
  if (!validName(name)) return out(res,400,{error:'Username: 3-16 letters, numbers or _ (no bad words).'});
  if (pw.length<6 || pw.length>64) return out(res,400,{error:'Password must be 6-64 characters.'});
  if (!(await limit('reg:'+ip(req), 10, 3600))) return out(res,429,{error:'Too many sign-ups. Try again later.'});
  const salt = crypto.randomBytes(16).toString('hex'); const hash = await scrypt(pw, salt);
  const ok = await r('HSETNX','user:'+lc(name),'name',name); if (ok!==1) return out(res,409,{error:'That username is taken.'});
  await r('HSET','user:'+lc(name),'salt',salt,'hash',hash,'created',now());
  const token = crypto.randomBytes(32).toString('hex'); await r('SET','tok:'+token,lc(name),'EX',60*60*24*365);
  out(res,200,{token,name});
}
async function login(req,res){
  const b = await body(req); const name = String(b.username||'').trim(), pw = String(b.password||'');
  if (!(await limit('login:'+lc(name)+':'+ip(req), 8, 300))) return out(res,429,{error:'Too many tries. Wait a few minutes.'});
  const u = await r('HGETALL','user:'+lc(name)); const o = {}; for (let i=0;i<(u||[]).length;i+=2) o[u[i]]=u[i+1];
  if (!o.hash || (await scrypt(pw,o.salt))!==o.hash) return out(res,401,{error:'Wrong username or password.'});
  const token = crypto.randomBytes(32).toString('hex'); await r('SET','tok:'+token,lc(name),'EX',60*60*24*365);
  out(res,200,{token,name:o.name});
}

// ---- cloud save + leaderboard
const num = (x,max)=>Math.max(0,Math.min(max,Math.floor(Number(x)||0)));
async function putSave(req,res,u){
  const b = await body(req); const s = b.save; if (!s || typeof s!=='object') return out(res,400,{error:'No save.'});
  const raw = JSON.stringify(s); if (raw.length>40000) return out(res,413,{error:'Save too big.'});
  const name = (await r('HGET','user:'+u,'name'))||u;
  const claimed = num(s.totalReps,1e6), level = num(s.level,999);
  const rec = await r('HMGET','rep:'+u,'reps','ts'); const prev = num(rec[0],1e9), pts = Number(rec[1])||0;
  let verified = prev;
  if (claimed>prev){
    const secs = pts? Math.max(1,(now()-pts)/1000) : 1;
    const allowed = prev===0 && !pts ? 400 : Math.floor(secs*MAX_REPS_PER_SEC)+30;   // burst allowance
    verified = Math.min(claimed, prev+allowed);
    await r('HSET','rep:'+u,'reps',verified,'ts',now());
  } else if (!pts) await r('HSET','rep:'+u,'reps',prev,'ts',now());
  await r('SET','save:'+u,raw);
  await r('HSET','pub:'+u,'name',name,'level',level,'skin',String(s.skin||'blue').slice(0,20),'reps',verified);
  await r('ZADD','lb:reps',verified,u);
  out(res,200,{ok:true,verifiedReps:verified,capped:verified<claimed});
}
async function getSave(req,res,u){ const s = await r('GET','save:'+u); out(res,200,{save:s?JSON.parse(s):null}); }
async function leaderboard(req,res,u,q){
  const lim = Math.min(100, Number(q.get('limit'))||50);
  const z = await r('ZREVRANGE','lb:reps',0,lim-1,'WITHSCORES'); const rows=[];
  for (let i=0;i<z.length;i+=2){ const p = await r('HMGET','pub:'+z[i],'name','level','skin'); rows.push({name:p[0]||z[i],level:Number(p[1])||1,skin:p[2]||'blue',reps:Number(z[i+1])}); }
  let me=null; if (u){ const rk = await r('ZREVRANK','lb:reps',u); const sc = await r('ZSCORE','lb:reps',u); if (rk!==null) me={rank:rk+1,reps:Number(sc)}; }
  out(res,200,{rows,me});
}
async function player(req,res,name){
  const u = lc(name); const p = await r('HMGET','pub:'+u,'name','level','skin','reps'); if (!p[0]) return out(res,404,{error:'No such player.'});
  const st = await r('HMGET','duel:'+u,'wins','losses','best30');
  out(res,200,{name:p[0],level:Number(p[1])||1,skin:p[2],reps:Number(p[3])||0,wins:Number(st[0])||0,losses:Number(st[1])||0,best30:Number(st[2])||0});
}

// ---- live duels (30 s, most reps wins; matched by closest level)
async function joinQueue(req,res,u){
  const m0 = await r('GET','um:'+u); if (m0) return out(res,200,{status:'matched',matchId:m0});
  const level = num((await r('HGET','pub:'+u,'level')),999)||1;
  await r('HSET','q:'+u,'since',(await r('HGET','q:'+u,'since'))||now(),'level',level); await r('EXPIRE','q:'+u,30);
  await r('ZADD','queue',level,u);
  return tryMatch(res,u,level);
}
async function tryMatch(res,u,level){
  const since = Number(await r('HGET','q:'+u,'since'))||now(); const waited = Math.floor((now()-since)/3000);   // widen window every 3 s
  const lo = Math.max(1,level-waited), hi = level+waited;
  const cands = await r('ZRANGEBYSCORE','queue',lo,hi); 
  const live = []; for (const c of cands){ if (c===u) continue; if ((await r('EXISTS','q:'+c))===1) live.push([c,Math.abs((Number(await r('ZSCORE','queue',c))||0)-level)]); else await r('ZREM','queue',c); }
  live.sort((a,b)=>a[1]-b[1]);
  for (const [c] of live){
    if ((await r('ZREM','queue',c))===1){           // atomic claim of the opponent
      await r('ZREM','queue',u);
      const id = crypto.randomBytes(8).toString('hex'); const start = now()+START_DELAY;
      await r('HSET','match:'+id,'p1',u,'p2',c,'start',start,'r1',0,'r2',0); await r('EXPIRE','match:'+id,300);
      await r('SET','um:'+u,id,'EX',120); await r('SET','um:'+c,id,'EX',120);
      return out(res,200,{status:'matched',matchId:id});
    }
  }
  return out(res,200,{status:'waiting',waited:waited*3,range:[lo,hi]});
}
async function leaveQueue(req,res,u){ await r('ZREM','queue',u); await r('DEL','q:'+u); out(res,200,{ok:true}); }
async function matchState(req,res,u,id){
  const h = await r('HGETALL','match:'+id); if (!h||!h.length) return out(res,404,{error:'Match not found.'});
  const m={}; for (let i=0;i<h.length;i+=2) m[h[i]]=h[i+1];
  if (u!==m.p1 && u!==m.p2) return out(res,403,{error:'Not your match.'});
  const me = u===m.p1?1:2, opp = me===1?2:1, oppU = me===1?m.p2:m.p1;
  const start = Number(m.start), end = start+DUEL_MS, t = now();
  let status = t<start?'countdown':(t<end+1500?'live':'done');
  const myR = Number(m['r'+me]), opR = Number(m['r'+opp]);
  let result = m.result||null;
  if (status==='done' && !result){
    result = myR>opR?(me===1?'p1':'p2'):opR>myR?(opp===1?'p1':'p2'):'draw';
    if ((await r('HSETNX','match:'+id,'result',result))===1){
      const w = result==='p1'?m.p1:result==='p2'?m.p2:null, l = w?(w===m.p1?m.p2:m.p1):null;
      if (w){ await r('HINCRBY','duel:'+w,'wins',1); await r('HINCRBY','duel:'+l,'losses',1); await r('ZINCRBY','lb:wins',1,w); }
      for (const p of [m.p1,m.p2]){ const best = Math.max(Number(await r('HGET','duel:'+p,'best30'))||0, Number(m['r'+(p===m.p1?1:2)])); await r('HSET','duel:'+p,'best30',best); await r('DEL','um:'+p); }
    } else result = await r('HGET','match:'+id,'result');
  }
  const p = await r('HMGET','pub:'+oppU,'name','level','skin');
  out(res,200,{status,startIn:start-t,endIn:end-t,serverNow:t,me:myR,opp:opR,opponent:{name:p[0]||oppU,level:Number(p[1])||1,skin:p[2]||'blue'},result:result?(result==='draw'?'draw':((result==='p1')===(me===1)?'win':'loss')):null,durationMs:DUEL_MS});
}
async function matchRep(req,res,u,id){
  const b = await body(req); const reps = num(b.reps,200);
  const h = await r('HMGET','match:'+id,'p1','p2','start'); if (!h[0]) return out(res,404,{error:'Match not found.'});
  if (u!==h[0]&&u!==h[1]) return out(res,403,{error:'Not your match.'});
  const me = u===h[0]?1:2, start=Number(h[2]), t=now();
  if (t<start || t>start+DUEL_MS+1500) return out(res,200,{ok:false,reason:'outside window'});
  const prev = Number(await r('HGET','match:'+id,'r'+me))||0;
  const cap = Math.floor((Math.min(t,start+DUEL_MS)-start)/1000*MAX_REPS_PER_SEC)+1;
  const v = Math.min(Math.max(reps,prev),cap);
  await r('HSET','match:'+id,'r'+me,v); out(res,200,{ok:true,reps:v,capped:v<reps});
}
// ---- solo 30s challenge vs a player's best (async)
async function soloStart(req,res,u){ await r('SET','solo:'+u,now(),'EX',300); out(res,200,{ok:true,durationMs:DUEL_MS}); }
async function soloFinish(req,res,u){
  const b = await body(req); const t0 = Number(await r('GET','solo:'+u)); if (!t0) return out(res,400,{error:'Start first.'});
  const el = now()-t0; if (el<DUEL_MS-500) return out(res,400,{error:'Too early.'});
  const reps = Math.min(num(b.reps,200), Math.floor(DUEL_MS/1000*MAX_REPS_PER_SEC)+1); await r('DEL','solo:'+u);
  const best = Math.max(Number(await r('HGET','duel:'+u,'best30'))||0, reps); await r('HSET','duel:'+u,'best30',best);
  out(res,200,{ok:true,reps,best30:best});
}

module.exports = async (req,res)=>{
  cors(res); if (req.method==='OPTIONS'){ res.statusCode=204; return res.end(); }
  try{
    const url = new URL(req.url,'http://x'); const p = url.pathname.replace(/^\/api\/?/,'').split('/').filter(Boolean); const route = p.join('/'); const M=req.method;
    if (route==='health') return out(res,200,{ok:true,db:!!URL_});
    if (!URL_||!TOK_) return out(res,503,{error:'Database not connected yet.'});
    if (route==='register'&&M==='POST') return register(req,res);
    if (route==='login'&&M==='POST') return login(req,res);
    if (route==='leaderboard'&&M==='GET') return leaderboard(req,res,await auth(req),url.searchParams);
    if (p[0]==='player'&&p[1]&&M==='GET') return player(req,res,decodeURIComponent(p[1]));
    const u = await auth(req); if (!u) return out(res,401,{error:'Please log in.'});
    if (route==='save'&&M==='GET') return getSave(req,res,u);
    if (route==='save'&&M==='PUT') return putSave(req,res,u);
    if (route==='match/join'&&M==='POST') return joinQueue(req,res,u);
    if (route==='match/leave'&&M==='POST') return leaveQueue(req,res,u);
    if (p[0]==='match'&&p[2]==='rep'&&M==='POST') return matchRep(req,res,u,p[1]);
    if (route==='match/status'&&M==='GET'){ const id = await r('GET','um:'+u); if (id) return out(res,200,{status:'matched',matchId:id}); const lvl = num(await r('HGET','q:'+u,'level'),999); if (!lvl) return out(res,200,{status:'idle'}); await r('EXPIRE','q:'+u,30); return tryMatch(res,u,lvl); }
    if (p[0]==='match'&&p[1]&&!p[2]&&M==='GET'){ return matchState(req,res,u,p[1]); }
    if (route==='solo/start'&&M==='POST') return soloStart(req,res,u);
    if (route==='solo/finish'&&M==='POST') return soloFinish(req,res,u);
    out(res,404,{error:'Not found.'});
  }catch(e){ out(res,500,{error:'Server error.'}); }
};
