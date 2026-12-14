import {setTimeout as delay} from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs/promises';
import {constants,createReadStream,createWriteStream} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pipeline} from 'node:stream/promises';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {root,inbox,photos,bin,cache,video,supported,walk} from './paths.mjs';
import {semanticSearch} from './semantic-search.mjs';
const exec=promisify(execFile);
const publicDir=fileURLToPath(new URL('./public/',import.meta.url));
await Promise.all([inbox,photos,cache].map(dir=>fs.mkdir(dir,{recursive:true})));
const db=new DatabaseSync(path.join(root,'catalog.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS media(id INTEGER PRIMARY KEY,rel TEXT UNIQUE,source TEXT,date TEXT,make TEXT,model TEXT,w INTEGER,h INTEGER,aperture TEXT,exposure TEXT,iso TEXT,focal TEXT,bytes INTEGER,video INTEGER);
CREATE INDEX IF NOT EXISTS dates ON media(date,id);
CREATE TABLE IF NOT EXISTS collections(id INTEGER PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS stars(collection INTEGER REFERENCES collections(id),media INTEGER REFERENCES media(id),PRIMARY KEY(collection,media));
CREATE TABLE IF NOT EXISTS library_info(key TEXT PRIMARY KEY,value TEXT NOT NULL);
INSERT OR IGNORE INTO collections(id,name) VALUES(1,'My selects');`);
const all=(sql,...args)=>db.prepare(sql).all(...args);
const get=(sql,...args)=>db.prepare(sql).get(...args);
const run=(sql,...args)=>db.prepare(sql).run(...args);
if(!all('PRAGMA table_info(media)').some(column=>column.name==='bin_state')){
  db.exec('ALTER TABLE media ADD COLUMN bin_state TEXT');
}
db.exec(`CREATE INDEX IF NOT EXISTS binned_media ON media(bin_state,id) WHERE bin_state IS NOT NULL;
INSERT OR IGNORE INTO library_info SELECT 'last_media_id', coalesce(max(id),0) FROM media;`);
const activePhoto='video=0 AND source IS NULL AND bin_state IS NULL';
run("INSERT OR IGNORE INTO library_info VALUES('preview_namespace',?)",randomUUID());
const namespace=get("SELECT value FROM library_info WHERE key='preview_namespace'").value;
const localCache=process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || path.join(os.homedir(),'.cache');
const previewDir=path.join(localCache,'ConnysPhotoManager','previews',namespace);
await fs.mkdir(previewDir,{recursive:true});
const search=semanticSearch(db,preview);
const exists=file=>fs.stat(file).catch(()=>null);
let processing=false,lastError='',lastScan='';
let inboxProgress=null;
const inboxStatus=()=>({processing,lastError,lastScan,inboxProgress});
function fallbackDate(file,stat){
  const m=path.basename(file).match(/(20\d\d)[-_]?(\d\d)[-_]?(\d\d)[T_ -]?(\d\d)?(\d\d)?(\d\d)?/);
  return m ? m[1]+'-'+m[2]+'-'+m[3]+'T'+(m[4]||'00')+':'+(m[5]||'00')+':'+(m[6]||'00') : stat.mtime.toISOString().slice(0,19);
}
async function importFile(file,stat){
  const isVideo=video.test(file);
  let w=0,h=0,make='',model='',date='',aperture='',exposure='',iso='',focal='';
  if(isVideo){
    const {stdout}=await exec('ffprobe',['-v','error','-show_entries','format_tags=creation_time:stream_tags=creation_time','-of','json',file]);
    const meta=JSON.parse(stdout);
    date=(meta.format?.tags?.creation_time||meta.streams?.find(s=>s.tags?.creation_time)?.tags.creation_time||'').slice(0,19);
  } else {
    const fmt='%w|%h|%[EXIF:Make]|%[EXIF:Model]|%[EXIF:DateTimeOriginal]|%[EXIF:FNumber]|%[EXIF:ExposureTime]|%[EXIF:PhotographicSensitivity]|%[EXIF:FocalLength]';
    const {stdout}=await exec('magick',['identify','-quiet','-ping','-format',fmt,file+'[0]']);
    [w,h,make,model,date,aperture,exposure,iso,focal]=stdout.trim().split('|');
    date=date.replace(/^(\d{4}):(\d\d):(\d\d) /,'$1-$2-$3T');
  }
  if(!/^\d{4}-\d{2}-\d{2}T/.test(date)) date=fallbackDate(file,stat);
  const dir=path.join(date.slice(0,4),date.slice(5,7));
  await fs.mkdir(path.join(photos,dir),{recursive:true});
  const name=path.parse(file);
  let rel=path.join(dir,name.base);
  for(let n=2;get('SELECT id FROM media WHERE rel=?',rel)||await exists(path.join(photos,rel));n++)
    rel=path.join(dir,name.name+' ('+n+')'+name.ext);
  const {id}=get("UPDATE library_info SET value=CAST(value AS INTEGER)+1 WHERE key='last_media_id' RETURNING CAST(value AS INTEGER) id");
  run('INSERT INTO media(id,rel,source,date,make,model,w,h,aperture,exposure,iso,focal,bytes,video) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',id,rel,file,date,make,model,Number(w),Number(h),aperture,exposure,iso,focal,stat.size,+isVideo);
  await finishMove({id,source:file,rel});
}
async function finishMove(row){
  const dest=path.join(photos,row.rel);
  if(!await exists(dest)) await fs.rename(row.source,dest);
  run('UPDATE media SET source=NULL WHERE id=?',row.id);
  warmPreviews(row.id);
  void search.index(row.id);
}
async function scan(){
  if(processing) return;
  processing=true;
  inboxProgress={total:null,processed:0,imported:0};
  try {
    lastError='';
    for(const row of all('SELECT id,source,rel FROM media WHERE source IS NOT NULL')) await finishMove(row);
    const candidates=[];
    for await(const file of walk(inbox)){
      if(!supported.test(file)&&!video.test(file)) continue;
      const stat=await exists(file);
      if(stat) candidates.push({file,stat});
    }
    inboxProgress.total=candidates.length;
    if(candidates.length) await delay(2500);
    for(const {file,stat} of candidates){
      try{
        const current=await fs.stat(file);
        if(stat.size!==current.size || stat.mtimeMs!==current.mtimeMs){
          lastError=path.basename(file)+' changed during the scan. Process the inbox again when copying finishes.';
          continue;
        }
        await importFile(file,current);
        inboxProgress.imported++;
      }catch(e){lastError=path.basename(file)+': '+e.message;console.error(lastError);}
      finally{inboxProgress.processed++;}
    }
    lastScan=new Date().toISOString();
  }catch(e){lastError=e.message;console.error(e);}
  finally{processing=false;}
}
const pending=new Map(),queue=[];
let workers=0;
function next(){
  while(workers<3 && queue.length){
    queue.sort((a,b)=>a.priority-b.priority);
    const job=queue.shift();workers++;
    job.run().finally(()=>{workers--;next()});
  }
}
const previewSizes={small:320,medium:960,large:1920};
const previewPath=(id,size)=>path.join(previewDir,id+'-'+size+'.jpg');
const binPath=row=>path.join(bin,String(row.id),path.basename(row.rel));
function previewSource(id){
  const current=get("SELECT id,rel,bin_state FROM media WHERE id=? AND (bin_state IS NULL OR bin_state='binned')",id);
  if(!current)throw Object.assign(Error('Photo unavailable'),{code:'PHOTO_UNAVAILABLE'});
  return current.bin_state?binPath(current):path.join(photos,current.rel);
}
async function preview(row,size,priority){
  const target=previewPath(row.id,size);
  const cached=await exists(target);
  previewSource(row.id);
  if(cached) return target;
  const queued=pending.get(target);
  if(queued){
    queued.priority=Math.min(priority,queued.priority);
    return queued.promise;
  }
  const {promise,resolve,reject}=Promise.withResolvers();
  const job={priority,promise,async run(){
    const temp=target+'.'+randomUUID()+'.jpg';
    try{
      await exec('magick',['-limit','thread','2','-define','jpeg:size='+size+'x'+size,previewSource(row.id)+'[0]','-auto-orient','-thumbnail',size+'x'+size+'>','-colorspace','sRGB','-strip','-quality',size===320?'78':'87',temp]);
      await fs.rename(temp,target);
      resolve(target);
    }catch(e){
      await fs.rm(temp,{force:true}).catch(console.error);
      reject(e);
    }finally{pending.delete(target);}
  }};
  pending.set(target,job);
  queue.push(job);
  next();
  return job.promise;
}
let warmCursor=0,warming=false;
async function warmPreviews(startId){
  if(startId)warmCursor=Math.min(warmCursor,startId-1);
  if(warming)return;
  warming=true;
  try{
    for(;;){
      const rows=all('SELECT id,rel FROM media WHERE id>? AND '+activePhoto+' ORDER BY id LIMIT 64',warmCursor);
      if(!rows.length)break;
      warmCursor=rows.at(-1).id;
      for(const row of rows){
        try{await preview(row,960,3);}catch(e){if(e.code!=='PHOTO_UNAVAILABLE')console.error('Could not prepare preview for '+row.rel,e.message);}
      }
      await delay(20);
    }
  }catch(e){console.error('Preview backfill failed',e);}
  finally{warming=false;}
}
const json=(res,obj,status=200)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(obj));};
async function body(req){let s='';for await(const c of req){s+=c;if(s.length>4096)throw Error('Request too large');}return JSON.parse(s);}
function criteria(q){
  const parts=[activePhoto],args=[];
  for(const key of ['make','model'])if(q.get(key)){parts.push(key+'=?');args.push(q.get(key));}
  if(q.has('cameraMake') && q.has('cameraModel')){
    parts.push("coalesce(make,'')=? AND coalesce(model,'')=?");
    args.push(q.get('cameraMake'),q.get('cameraModel'));
  }
  if(q.get('year')){parts.push('substr(date,1,4)=?');args.push(q.get('year'));}
  const month=q.get('month');
  if(month){parts.push(month.length===2?'substr(date,6,2)=?':'substr(date,1,7)=?');args.push(month);}
  if(q.get('collection')){parts.push('id IN (SELECT media FROM stars WHERE collection=?)');args.push(q.get('collection'));}
  return [parts.join(' AND '),args];
}
let changingBin=false,buildingExports=0;
const binCount=()=>get('SELECT COUNT(*) n FROM media WHERE bin_state IS NOT NULL').n;
const setBinState=(id,state)=>run('UPDATE media SET bin_state=? WHERE id=?',state,id);
async function filePresent(file){
  try{await fs.lstat(file);return true;}
  catch(error){if(error.code==='ENOENT')return false;throw error;}
}
async function cleanBinFolder(file){
  await fs.rmdir(path.dirname(file)).catch(error=>{
    if(error.code!=='ENOENT'&&error.code!=='ENOTEMPTY')console.error(error);
  });
}
async function settlePreviews(id){
  await Promise.allSettled(Object.values(previewSizes).map(size=>pending.get(previewPath(id,size))?.promise));
}
async function moveBinnedPhoto(row,state){
  const restoring=state==='restoring';
  const original=path.join(photos,row.rel),discard=binPath(row);
  const [from,to]=restoring?[discard,original]:[original,discard];
  const previous=restoring?'binned':null;
  if(row.bin_state===previous){
    if(await filePresent(to))throw Error('The destination already contains a file.');
    if(!await filePresent(from))throw Error('The original file is missing.');
    setBinState(row.id,state);
  }
  try{
    await settlePreviews(row.id);
    if(await filePresent(from)){
      if(await filePresent(to))throw Error('The destination already contains a file.');
      await fs.mkdir(path.dirname(to),{recursive:true});
      await fs.rename(from,to);
    }else if(!await filePresent(to)){
      throw Error('The original file is missing.');
    }
    setBinState(row.id,restoring?null:'binned');
  }catch(error){
    const unmoved=await filePresent(from).then(async present=>present&&!await filePresent(to)).catch(()=>false);
    if(unmoved)setBinState(row.id,previous);
    throw error;
  }
  if(restoring){
    await cleanBinFolder(discard);
    void warmPreviews(row.id);
    void search.index(row.id);
  }
}
async function purgePhoto(row){
  setBinState(row.id,'purging');
  await settlePreviews(row.id);
  for(const size of Object.values(previewSizes))await fs.rm(previewPath(row.id,size),{force:true});
  const discard=binPath(row);
  await fs.rm(discard,{force:true});
  db.exec('BEGIN');
  try{
    run('DELETE FROM stars WHERE media=?',row.id);
    run('DELETE FROM media WHERE id=?',row.id);
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  await cleanBinFolder(discard);
}
async function recoverBinMoves(){
  changingBin=true;
  try{
    for(const row of all("SELECT id,rel,bin_state FROM media WHERE bin_state IN ('moving','restoring')")){
      try{await moveBinnedPhoto(row,row.bin_state);}
      catch(error){console.error('Could not finish moving '+row.rel,error.message);}
    }
  }finally{changingBin=false;}
}
async function serve(req,res){
  const url=new URL(req.url,'http://localhost'),p=url.pathname,q=url.searchParams;
  if(req.method!=='GET' && req.headers.origin && new URL(req.headers.origin).host!==req.headers.host)return json(res,{error:'Invalid origin'},403);
  if(p==='/api/state'){
    const rows=all('SELECT id,name,(SELECT COUNT(*) FROM stars JOIN media ON media.id=stars.media WHERE collection=c.id AND '+activePhoto+') AS count FROM collections c ORDER BY id');
    const count=get('SELECT COUNT(*) n FROM media WHERE '+activePhoto).n;
    const cameras=all("SELECT DISTINCT coalesce(make,'') AS make,coalesce(model,'') AS model FROM media WHERE "+activePhoto+" AND (make<>'' OR model<>'') ORDER BY make,model");
    return json(res,{collections:rows,count,binCount:binCount(),search:search.status(),cameras,previewNamespace:namespace,videos:get('SELECT COUNT(*) n FROM media WHERE video=1 AND source IS NULL').n,months:all('SELECT DISTINCT substr(date,1,7) val FROM media WHERE '+activePhoto+' ORDER BY val DESC').map(x=>x.val),makes:all("SELECT DISTINCT make FROM media WHERE "+activePhoto+" AND make<>'' ORDER BY make").map(x=>x.make),models:all("SELECT DISTINCT model FROM media WHERE "+activePhoto+" AND model<>'' ORDER BY model").map(x=>x.model),...inboxStatus(),inbox,folder:photos});
  }
  if(p==='/api/bin' && req.method==='GET'){
    const total=binCount();
    const offset=Math.min(Math.max(0,Math.trunc(Number(q.get('offset')))||0),Math.floor(Math.max(0,total-1)/60)*60);
    const rows=all('SELECT id,rel,bin_state FROM media WHERE bin_state IS NOT NULL ORDER BY id DESC LIMIT 60 OFFSET ?',offset);
    return json(res,{total,offset,rows:rows.map(row=>({id:row.id,name:path.basename(row.rel),status:row.bin_state}))});
  }
  if(['/api/bin/move','/api/bin/restore','/api/bin/empty'].includes(p) && req.method==='POST'){
    const {id,confirm}=await body(req);
    if(changingBin)return json(res,{error:'Another Bin operation is in progress. Try again shortly.'},409);
    changingBin=true;
    try{
      if(p==='/api/bin/empty'){
        if(confirm!==true)return json(res,{error:'Confirm permanent deletion first.'},400);
        let deleted=0,failed=0;
        for(const row of all('SELECT id,rel,bin_state FROM media WHERE bin_state IS NOT NULL ORDER BY id')){
          try{
            if(row.bin_state==='restoring')throw Error('A restore is pending.');
            if(row.bin_state==='moving')await moveBinnedPhoto(row,'moving');
            await purgePhoto(row);
            deleted++;
          }catch(error){failed++;console.error('Could not delete '+row.rel,error.message);}
        }
        return json(res,{deleted,failed});
      }
      if(!Number.isSafeInteger(id)||id<1)return json(res,{error:'Invalid photo ID.'},400);
      const row=get('SELECT id,rel,bin_state FROM media WHERE id=? AND video=0 AND source IS NULL',id);
      if(!row)return json(res,{error:'Photo unavailable.'},404);
      if(p==='/api/bin/move'){
        if(row.bin_state==='binned')return json(res,{ok:true});
        if(row.bin_state && row.bin_state!=='moving')return json(res,{error:'Another Bin operation is pending for this photo.'},409);
        if(buildingExports)return json(res,{error:'Wait for the collection export to finish preparing.'},409);
        await moveBinnedPhoto(row,'moving');
      }else{
        if(row.bin_state==='purging')return json(res,{error:'Permanent deletion is pending for this photo.'},409);
        if(row.bin_state==='moving'){
          await moveBinnedPhoto(row,'moving');
          row.bin_state='binned';
        }
        if(row.bin_state)await moveBinnedPhoto(row,'restoring');
      }
      return json(res,{ok:true});
    }finally{changingBin=false;}
  }
  if(p==='/api/search/retry' && req.method==='POST'){
    search.retry();
    return json(res,search.status(),202);
  }
  if(p==='/api/photos'){
    const [where,args]=criteria(q);
    const query=(q.get('query')||'').trim();
    if(query){
      if(query.length>300)return json(res,{error:'Use 300 characters or fewer.'},400);
      if(!search.status().configured)return json(res,{error:'Install the local search dependencies first.'},503);
      const {ids,snapshot}=await search.rank(query,where,args,q.get('snapshot'));
      const focus=Math.max(0,ids.indexOf(Number(q.get('focus'))));
      const offset=q.has('focus')?Math.max(0,focus-10):Math.min(Math.max(0,ids.length-1),Math.max(0,Math.trunc(Number(q.get('offset')))||0));
      const rows=all(`SELECT m.*,EXISTS(SELECT 1 FROM stars WHERE media=m.id AND collection=?) starred
        FROM json_each(?) page JOIN media m ON m.id=page.value ORDER BY page.key`,q.get('active')||1,JSON.stringify(ids.slice(offset,offset+60)));
      return json(res,{total:ids.length,snapshot,offset,focus,rows:rows.map(x=>({...x,name:path.basename(x.rel)}))});
    }
    const total=get('SELECT COUNT(*) n FROM media WHERE '+where,...args).n;
    const asc=q.get('sort')==='oldest',direction=asc?'ASC':'DESC';
    let offset=Math.max(0,Number(q.get('offset'))||0);
    let focus=0;
    if(q.has('focus')){
      const favorite=get('SELECT date,id FROM media WHERE '+where+' AND '+(q.get('focus')==='sample'?'rel LIKE ?':'id=?'),...args,q.get('focus')==='sample'?'%PXL_20250906_014937991.jpg':q.get('focus'));
      if(favorite){const op=asc?'<':'>';focus=get('SELECT COUNT(*) n FROM media WHERE '+where+' AND (date,id) '+op+' (?,?)',...args,favorite.date,favorite.id).n;offset=Math.max(0,focus-10);}
    }
    const rows=all('SELECT id,rel,date,make,model,w,h,aperture,exposure,iso,focal,bytes,EXISTS(SELECT 1 FROM stars WHERE media=m.id AND collection=?) starred FROM media m WHERE '+where+' ORDER BY date '+direction+',id '+direction+' LIMIT 60 OFFSET ?',q.get('active')||1,...args,offset);
    return json(res,{total,offset,focus,rows:rows.map(x=>({...x,name:path.basename(x.rel)}))});
  }
  if(p==='/api/collections' && req.method==='POST'){
    const name=String((await body(req)).name||'').trim();
    if(!name||name.length>80)return json(res,{error:'Enter a name with 1–80 characters.'},400);
    if(get('SELECT id FROM collections WHERE name=?',name))return json(res,{error:'That collection already exists.'},409);
    return json(res,{id:Number(run('INSERT INTO collections(name) VALUES(?)',name).lastInsertRowid)});
  }
  if(p==='/api/star' && req.method==='POST'){
    const {collection,id,starred}=await body(req);
    if(!get('SELECT id FROM collections WHERE id=?',collection)||!get('SELECT id FROM media WHERE id=? AND '+activePhoto,id))return json(res,{error:'Photo or collection unavailable'},404);
    if(starred)run('INSERT OR IGNORE INTO stars VALUES(?,?)',collection,id);
    else run('DELETE FROM stars WHERE collection=? AND media=?',collection,id);
    return json(res,{ok:true});
  }
  if(p==='/api/inbox/process' && req.method==='POST'){
    void scan();
    return json(res,inboxStatus(),202);
  }
  if(p==='/api/upload' && req.method==='POST'){
    const name=q.get('name')||'';
    if(name!==path.basename(name)||/[<>:"|?*\\/\x00-\x1f]/.test(name)||(!supported.test(name)&&!video.test(name)))return json(res,{error:'Unsupported filename or format'},400);
    const dir=path.join(inbox,randomUUID());await fs.mkdir(dir);
    const tmp=path.join(dir,'.uploading');
    try{await pipeline(req,createWriteStream(tmp,{flags:'wx'}));await fs.rename(tmp,path.join(dir,name));}
    catch(e){await fs.rm(tmp,{force:true});throw e;}
    return json(res,{ok:true});
  }
  if(p==='/api/export'){
    const id=q.get('id'),collection=get('SELECT name FROM collections WHERE id=?',id);
    if(changingBin)return json(res,{error:'Wait for the Bin operation to finish before exporting.'},409);
    const originals=all('SELECT rel FROM media JOIN stars ON media.id=stars.media WHERE collection=? AND '+activePhoto+' ORDER BY rel',id)
      .map(row=>row.rel.replaceAll('\\','/'));
    if(!collection||!originals.length)return json(res,{error:'The collection is empty.'},400);
    let exportDir,zip;
    try{
      buildingExports++;
      try{
        exportDir=await fs.mkdtemp(path.join(cache,'export-'));
        zip=path.join(exportDir,'originals.zip');
        const staging=path.join(exportDir,'originals');
        await fs.mkdir(staging);
        const nameKey=name=>name.normalize('NFC').toLowerCase();
        const reserved=new Set(originals.map(rel=>nameKey(path.basename(rel))));
        const used=new Set();
        for(const rel of originals){
          const original=path.parse(rel);
          let name=original.base;
          if(used.has(nameKey(name))){
            let suffix=2;
            do{
              name=original.name+' ('+suffix+')'+original.ext;
              suffix++;
            }while(reserved.has(nameKey(name))||used.has(nameKey(name)));
          }
          used.add(nameKey(name));
          const source=path.join(photos,rel),target=path.join(staging,name);
          try{await fs.link(source,target);}
          catch{await fs.copyFile(source,target,constants.COPYFILE_EXCL);}
        }
        await exec('tar',['-a','-cf',zip,'.'],{cwd:staging,timeout:0});
      }finally{buildingExports--;}
      res.writeHead(200,{'Content-Type':'application/zip','Content-Length':(await fs.stat(zip)).size,'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(collection.name+'.zip')});
      await pipeline(createReadStream(zip),res);
    }finally{if(exportDir)await fs.rm(exportDir,{recursive:true,force:true});}
    return;
  }
  const match=p.match(/^\/image\/(\d+)\/(small|medium|large)$/);
  if(match){
    const where=q.has('bin')?"video=0 AND source IS NULL AND bin_state='binned'":activePhoto;
    const row=get('SELECT id,rel FROM media WHERE id=? AND '+where,match[1]);
    if(!row)return json(res,{error:'Photo unavailable'},404);
    const size=previewSizes[match[2]];
    const priority=req.headers['x-preview-prefetch']?2:size===320?1:0;
    const file=await preview(row,size,priority);
    res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'private,max-age=31536000,immutable'});await pipeline(createReadStream(file),res);return;
  }
  const assets={'/':['index.html','text/html'],'/library':['index.html','text/html'],'/conny.webp':['conny.webp','image/webp'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css'],'/icon.svg':['icon.svg','image/svg+xml']};
  if(!assets[p])return json(res,{error:'Not found'},404);
  res.writeHead(200,{'Content-Type':assets[p][1]+'; charset=utf-8'});res.end(await fs.readFile(path.join(publicDir,assets[p][0])));
}
const port=Number(process.env.PORT||5173);
const address='http://127.0.0.1:'+port;
const server=http.createServer((req,res)=>serve(req,res).catch(e=>{
  if(!res.headersSent && !res.destroyed)json(res,{error:e.message},500);
  else res.destroy();
}));
server.once('error',async error=>{
  db.close();
  if(error.code==='EADDRINUSE'){
    try{
      const response=await fetch(address+'/api/state',{signal:AbortSignal.timeout(2500),redirect:'error'});
      if(response.ok){
        const state=await response.json();
        if(state.folder===photos && state.inbox===inbox && Array.isArray(state.collections)){
          console.log('Conny’s Photo Manager is already running. Open '+address);
          return;
        }
      }
    }catch{ /* The listener may belong to a different application. */ }
    console.error('Port '+port+' is in use. Choose another port with $env:PORT in PowerShell and run npm start again.');
  }else{
    console.error('Could not start Conny’s Photo Manager. '+error.message);
  }
  process.exitCode=1;
});
server.listen(port,'127.0.0.1',async()=>{
  await recoverBinMoves();
  void warmPreviews();
  void search.index();
  console.log('Conny’s Photo Manager is running. Open '+address);
});
