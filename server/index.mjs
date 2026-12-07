import http from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { importMedia, makeMediaBucket } from './media-bucket.mjs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createWriteStream } from 'node:fs';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import pg from 'pg';
import bcrypt from 'bcryptjs';

const port = Number(process.env.PORT || 8080);
const storageRoot = path.resolve(process.env.STORAGE_PATH || '/data/images');
const bucketMode = process.env.MEDIA_MODE || 'disk';
if(!['disk','import','bucket'].includes(bucketMode)) throw new Error('Invalid media mode');
const mediaBucket = bucketMode==='disk'?null:makeMediaBucket(process.env);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const postgrestUrl = new URL(process.env.DATABASE_URL);
postgrestUrl.searchParams.delete('uselibpqcompat');
const jwtSecret = randomBytes(48).toString('hex');
const production = process.env.NODE_ENV === 'production';
const cookieName = production ? '__Host-alina_session' : 'alina_session';
const ttl = 30 * 24 * 3600;
if(bucketMode==='disk') await mkdir(storageRoot, { recursive: true });
await pool.query(`CREATE TABLE IF NOT EXISTS auth.app_sessions (
 token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 expires_at timestamptz NOT NULL);`);
const postgrest = spawn(process.env.POSTGREST_BIN || '/bin/postgrest', [], {
 env: { ...process.env, PGRST_DB_URI: postgrestUrl.toString(),
  PGRST_DB_SCHEMAS: 'public', PGRST_SERVER_HOST: '127.0.0.1', PGRST_SERVER_PORT: '3001',
  PGRST_DB_ANON_ROLE: '', PGRST_JWT_SECRET: jwtSecret, PGRST_DB_POOL: '5', PGRST_LOG_LEVEL: 'warn' },
 stdio: 'inherit'
});
postgrest.on('error', () => process.exit(1));
postgrest.on('exit', () => process.exit(1));
const hash = value => createHash('sha256').update(value).digest('hex');
const json = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
async function readJson(req) {
 let body = ''; for await (const chunk of req) { body += chunk; if(body.length > 16384) throw new Error('Request too large'); }
 return JSON.parse(body || '{}');
}
function sessionToken(req) {
 return (req.headers.cookie || '').split(';').map(v=>v.trim()).find(v=>v.startsWith(cookieName+'='))?.slice(cookieName.length+1) || '';
}
async function userFor(req) {
 const token = sessionToken(req); if(!/^[a-f0-9]{64}$/.test(token)) return null;
 const result = await pool.query('SELECT u.id,u.email FROM auth.app_sessions s JOIN auth.users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()', [hash(token)]);
 return result.rows[0] || null;
}
function setCookie(res, token, age=ttl) { res.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${production?'; Secure':''}`); }
function jwt(user) {
 const head=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url');
 const body=Buffer.from(JSON.stringify({role:'authenticated',sub:user.id,exp:Math.floor(Date.now()/1000)+60})).toString('base64url');
 const value=head+'.'+body; return value+'.'+createHmac('sha256',jwtSecret).update(value).digest('base64url');
}
const attempts = new Map();
const mime = {'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp','.gif':'image/gif','.mp4':'video/mp4','.webm':'video/webm','.mov':'video/quicktime','.avi':'video/x-msvideo','.3gp':'video/3gpp','.3g2':'video/3gpp2','.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.ico':'image/x-icon','.woff2':'font/woff2'};
function filePath(raw) {
 const decoded = decodeURIComponent(raw);
 if(!decoded || decoded.includes('\\') || decoded.split('/').some(x=>x==='..'||x==='.'||!x)) throw new Error('Invalid path');
 const result=path.resolve(storageRoot,decoded);
 if(!result.startsWith(storageRoot+path.sep)) throw new Error('Invalid path');
 return result;
}
async function serveFile(req,res,file,privateFile=false) {
 let info; try {info=await stat(file);} catch {json(res,404,{error:'File not found'});return;}
 if(!info.isFile()) return json(res,404,{error:'File not found'});
 let start=0,end=info.size-1,status=200;
 if(req.headers.range) {
  const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  if(!match || (!match[1]&&!match[2])) {res.writeHead(416,{'Content-Range':`bytes */${info.size}`});return res.end();}
  if(!match[1]) start=Math.max(0,info.size-Number(match[2])); else {start=Number(match[1]); if(match[2]) end=Math.min(end,Number(match[2]));}
  if(start>end || start>=info.size){res.writeHead(416,{'Content-Range':`bytes */${info.size}`});return res.end();} status=206;
 }
 const headers={'Content-Type':mime[path.extname(file).toLowerCase()]||'application/octet-stream','Content-Length':Math.max(0,end-start+1),'Accept-Ranges':'bytes','Cache-Control':privateFile?'private, max-age=31536000, immutable':file.endsWith('.html')?'no-cache':'public, max-age=3600'};
 if(status===206) headers['Content-Range']=`bytes ${start}-${end}/${info.size}`;
 res.writeHead(status,headers); if(req.method==='HEAD'||info.size===0)return res.end();
 await pipeline(createReadStream(file,{start,end}),res);
}
const mediaTypeFor = file => mime[path.extname(file).toLowerCase()]||'application/octet-stream';
async function serveBucketFile(req,res,key) {
 let info;
 try { info = await mediaBucket.head(key); }
 catch(err) {
  if(err.$metadata?.httpStatusCode!==404) throw err;
  return json(res,404,{error:'File not found'});
 }
 const size=info.ContentLength;
 let range, status=200;
 const headers={'Content-Type':mediaTypeFor(key),'Content-Length':size,'Accept-Ranges':'bytes','Cache-Control':'private, max-age=31536000, immutable'};
 if(req.headers.range) {
  const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  const a=m?.[1],b=m?.[2];
  const start=a?Number(a):Math.max(0,size-Number(b));
  const end=a&&b?Math.min(size-1,Number(b)):size-1;
  if(!m||(!a&&!b)||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=size||(!a&&Number(b)===0)) {
   res.writeHead(416,{'Content-Range':`bytes */${size}`});return res.end();
  }
  status=206;range=`bytes=${start}-${end}`;
  headers['Content-Length']=end-start+1;
  headers['Content-Range']=`bytes ${start}-${end}/${size}`;
 }
 if(req.method==='HEAD'||size===0){res.writeHead(status,headers);return res.end();}
 const object=await mediaBucket.get(key,range);
 res.writeHead(status,headers);
 return pipeline(object.Body,res);
}
async function writeBucketFile(req,key) {
 const dir=await mkdtemp(path.join(tmpdir(),'alina-upload-'));
 const temp=path.join(dir,'upload');
 let size=0;
 try {
  await pipeline(req,new Transform({transform(chunk,encoding,cb){size+=chunk.length;cb(size>200*1024*1024?new Error('File too large'):null,chunk);}}),createWriteStream(temp,{flags:'wx'}));
  await mediaBucket.put(key,temp,size,mediaTypeFor(key));
 } finally { await rm(dir,{recursive:true,force:true}); }
}
const server=http.createServer(async(req,res)=>{
 try {
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','same-origin');
  const url=new URL(req.url,'http://localhost');
  const pathname=url.pathname;
  if(!['GET','HEAD','OPTIONS'].includes(req.method)) {
   const origin=req.headers.origin;
   const expected=process.env.APP_ORIGIN || `${production?'https':'http'}://${req.headers.host}`;
   if((origin && origin!==expected)||req.headers['sec-fetch-site']==='cross-site')return json(res,403,{error:'Origin rejected'});
  }
  if(pathname==='/healthz') {
   await pool.query('SELECT 1');
   const probe=await fetch('http://127.0.0.1:3001/',{headers:{Authorization:`Bearer ${jwt({id:'00000000-0000-0000-0000-000000000000'})}`},signal:AbortSignal.timeout(3000)});
   return json(res,probe.ok?200:503,{ok:probe.ok});
  }
  if(pathname==='/api/auth/login'&&req.method==='POST') {
   const ip=(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0].trim();
   const now=Date.now(); const entry=attempts.get(ip);
   if(entry&&entry.until>now&&entry.count>=10)return json(res,429,{error:'Слишком много попыток. Повторите через 15 минут.'});
   const next=entry&&entry.until>now?entry:{count:0,until:now+900000}; next.count++;attempts.set(ip,next);
   const {password}=await readJson(req);
   const result=await pool.query('SELECT id,email,encrypted_password FROM auth.users WHERE email=$1',[process.env.AUTH_EMAIL||'admin@memorycatalog.local']);
   const user=result.rows[0];
   if(typeof password!=='string'||password.length>1024||!user||!await bcrypt.compare(password,user.encrypted_password))return json(res,401,{error:'Неверный пароль'});
   const token=randomBytes(32).toString('hex');
   await pool.query('INSERT INTO auth.app_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval \'30 days\')',[hash(token),user.id]);
   attempts.delete(ip);setCookie(res,token);return json(res,200,{user:{id:user.id,email:user.email}});
  }
  if(pathname==='/api/auth/logout'&&req.method==='POST') {
   await pool.query('DELETE FROM auth.app_sessions WHERE token_hash=$1',[hash(sessionToken(req))]);setCookie(res,'',0);return json(res,200,{ok:true});
  }
  const user=pathname.startsWith('/api/')||pathname.startsWith('/rest/v1/')?await userFor(req):null;
  if(pathname==='/api/auth/session')return json(res,200,{user});
  if(pathname.startsWith('/api/')||pathname.startsWith('/rest/v1/')) {
   if(!user)return json(res,401,{error:'Требуется вход'});
   if(pathname.startsWith('/rest/v1/')) {
    // Never expose password hashes or schema-changing RPC functions through the public API.
    const table=pathname.slice('/rest/v1/'.length);
    if(!['items','folders','calendar_events','tasks','wl_cards','wl_game','wl_rounds'].includes(table))return json(res,403,{error:'Resource unavailable'});
    const headers={Authorization:`Bearer ${jwt(user)}`};
    for(const name of ['content-type','accept','prefer','range','range-unit'])if(req.headers[name])headers[name]=req.headers[name];
    const upstream=await fetch('http://127.0.0.1:3001/'+table+url.search,{method:req.method,headers,body:['GET','HEAD'].includes(req.method)?undefined:req,duplex:'half',signal:AbortSignal.timeout(30000)});
    res.statusCode=upstream.status;
    for(const name of ['content-type','content-range','preference-applied','range-unit'])if(upstream.headers.has(name))res.setHeader(name,upstream.headers.get(name));
    res.setHeader('Cache-Control','no-store');
    if(upstream.body)await pipeline(upstream.body,res);else res.end();return;
   }
   if(pathname.startsWith('/api/files/')) {
    const file=filePath(pathname.slice('/api/files/'.length));
    const key=path.relative(storageRoot,file).split(path.sep).join('/');
    if(req.method==='GET'||req.method==='HEAD')return bucketMode==='bucket'?await serveBucketFile(req,res,key):await serveFile(req,res,file,true);
    if(bucketMode==='import')return json(res,503,{error:'Media storage maintenance'});
    if(req.method==='PUT') {
     const extension=path.extname(file).toLowerCase();
     if(!['.jpg','.jpeg','.png','.webp','.gif','.mp4','.webm','.mov','.avi','.3gp','.3g2'].includes(extension))return json(res,415,{error:'Unsupported media type'});
     if(bucketMode==='bucket') {
      await writeBucketFile(req,key);
      return json(res,200,{path:key});
     }
     await mkdir(path.dirname(file),{recursive:true});const temp=file+'.'+randomBytes(8).toString('hex')+'.tmp';let size=0;
     try {await pipeline(req,new Transform({transform(chunk,encoding,cb){size+=chunk.length;cb(size>200*1024*1024?new Error('File too large'):null,chunk);}}),createWriteStream(temp,{flags:'wx'}));await rename(temp,file);}catch(error){await unlink(temp).catch(()=>{});throw error;}
     return json(res,200,{path:decodeURIComponent(pathname.slice('/api/files/'.length))});
    }
    if(req.method==='DELETE'){if(bucketMode==='bucket'){await mediaBucket.delete(key);return json(res,200,{ok:true});}await unlink(file).catch(e=>{if(e.code!=='ENOENT')throw e;});return json(res,200,{ok:true});}
   }
   return json(res,404,{error:'Not found'});
  }
  if(!['GET','HEAD'].includes(req.method))return json(res,405,{error:'Method not allowed'});
  const root=path.resolve('dist');const candidate=path.resolve(root,'.'+decodeURIComponent(pathname));
  if(!candidate.startsWith(root+path.sep)&&candidate!==root)return json(res,404,{error:'Not found'});
  const exists=await stat(candidate).then(s=>s.isFile()).catch(()=>false);
  await serveFile(req,res,exists?candidate:path.join(root,'index.html'));
 }catch(error){console.error('Request failed:',error.code||error.name);if(!res.headersSent)json(res,500,{error:'Ошибка сервера'});else res.destroy();}
});
server.listen(port,'0.0.0.0',()=>console.log(`Application listening on ${port}`));
if(bucketMode==='import') {
 importMedia(storageRoot,mediaBucket,mediaTypeFor)
  .then(({files,bytes})=>console.log(`MEDIA_IMPORT_VERIFIED files=${files} bytes=${bytes}`))
  .catch(error=>console.error('MEDIA_IMPORT_FAILED',error.$metadata?.httpStatusCode||error.code||error.name));
}
const cleanup=setInterval(()=>{const now=Date.now();for(const[key,value]of attempts)if(value.until<now)attempts.delete(key);pool.query('DELETE FROM auth.app_sessions WHERE expires_at<now()').catch(()=>{});},60000);cleanup.unref();
process.on('SIGTERM',()=>{server.close();postgrest.kill();pool.end();});
