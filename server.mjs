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
import {Readable} from 'node:stream';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {root,inbox,photos,duplicates,bin,cache,video,supported,walk} from './paths.mjs';
import {assertLocalLibrary} from './library-location.mjs';
import {semanticSearch} from './semantic-search.mjs';
const exec=promisify(execFile);
const publicDir=fileURLToPath(new URL('./public/',import.meta.url));
await assertLocalLibrary(root);
await Promise.all([inbox,photos,cache].map(dir=>fs.mkdir(dir,{recursive:true})));
const catalog=path.join(root,'catalog.sqlite');
const db=new DatabaseSync(catalog);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS media(id INTEGER PRIMARY KEY,rel TEXT UNIQUE,source TEXT,date TEXT,make TEXT,model TEXT,w INTEGER,h INTEGER,aperture TEXT,exposure TEXT,iso TEXT,focal TEXT,bytes INTEGER,video INTEGER);
CREATE INDEX IF NOT EXISTS dates ON media(date,id);
CREATE TABLE IF NOT EXISTS collections(id INTEGER PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS stars(collection INTEGER REFERENCES collections(id),media INTEGER REFERENCES media(id),PRIMARY KEY(collection,media));
CREATE TABLE IF NOT EXISTS labels(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,name_key TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS photo_labels(media INTEGER REFERENCES media(id) ON DELETE CASCADE,
  label INTEGER REFERENCES labels(id) ON DELETE CASCADE,PRIMARY KEY(media,label));
CREATE INDEX IF NOT EXISTS photos_by_label ON photo_labels(label,media);
CREATE TABLE IF NOT EXISTS library_info(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox_issues(id INTEGER PRIMARY KEY,file TEXT NOT NULL,message TEXT NOT NULL);
INSERT INTO collections(id,name) SELECT 1,'My selects' WHERE NOT EXISTS (SELECT 1 FROM collections);
INSERT OR IGNORE INTO library_info SELECT 'last_collection_id',max(id) FROM collections;
CREATE TRIGGER IF NOT EXISTS preserve_collection_sequence AFTER INSERT ON collections BEGIN
  UPDATE library_info SET value=max(CAST(value AS INTEGER),new.id) WHERE key='last_collection_id';
END;`);
const all=(sql,...args)=>db.prepare(sql).all(...args);
const get=(sql,...args)=>db.prepare(sql).get(...args);
const run=(sql,...args)=>db.prepare(sql).run(...args);
const nameKey=name=>name.normalize('NFC').toLowerCase();
db.function('filename_key',{deterministic:true},rel=>nameKey(path.basename(rel)));
const mediaColumns=new Set(all('PRAGMA table_info(media)').map(column=>column.name));
if(!mediaColumns.has('bin_state')){
  db.exec('ALTER TABLE media ADD COLUMN bin_state TEXT');
}
if(!mediaColumns.has('import_hash'))db.exec('ALTER TABLE media ADD COLUMN import_hash TEXT');
if(!mediaColumns.has('content_hash'))db.exec('ALTER TABLE media ADD COLUMN content_hash TEXT');
const activePhoto='video=0 AND source IS NULL AND bin_state IS NULL';
db.exec(`CREATE INDEX IF NOT EXISTS binned_media ON media(bin_state,id) WHERE bin_state IS NOT NULL;
CREATE INDEX IF NOT EXISTS media_fingerprints ON media(bytes,content_hash) WHERE source IS NULL;
CREATE INDEX IF NOT EXISTS active_photos_by_date ON media(substr(date,1,4),substr(date,6,2)) WHERE ${activePhoto};
CREATE INDEX IF NOT EXISTS active_photos_by_camera ON media(coalesce(make,''),coalesce(model,''),substr(date,1,4),substr(date,6,2)) WHERE ${activePhoto};
INSERT OR IGNORE INTO library_info SELECT 'last_media_id', coalesce(max(id),0) FROM media;`);
run("INSERT OR IGNORE INTO library_info VALUES('preview_namespace',?)",randomUUID());
const namespace=get("SELECT value FROM library_info WHERE key='preview_namespace'").value;
const localCache=process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || path.join(os.homedir(),'.cache');
const previewDir=path.join(localCache,'ConnysPhotoManager','previews',namespace);
await fs.mkdir(previewDir,{recursive:true});
const search=semanticSearch(db,preview,catalog);
const exists=file=>fs.stat(file).catch(()=>null);
let issueCount=get('SELECT count(*) n FROM inbox_issues').n;
const previousIssue=get('SELECT file,message FROM inbox_issues ORDER BY id DESC LIMIT 1');
const issueText=({file,message})=>file?file+': '+message:message;
let processing=false,lastError=previousIssue?issueText(previousIssue):'',lastScan='';
let inboxProgress=null;
const inboxStatus=()=>({processing,lastError,lastScan,inboxProgress,issueCount,duplicatesFolder:duplicates});
function dateValid(date){
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(date)||date.startsWith('0000'))return false;
  const parsed=new Date(date+'Z');
  return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,19)===date;
}
function fallbackDate(file,stat){
  const dates=path.basename(file,path.extname(file)).matchAll(/(?<!\d)(\d{4})[-_]?(\d\d)[-_]?(\d\d)(?:[T_ -]?(\d\d)(\d\d)?(\d\d)?\d*)?(?!\d)/g);
  for(const [,year,month,day,hour='00',minute='00',second='00'] of dates){
    const date=`${year}-${month}-${day}T${hour}:${minute}:${second}`;
    if(dateValid(date))return date;
  }
  return stat.mtime.toISOString().slice(0,19);
}
const sameStat=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs;
async function originalStat(file){
  try{
    const stat=await fs.lstat(file);
    if(!stat.isFile())throw Error('Expected a regular file: '+file);
    return stat;
  }catch(error){if(error.code==='ENOENT')return null;throw error;}
}
async function fingerprint(file,expected){
  const before=await originalStat(file);
  if(!before)throw Error('File is missing: '+file);
  if(expected&&!sameStat(expected,before))throw Error('File changed. Process the inbox again when copying finishes.');
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  const after=await originalStat(file);
  if(!after||!sameStat(before,after))throw Error('File changed while it was being read.');
  return {stat:after,hash:hash.digest('hex')};
}
async function hasDuplicate({stat,hash}){
  const matches=all(`SELECT id,rel,bin_state,content_hash FROM media
    WHERE source IS NULL AND (bin_state IS NULL OR bin_state='binned')
    AND bytes=? AND (content_hash=? OR content_hash IS NULL)
    ORDER BY content_hash DESC,id`,stat.size,hash);
  for(const row of matches){
    const file=row.bin_state?binPath(row):path.join(photos,row.rel);
    const original=await fingerprint(file).catch(()=>null);
    if(!original)continue;
    if(original.hash!==row.content_hash){
      run('UPDATE media SET bytes=?,content_hash=? WHERE id=?',original.stat.size,original.hash,row.id);
    }
    if(original.hash===hash)return true;
  }
  return false;
}
async function setAsideDuplicate(file,verified){
  const name=path.parse(file);
  let dest=path.join(duplicates,name.base);
  for(let n=2;;n++){
    const occupied=await fs.lstat(dest).catch(error=>{
      if(error.code==='ENOENT')return null;
      throw error;
    });
    if(!occupied || (occupied.isFile() && occupied.size===verified.stat.size &&
      (await fingerprint(dest,occupied)).hash===verified.hash)){
      await moveVerifiedFile(file,dest,occupied,verified,verified.hash);
      return;
    }
    dest=path.join(duplicates,name.name+' ('+n+')'+name.ext);
  }
}
async function importFile(file,verified){
  const {stat}=verified;
  const isVideo=video.test(file);
  let w=0,h=0,make='',model='',date='',aperture='',exposure='',iso='',focal='';
  if(isVideo){
    const {stdout}=await exec('ffprobe',['-v','error','-show_entries','format_tags=creation_time:stream_tags=creation_time','-of','json',file]);
    const meta=JSON.parse(stdout);
    date=[meta.format?.tags?.creation_time,...(meta.streams||[]).map(s=>s.tags?.creation_time)]
      .map(value=>(value||'').slice(0,19)).find(dateValid)||'';
  } else {
    const fmt='%w|%h|%[EXIF:Make]|%[EXIF:Model]|%[EXIF:DateTimeOriginal]|%[EXIF:FNumber]|%[EXIF:ExposureTime]|%[EXIF:PhotographicSensitivity]|%[EXIF:FocalLength]';
    const {stdout}=await exec('magick',['identify','-quiet','-ping','-format',fmt,file+'[0]']);
    [w,h,make,model,date,aperture,exposure,iso,focal]=stdout.trim().split('|');
    date=(date||'').replace(/^(\d{4}):(\d\d):(\d\d) /,'$1-$2-$3T');
  }
  if(!dateValid(date))date=fallbackDate(file,stat);
  const dir=path.join(date.slice(0,4),date.slice(5,7));
  const name=path.parse(file);
  let rel=path.join(dir,name.base);
  for(let n=2;get('SELECT id FROM media WHERE rel=?',rel)||await filePresent(path.join(photos,rel));n++)
    rel=path.join(dir,name.name+' ('+n+')'+name.ext);
  const {id}=get("UPDATE library_info SET value=CAST(value AS INTEGER)+1 WHERE key='last_media_id' RETURNING CAST(value AS INTEGER) id");
  run('INSERT INTO media(id,rel,source,date,make,model,w,h,aperture,exposure,iso,focal,bytes,video,import_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',id,rel,file,date,make,model,Number(w),Number(h),aperture,exposure,iso,focal,stat.size,+isVideo,verified.hash);
  await finishMove({id,source:file,rel,bytes:stat.size,import_hash:verified.hash},verified);
}
const linkFallback=new Set(['EXDEV','ENOSYS','ENOTSUP','EOPNOTSUPP','EPERM','EACCES','EMLINK']);
async function finishMove(row,verified){
  const dest=path.join(photos,row.rel);
  const sourceStat=await originalStat(row.source);
  const destStat=await originalStat(dest);
  if(!sourceStat&&!destStat)throw Error('Both the inbox file and its pending destination are missing.');
  if(!sourceStat&&!row.import_hash)throw Error('Cannot verify the destination of this older import because the inbox file is missing.');
  if(sourceStat){
    if(row.bytes!==null&&sourceStat.size!==row.bytes)throw Error('The inbox file size changed after the import began.');
    verified??=await fingerprint(row.source,sourceStat);
    if(!sameStat(sourceStat,verified.stat)||(row.import_hash&&verified.hash!==row.import_hash)){
      throw Error('The inbox file changed after the import began.');
    }
    if(!row.import_hash){
      row.import_hash=verified.hash;
      run('UPDATE media SET import_hash=? WHERE id=?',row.import_hash,row.id);
    }
  }
  await moveVerifiedFile(row.source,dest,destStat,sourceStat?verified:null,row.import_hash);
  run('UPDATE media SET source=NULL,content_hash=import_hash,import_hash=NULL WHERE id=?',row.id);
  void warmPreviews(row.id);
  void search.index(row.id);
}
async function moveVerifiedFile(source,dest,destStat,verified,hash){
  let linked=false;
  if(!destStat){
    await fs.mkdir(path.dirname(dest),{recursive:true});
    try{
      await fs.link(source,dest);
      linked=true;
    }catch(error){
      if(error.code!=='EEXIST'){
        if(!linkFallback.has(error.code))throw error;
        let copied=false;
        try{await fs.copyFile(source,dest,constants.COPYFILE_EXCL);copied=true;}
        catch(copyError){if(copyError.code!=='EEXIST')throw copyError;}
        if(copied)await fs.utimes(dest,verified.stat.atime,verified.stat.mtime).catch(error=>{
          console.warn('Could not preserve the modification time for '+dest,error.message);
        });
      }
    }
  }
  const target=linked?await originalStat(dest):null;
  if(!(target?.ino&&sameStat(verified.stat,target))&&(await fingerprint(dest,destStat)).hash!==hash){
    throw Error('Destination contains a different file: '+dest);
  }
  if(verified){
    const current=await originalStat(source);
    if(!current||!sameStat(verified.stat,current))throw Error('The inbox file changed during the import.');
    await fs.unlink(source);
  }
}
function recordIssue(file,error){
  const issue={file:file?path.relative(inbox,file):'',message:error.message};
  run('INSERT INTO inbox_issues(file,message) VALUES(?,?)',issue.file,issue.message);
  issueCount++;
  lastError=issueText(issue);
  console.error(lastError);
}
async function scan(){
  if(processing) return;
  processing=true;
  inboxProgress={total:null,processed:0,imported:0,duplicates:0};
  try {
    run('DELETE FROM inbox_issues');
    issueCount=0;
    lastError='';
    const unfinished=all('SELECT id,source,rel,bytes,import_hash FROM media WHERE source IS NOT NULL ORDER BY id');
    const pendingSources=new Set(unfinished.map(row=>row.source));
    const candidates=[];
    for await(const file of walk(inbox,recordIssue)){
      if(pendingSources.has(file)||(!supported.test(file)&&!video.test(file)))continue;
      try{
        const stat=await originalStat(file);
        if(!stat)throw Error('File disappeared during the scan.');
        candidates.push({file,stat});
      }catch(error){recordIssue(file,error);}
    }
    inboxProgress.total=unfinished.length+candidates.length;
    for(const row of unfinished){
      try{await finishMove(row);inboxProgress.imported++;}
      catch(error){recordIssue(row.source,error);}
      finally{inboxProgress.processed++;}
    }
    if(candidates.length) await delay(2500);
    for(const {file,stat} of candidates){
      try{
        const verified=await fingerprint(file,stat);
        if(await hasDuplicate(verified)){
          await setAsideDuplicate(file,verified);
          inboxProgress.duplicates++;
        }else{
          await importFile(file,verified);
          inboxProgress.imported++;
        }
      }catch(error){recordIssue(file,error);}
      finally{inboxProgress.processed++;}
    }
    lastScan=new Date().toISOString();
  }catch(error){recordIssue('',error);}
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
async function body(req,limit=4096){
  req.setEncoding('utf8');
  let text='';
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    text+=chunk;
    if(text.length>limit){
      req.resume();
      throw Object.assign(Error('Request too large'),{code:'BODY_TOO_LARGE'});
    }
  }
  return JSON.parse(text);
}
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
  const label=q.get('label');
  if(label){parts.push('id IN (SELECT media FROM photo_labels WHERE label=?)');args.push(label);}
  if(q.get('collection')){parts.push('id IN (SELECT media FROM stars WHERE collection=?)');args.push(q.get('collection'));}
  return [parts.join(' AND '),args];
}
const listLabels=()=>all('SELECT id,name FROM labels ORDER BY name_key');
const photoLabelFields=`(SELECT json_group_array(json_object('id',l.id,'name',l.name) ORDER BY l.name_key)
  FROM photo_labels pl JOIN labels l ON l.id=pl.label WHERE pl.media=m.id) labels`;
const photoRows=rows=>rows.map(row=>({...row,name:path.basename(row.rel),labels:JSON.parse(row.labels)}));
const validIds=ids=>Array.isArray(ids)&&ids.every(id=>Number.isSafeInteger(id)&&id>0);
const selectedPhotos=ids=>all(`SELECT id FROM media WHERE ${activePhoto}
  AND id IN (SELECT value FROM json_each(?))`,ids).map(row=>row.id);
const collectionNameError='Enter a name with 1–80 characters.';
const duplicateCollectionError='That collection already exists.';
const insertCollection=name=>get(`INSERT OR IGNORE INTO collections(id,name)
  SELECT CAST(value AS INTEGER)+1,? FROM library_info WHERE key='last_collection_id' RETURNING id`,name);
async function editCollection(req,res,id){
  const input=(await body(req))?.name;
  const name=typeof input==='string'?input.trim():'';
  if(!name||name.length>80)return json(res,{error:collectionNameError},400);
  if(id!==undefined&&!get('SELECT id FROM collections WHERE id=?',id))return json(res,{error:'Collection unavailable.'},404);
  const collection=id===undefined?insertCollection(name):
    get('UPDATE OR IGNORE collections SET name=? WHERE id=? RETURNING id,name',name,id);
  return collection?json(res,collection):json(res,{error:duplicateCollectionError},409);
}
function deleteCollection(res,id){
  db.exec('BEGIN IMMEDIATE');
  try{
    if(!get('SELECT id FROM collections WHERE id=?',id)){
      db.exec('ROLLBACK');
      return json(res,{error:'Collection unavailable.'},404);
    }
    if(!get('SELECT id FROM collections WHERE id<>? LIMIT 1',id)){
      db.exec('ROLLBACK');
      return json(res,{error:'Create another collection before deleting the last one.'},409);
    }
    run('DELETE FROM stars WHERE collection=?',id);
    run('DELETE FROM collections WHERE id=?',id);
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  search.invalidate();
  return json(res,{ok:true});
}
async function removePhotosFromCollection(req,res){
  const {photoIds,collectionId}=(await body(req,1024*1024))??{};
  if(!validIds(photoIds)||!photoIds.length||!Number.isSafeInteger(collectionId)||collectionId<=0){
    return json(res,{error:'Invalid photo or collection selection.'},400);
  }
  if(!get('SELECT id FROM collections WHERE id=?',collectionId))return json(res,{error:'Collection unavailable.'},404);
  const {changes:removed}=run(`DELETE FROM stars WHERE collection=? AND media IN (
    SELECT id FROM media WHERE ${activePhoto} AND id IN (SELECT value FROM json_each(?))
  )`,collectionId,JSON.stringify(photoIds));
  if(removed)search.invalidate();
  return json(res,{removed});
}
async function addPhotoCollections(req,res){
  const {photoIds,collectionIds=[],newName=''}=(await body(req,1024*1024))??{};
  if(!validIds(photoIds)||!photoIds.length||!validIds(collectionIds)){
    return json(res,{error:'Invalid photo or collection selection.'},400);
  }
  if(typeof newName!=='string'||newName.trim().length>80)return json(res,{error:collectionNameError},400);
  const name=newName.trim(),photos=[...new Set(photoIds)],collections=[...new Set(collectionIds)];
  if(!collections.length&&!name)return json(res,{error:'Choose a collection or enter a new collection name.'},400);
  const ids=JSON.stringify(photos);
  let added;
  db.exec('BEGIN IMMEDIATE');
  try{
    const {count}=get('SELECT count(*) count FROM collections WHERE id IN (SELECT value FROM json_each(?))',JSON.stringify(collections));
    if(selectedPhotos(ids).length!==photos.length||count!==collections.length){
      db.exec('ROLLBACK');
      return json(res,{error:'Some selected photos or collections are no longer available. Make a new selection and try again.'},409);
    }
    if(name){
      const collection=insertCollection(name);
      if(!collection){
        db.exec('ROLLBACK');
        return json(res,{error:duplicateCollectionError},409);
      }
      collections.push(collection.id);
    }
    added=run(`INSERT OR IGNORE INTO stars(collection,media)
      SELECT collections.value,photos.value FROM json_each(?) collections CROSS JOIN json_each(?) photos`,
    JSON.stringify(collections),ids).changes;
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  if(added)search.invalidate();
  return json(res,{added});
}
const labelNameError='Enter a label name with 1–80 characters.';
function validLabelName(input){
  const name=typeof input==='string'?input.trim().normalize('NFC'):'';
  return name.length<=80?name:'';
}
async function editLabel(req,res,id){
  if(req.method==='DELETE'){
    if(!run('DELETE FROM labels WHERE id=?',id).changes)return json(res,{error:'Label unavailable.'},404);
    search.invalidate();
    return json(res,{ok:true});
  }
  const {name:input}=(await body(req))??{};
  const name=validLabelName(input);
  if(!name)return json(res,{error:labelNameError},400);
  const key=nameKey(name);
  if(id!==undefined&&!get('SELECT id FROM labels WHERE id=?',id))return json(res,{error:'Label unavailable.'},404);
  const result=id===undefined?run('INSERT OR IGNORE INTO labels(name,name_key) VALUES(?,?)',name,key)
    :run('UPDATE OR IGNORE labels SET name=?,name_key=? WHERE id=?',name,key,id);
  if(!result.changes)return json(res,{error:'That label already exists.'},409);
  return json(res,{id:id??Number(result.lastInsertRowid),name},id===undefined?201:200);
}
function csvFilenames(csv){
  const text=csv.replace(/^\uFEFF/,'');
  const row=/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(?:\r\n|\r|\n|$)/y;
  const filenames=new Map();
  let offset=0,record=0,first=true;
  while(offset<text.length){
    record++;
    row.lastIndex=offset;
    const match=row.exec(text);
    if(!match||match[0].includes('\0'))throw Error(`CSV record ${record} must contain one filename. Enclose filenames with commas or quotes in double quotes and double any quotes inside them.`);
    offset=row.lastIndex;
    const [,quoted,plain]=match;
    const filename=quoted===undefined?plain:quoted.replaceAll('""','"');
    if(!filename.trim())continue;
    const isHeader=first&&nameKey(filename.trim())==='filename';
    first=false;
    const key=nameKey(filename);
    if(!isHeader&&!filenames.has(key))filenames.set(key,filename);
  }
  if(!filenames.size)throw Error('Add at least one filename to the CSV.');
  return filenames;
}
async function importPhotoLabel(req,res){
  let input;
  try{input=await body(req,5*1024*1024);}
  catch(error){
    if(error.code==='BODY_TOO_LARGE')return json(res,{error:'Split the CSV into smaller files and import them separately.'},413);
    if(error instanceof SyntaxError)return json(res,{error:'Choose a valid CSV file.'},400);
    throw error;
  }
  const name=validLabelName(input?.name);
  if(!name)return json(res,{error:labelNameError},400);
  if(typeof input.csv!=='string')return json(res,{error:'Choose a CSV file.'},400);
  let filenames;
  try{filenames=csvFilenames(input.csv);}
  catch(error){return json(res,{error:error.message},400);}

  db.exec('BEGIN IMMEDIATE');
  let result;
  try{
    const ids=[],matchedNames=new Set();
    for(const row of db.prepare(`SELECT id,filename_key(rel) key FROM media WHERE ${activePhoto}`).iterate()){
      if(!filenames.has(row.key))continue;
      ids.push(row.id);
      matchedNames.add(row.key);
    }
    let label=null,applied=0;
    if(ids.length){
      const key=nameKey(name);
      label=get('SELECT id,name FROM labels WHERE name_key=?',key)
        ??get('INSERT INTO labels(name,name_key) VALUES(?,?) RETURNING id,name',name,key);
      applied=run(`INSERT OR IGNORE INTO photo_labels(media,label)
        SELECT value,? FROM json_each(?)`,label.id,JSON.stringify(ids)).changes;
    }
    const unmatched=[];
    for(const [key,filename] of filenames)if(!matchedNames.has(key))unmatched.push(filename);
    result={label,matched:ids.length,applied,unmatched};
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  if(result.applied)search.invalidate();
  return json(res,result);
}
async function editPhotoLabels(req,res,summary){
  const {photoIds,add=[],remove=[]}=(await body(req,1024*1024))??{};
  if(!validIds(photoIds)||!photoIds.length||!validIds(add)||!validIds(remove))return json(res,{error:'Invalid photo or label selection.'},400);
  const uniquePhotos=new Set(photoIds);
  const ids=JSON.stringify([...uniquePhotos]);
  if(summary){
    const available=selectedPhotos(ids);
    const labels=all(`SELECT l.id,l.name,coalesce(assigned.count,0) count FROM labels l LEFT JOIN (
      SELECT label,count(*) count FROM photo_labels WHERE media IN (SELECT value FROM json_each(?)) GROUP BY label
    ) assigned ON assigned.label=l.id ORDER BY l.name_key`,JSON.stringify(available));
    return json(res,{photoIds:available,labels});
  }
  const added=new Set(add),removed=new Set(remove);
  if([...removed].some(id=>added.has(id)))return json(res,{error:'A label can only be added or removed in one batch.'},400);
  let changed;
  db.exec('BEGIN IMMEDIATE');
  try{
    const available=selectedPhotos(ids);
    const wanted=[...added,...removed];
    const {count}=get('SELECT count(*) count FROM labels WHERE id IN (SELECT value FROM json_each(?))',JSON.stringify(wanted));
    if(available.length!==uniquePhotos.size||count!==wanted.length){
      db.exec('ROLLBACK');
      return json(res,{error:'Some photos or labels are no longer available. Reopen Edit labels and try again.'},409);
    }
    const inserted=run(`INSERT OR IGNORE INTO photo_labels(media,label)
      SELECT photos.value,labels.value FROM json_each(?) photos CROSS JOIN json_each(?) labels`,ids,JSON.stringify([...added]));
    const deleted=run(`DELETE FROM photo_labels WHERE media IN (SELECT value FROM json_each(?))
      AND label IN (SELECT value FROM json_each(?))`,ids,JSON.stringify([...removed]));
    changed=inserted.changes||deleted.changes;
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  if(changed)search.invalidate();
  return json(res,{ok:true});
}
let changingBin=false,buildingExports=0;
const binCount=()=>get('SELECT COUNT(*) n FROM media WHERE bin_state IS NOT NULL').n;
const setBinState=(id,state)=>{
  run('UPDATE media SET bin_state=? WHERE id=?',state,id);
  search.invalidate();
};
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
    // A fingerprint index scan fetches media rows out of order, which is slow on hard drives.
    const {count,videos}=get(`SELECT COUNT(*) FILTER(WHERE ${activePhoto}) AS count,
      COUNT(*) FILTER(WHERE video=1 AND source IS NULL) AS videos FROM media NOT INDEXED`);
    const cameras=all("SELECT DISTINCT coalesce(make,'') AS make,coalesce(model,'') AS model FROM media NOT INDEXED WHERE "+activePhoto+" AND (make<>'' OR model<>'') ORDER BY make,model");
    const months=all('SELECT DISTINCT substr(date,1,7) val FROM media NOT INDEXED WHERE '+activePhoto+' ORDER BY val DESC').map(x=>x.val);
    const makes=all("SELECT DISTINCT make FROM media NOT INDEXED WHERE "+activePhoto+" AND make<>'' ORDER BY make").map(x=>x.make);
    const models=all("SELECT DISTINCT model FROM media NOT INDEXED WHERE "+activePhoto+" AND model<>'' ORDER BY model").map(x=>x.model);
    return json(res,{collections:rows,count,binCount:binCount(),search:search.status(),cameras,labels:listLabels(),previewNamespace:namespace,videos,months,makes,models,...inboxStatus(),inbox,folder:photos,catalog});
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
  if(p==='/api/search/settings' && req.method==='POST'){
    const idleMinutes=(await body(req))?.idleMinutes;
    if(!search.updateIdleMinutes(idleMinutes))return json(res,{error:'Choose a valid search model timeout.'},400);
    return json(res,{idleMinutes});
  }
  if(p==='/api/search/retry' && req.method==='POST'){
    search.retry();
    return json(res,search.status(),202);
  }
  if(p==='/api/labels'&&req.method==='GET')return json(res,listLabels());
  if(p==='/api/labels'&&req.method==='POST')return editLabel(req,res);
  if(p==='/api/labels/import'&&req.method==='POST')return importPhotoLabel(req,res);
  const labelRoute=/^\/api\/labels\/([1-9]\d*)$/.exec(p);
  if(labelRoute&&['PATCH','DELETE'].includes(req.method))return editLabel(req,res,Number(labelRoute[1]));
  if(['/api/photo-labels','/api/photo-labels/summary'].includes(p)&&req.method==='POST'){
    return editPhotoLabels(req,res,p.endsWith('/summary'));
  }
  if(p==='/api/photos'){
    const grid=q.get('view')==='grid';
    const pageSize=Number(q.get('pageSize'));
    const limit=grid?([50,100,200,300,500,750,1000,1500,2000].includes(pageSize)?pageSize:200):60;
    const gridOffset=(index,total)=>Math.floor(Math.min(index,Math.max(0,total-1))/limit)*limit;
    const query=(q.get('query')||'').trim();
    if(query.length>300)return json(res,{error:'Use 300 characters or fewer.'},400);
    const byFilename=Boolean(query)&&q.get('searchBy')==='filename';
    const byLabel=Boolean(query)&&q.get('searchBy')==='label';
    let [where,args]=criteria(q);
    if(byFilename){
      where+=' AND instr(filename_key(rel),?)>0';
      args.push(nameKey(query));
    }
    if(byLabel){
      where+=' AND id IN (SELECT pl.media FROM labels l JOIN photo_labels pl ON pl.label=l.id WHERE instr(l.name_key,?)>0)';
      args.push(nameKey(query));
    }
    if(query&&!byFilename&&!byLabel){
      if(!search.configured())return json(res,{error:'Install the local search dependencies first.'},503);
      const {ids,snapshot}=await search.rank(query,where,args,q.get('snapshot'));
      const focus=Math.max(0,ids.indexOf(Number(q.get('focus'))));
      const requestedOffset=Math.max(0,Math.trunc(Number(q.get('offset')))||0);
      const offset=grid?gridOffset(q.has('focus')?focus:requestedOffset,ids.length)
        :q.has('focus')?Math.max(0,focus-10):Math.min(Math.max(0,ids.length-1),requestedOffset);
      const rows=all(`SELECT m.*,EXISTS(SELECT 1 FROM stars WHERE media=m.id AND collection=?) starred,${photoLabelFields}
        FROM json_each(?) page JOIN media m ON m.id=page.value ORDER BY page.key`,q.get('active')||1,JSON.stringify(ids.slice(offset,offset+limit)));
      return json(res,{total:ids.length,snapshot,offset,focus,modelReady:search.modelReady(),rows:photoRows(rows)});
    }
    const total=get('SELECT COUNT(*) n FROM media NOT INDEXED WHERE '+where,...args).n;
    const asc=q.get('sort')==='oldest',direction=asc?'ASC':'DESC';
    let offset=Math.max(0,Number(q.get('offset'))||0);
    let focus=0;
    if(q.has('focus')){
      const favorite=get('SELECT date,id FROM media NOT INDEXED WHERE '+where+' AND '+(q.get('focus')==='sample'?'rel LIKE ?':'id=?'),...args,q.get('focus')==='sample'?'%PXL_20250906_014937991.jpg':q.get('focus'));
      if(favorite){const op=asc?'<':'>';focus=get('SELECT COUNT(*) n FROM media NOT INDEXED WHERE '+where+' AND (date,id) '+op+' (?,?)',...args,favorite.date,favorite.id).n;offset=Math.max(0,focus-10);}
    }
    if(grid)offset=gridOffset(q.has('focus')?focus:offset,total);
    else offset=Math.min(offset,Math.max(0,total-1));
    const rows=all(`SELECT id,rel,date,make,model,w,h,aperture,exposure,iso,focal,bytes,
      EXISTS(SELECT 1 FROM stars WHERE media=m.id AND collection=?) starred,${photoLabelFields}
      FROM media m WHERE ${where} ORDER BY date ${direction},id ${direction} LIMIT ? OFFSET ?`,q.get('active')||1,...args,limit,offset);
    return json(res,{total,offset,focus,rows:photoRows(rows)});
  }
  if(p==='/api/collections'&&req.method==='POST')return editCollection(req,res);
  const collectionRoute=/^\/api\/collections\/([1-9]\d*)$/.exec(p);
  if(collectionRoute){
    const id=Number(collectionRoute[1]);
    if(req.method==='PATCH')return editCollection(req,res,id);
    if(req.method==='DELETE')return deleteCollection(res,id);
  }
  if(p==='/api/photo-collections'&&req.method==='POST')return addPhotoCollections(req,res);
  if(p==='/api/photo-collections/remove'&&req.method==='POST')return removePhotosFromCollection(req,res);
  if(p==='/api/star' && req.method==='POST'){
    const {collection,id,starred}=await body(req);
    if(!get('SELECT id FROM collections WHERE id=?',collection)||!get('SELECT id FROM media WHERE id=? AND '+activePhoto,id))return json(res,{error:'Photo or collection unavailable'},404);
    const result=starred?run('INSERT OR IGNORE INTO stars VALUES(?,?)',collection,id):run('DELETE FROM stars WHERE collection=? AND media=?',collection,id);
    if(result.changes)search.invalidate();
    return json(res,{ok:true});
  }
  if(p==='/api/inbox/status' && req.method==='GET')return json(res,inboxStatus());
  if(p==='/api/inbox/issues' && req.method==='GET'){
    const issues=all('SELECT file,message FROM inbox_issues ORDER BY id');
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});
    await pipeline(Readable.from(issues.map(issue=>issueText(issue)+'\n\n')),res);
    return;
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
  const assets={'/':['index.html','text/html'],'/library':['index.html','text/html'],'/settings':['index.html','text/html'],'/conny.webp':['conny.webp','image/webp'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css'],'/icon.svg':['icon.svg','image/svg+xml']};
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
        if(state.folder===photos && state.inbox===inbox && (!state.catalog||state.catalog===catalog) && Array.isArray(state.collections)){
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
