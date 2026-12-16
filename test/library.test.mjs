import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {Worker} from 'node:worker_threads';

async function until(check){
  const deadline=Date.now()+15000;
  while(Date.now()<deadline){
    const result=await check();
    if(result)return result;
    await delay(50);
  }
  throw Error('The server did not reach the expected state');
}

test('a split library keeps its catalog and survives failed and interrupted imports',async t=>{
  const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'photo-manager-test-'));
  let child;
  async function stop(){
    if(!child||child.exitCode!==null||child.signalCode!==null)return;
    const exited=once(child,'exit');
    child.kill();
    await exited;
  }
  t.after(async()=>{
    await stop();
    await fs.rm(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const app=path.join(scratch,'app');
  await fs.mkdir(app);
  for(const name of ['server.mjs','library-location.mjs','paths.mjs','semantic-search.mjs','semantic-ranker.mjs']){
    await fs.copyFile(new URL('../'+name,import.meta.url),path.join(app,name));
  }
  const catalogDir=path.join(scratch,'catalog');
  const catalog=path.join(catalogDir,'catalog.sqlite');
  const media=path.join(scratch,'media');
  const inbox=path.join(media,'Inbox');
  const originals=path.join(media,'Photos');
  const duplicates=path.join(media,'Duplicates');
  const listener=createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const {port}=listener.address();
  await new Promise(resolve=>listener.close(resolve));
  const env={...process.env,PHOTO_HOME:catalogDir,PHOTO_MEDIA_HOME:media,PORT:String(port),LOCALAPPDATA:path.join(scratch,'previews')};
  delete env.SIGLIP_PYTHON;
  const request=(route,options)=>fetch('http://127.0.0.1:'+port+'/api/'+route,{...options,signal:AbortSignal.timeout(5000)});
  async function api(route,body){
    const response=await request(route,body===undefined?{}:{method:'POST',body:JSON.stringify(body)});
    const data=await response.json();
    assert(response.ok,JSON.stringify(data));
    return data;
  }
  async function start(preload){
    const args=preload?['--import',pathToFileURL(preload).href]:[];
    child=spawn(process.execPath,[...args,path.join(app,'server.mjs')],{env,stdio:['ignore','ignore','pipe'],windowsHide:true});
    let errors='';
    child.stderr.on('data',chunk=>{errors=(errors+chunk).slice(-3000);});
    return until(()=>{
      if(child.exitCode!==null)throw Error(errors);
      return api('state').catch(()=>null);
    });
  }
  async function processInbox(){
    await api('inbox/process',{});
    return until(async()=>{const status=await api('inbox/status');return status.processing?false:status;});
  }

  const state=await start();
  assert.equal(state.catalog,catalog);
  assert.equal(state.folder,originals);
  assert.equal(state.search.idleMinutes,15);
  assert.deepEqual(await api('search/settings',{idleMinutes:30}),{idleMinutes:30});
  assert.equal((await request('search/settings',{method:'POST',body:JSON.stringify({idleMinutes:-1})})).status,400);
  assert.equal((await api('state')).search.idleMinutes,30);
  await assert.rejects(fs.stat(path.join(media,'catalog.sqlite')),{code:'ENOENT'});
  const sample=path.join(scratch,'sample.jpg');
  execFileSync('magick',['-size','40x30','xc:red',sample]);
  const photo=await fs.readFile(sample);
  const hash=createHash('sha256').update(photo).digest('hex');
  const copy=destination=>fs.copyFile(sample,destination);
  await copy(path.join(inbox,'1998-07-22 family.jpg'));
  const invalid=path.join(inbox,'2024-02-31 invalid.jpg');
  const olderPhoto=Buffer.concat([photo,Buffer.from('date fallback fixture')]);
  await fs.writeFile(invalid,olderPhoto);
  const mtime=new Date('2003-04-05T06:07:08Z');
  await fs.utimes(invalid,mtime,mtime);
  assert.equal((await processInbox()).inboxProgress.imported,2);
  const initial=(await api('photos?sort=oldest')).rows;
  assert.deepEqual(initial.map(row=>row.date),['1998-07-22T00:00:00','2003-04-05T06:07:08']);
  assert.deepEqual(await fs.readFile(path.join(originals,'1998','07','1998-07-22 family.jpg')),photo);
  await api('star',{collection:1,id:initial[0].id,starred:true});
  assert.equal(state.search.configured,false);
  const byFilename=(query,filters={})=>api('photos?'+new URLSearchParams({searchBy:'filename',query,...filters}));
  assert.deepEqual((await byFilename(' FAMILY.JPG ')).rows.map(row=>row.id),[initial[0].id]);
  assert.deepEqual((await byFilename('.JPG',{sort:'oldest',offset:'1'})).rows.map(row=>row.id),[initial[1].id]);
  assert.deepEqual((await byFilename('.jpg',{collection:'1',year:'1998'})).rows.map(row=>row.id),[initial[0].id]);
  assert.equal((await byFilename('.jpg',{collection:'1',year:'2003'})).total,0);
  assert.equal((await byFilename(path.join('1998','07'))).total,0);
  assert.equal((await byFilename('%')).total,0);
  assert.equal((await request('photos?query=family')).status,503);
  await stop();

  const legacy=new DatabaseSync(catalog);
  try{
    legacy.exec(`ALTER TABLE media DROP COLUMN import_hash; DROP TABLE inbox_issues;
      DROP INDEX media_fingerprints; ALTER TABLE media DROP COLUMN content_hash;
      DROP TRIGGER preserve_embedding_sequence; DELETE FROM library_info WHERE key='embedding_sequence';`);
  }finally{legacy.close();}

  const marker=path.join(scratch,'copied');
  const preload=path.join(scratch,'preload.mjs');
  const interrupted=path.join(inbox,'2005-02-28 interrupted.jpg');
  const interruptedPhoto=Buffer.concat([photo,Buffer.from('interrupted fixture')]);
  await fs.writeFile(preload,`import fs from 'node:fs/promises';
    const link=fs.link, unlink=fs.unlink;
    fs.link=(source,dest)=>{
      if(source===${JSON.stringify(interrupted)})throw Object.assign(Error('Cross-device test'),{code:'EXDEV'});
      return link(source,dest);
    };
    fs.unlink=async file=>{
      if(file!==${JSON.stringify(interrupted)})return unlink(file);
      await fs.writeFile(${JSON.stringify(marker)},'copied');
      await new Promise(()=>{});
    };`);
  await fs.writeFile(interrupted,interruptedPhoto);
  assert.equal((await start(preload)).search.idleMinutes,30);
  assert.deepEqual((await api('photos?collection=1')).rows.map(row=>row.id),[initial[0].id]);
  await api('inbox/process',{});
  await until(()=>fs.stat(marker).catch(()=>null));
  assert.deepEqual(await api('inbox/status'),{
    processing:true,lastError:'',lastScan:'',
    inboxProgress:{total:1,processed:0,imported:0,duplicates:0},
    issueCount:0,duplicatesFolder:duplicates
  });
  assert.equal((await api('state')).count,2);
  await stop();
  assert.deepEqual(await fs.readFile(interrupted),interruptedPhoto);
  assert.deepEqual(await fs.readFile(path.join(originals,'2005','02','2005-02-28 interrupted.jpg')),interruptedPhoto);
  await start();
  assert.equal((await processInbox()).inboxProgress.imported,1);
  assert.equal((await api('state')).count,3);
  await assert.rejects(fs.stat(interrupted),{code:'ENOENT'});
  await stop();

  const db=new DatabaseSync(catalog);
  try{
    const pending=db.prepare('INSERT INTO media(id,rel,source,date,video,bytes,import_hash) VALUES(?,?,?,?,0,?,?)');
    const addPending=(id,name,digest)=>pending.run(id,path.join('2003','04',name),path.join(inbox,name),'2003-04-05T10:00:00',photo.length,digest);
    addPending(10,'missing.jpg',null);
    addPending(11,'conflict.jpg',hash);
    addPending(12,'linked.jpg',hash);
    addPending(13,'removed.jpg',hash);
    addPending(14,'legacy.jpg',null);
    addPending(15,'ambiguous.jpg',null);
    db.exec("UPDATE library_info SET value=15 WHERE key='last_media_id'");
  }finally{db.close();}
  const target=name=>path.join(originals,'2003','04',name);
  const unrelated=Buffer.alloc(photo.length,42);
  await fs.writeFile(target('conflict.jpg'),unrelated);
  await copy(path.join(inbox,'conflict.jpg'));
  await copy(path.join(inbox,'linked.jpg'));
  await fs.link(path.join(inbox,'linked.jpg'),target('linked.jpg'));
  await copy(target('removed.jpg'));
  await copy(path.join(inbox,'legacy.jpg'));
  await copy(target('ambiguous.jpg'));
  await fs.writeFile(path.join(inbox,'2004-02-29 ready.jpg'),Buffer.concat([photo,Buffer.from('ready fixture')]));
  await fs.writeFile(path.join(inbox,'corrupt.jpg'),'broken jpeg');
  await start();
  const scanned=await processInbox();
  assert.equal((await api('state')).count,7);
  assert.deepEqual(scanned.inboxProgress,{total:8,processed:8,imported:4,duplicates:0});
  assert.equal(scanned.issueCount,4);
  assert.deepEqual(await fs.readFile(target('conflict.jpg')),unrelated);
  assert.deepEqual(await fs.readFile(path.join(inbox,'conflict.jpg')),photo);
  await assert.rejects(fs.stat(path.join(inbox,'linked.jpg')),{code:'ENOENT'});
  const results=(await api('photos')).rows;
  assert(results.some(row=>row.date==='2004-02-29T00:00:00'));
  assert(!results.some(row=>[10,11,15].includes(row.id)));
  assert.deepEqual((await api('photos?collection=1')).rows.map(row=>row.id),[initial[0].id]);
  await stop();
  assert.equal((await start()).issueCount,4);
  const report=await (await request('inbox/issues')).text();
  for(const name of ['missing.jpg','conflict.jpg','ambiguous.jpg','corrupt.jpg'])assert(report.includes(name));

  const folder=path.join(inbox,'Family');
  await fs.mkdir(folder);
  const renamed=path.join(folder,'Renamed.jpg');
  const sameName=path.join(folder,'1998-07-22 family.jpg');
  const newPhoto=Buffer.concat([photo,Buffer.from('new fixture'.padEnd(olderPhoto.length-photo.length))]);
  await fs.writeFile(renamed,olderPhoto);
  await fs.writeFile(sameName,newPhoto);
  const firstPass=await processInbox();
  assert.equal(firstPass.duplicatesFolder,duplicates);
  assert.equal(firstPass.inboxProgress.duplicates,1);
  assert.equal(firstPass.inboxProgress.imported,1);
  const countAfterFirstPass=(await api('state')).count;
  assert.deepEqual(await fs.readdir(folder),[]);
  assert.deepEqual(await fs.readFile(path.join(duplicates,'Renamed.jpg')),olderPhoto);
  assert.deepEqual(await fs.readFile(path.join(originals,'1998','07','1998-07-22 family (2).jpg')),newPhoto);

  await stop();
  await start();
  await fs.writeFile(renamed,olderPhoto);
  await fs.writeFile(sameName,newPhoto);
  const repeated=await processInbox();
  assert.equal(repeated.inboxProgress.duplicates,2);
  assert.equal(repeated.inboxProgress.imported,0);
  assert.equal((await api('state')).count,countAfterFirstPass);
  assert.deepEqual(await fs.readdir(folder),[]);
  assert.deepEqual((await fs.readdir(duplicates)).sort(),['1998-07-22 family.jpg','Renamed.jpg']);
});

test('the ranking worker honors filters, snapshots and compatible vectors',async t=>{
  const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'photo-ranking-test-'));
  const catalog=path.join(scratch,'catalog.sqlite');
  const db=new DatabaseSync(catalog);
  const vector=(...values)=>{
    const buffer=Buffer.alloc(values.length*4);
    values.forEach((value,i)=>buffer.writeFloatLE(value,i*4));
    return buffer;
  };
  db.exec(`CREATE TABLE media(id INTEGER PRIMARY KEY,video INTEGER,bin_state TEXT);
    INSERT INTO media VALUES(1,0,NULL),(2,0,NULL),(3,0,'binned'),(4,0,NULL),(5,0,NULL);
    CREATE TABLE photo_embeddings(seq INTEGER PRIMARY KEY,media_id INTEGER,model TEXT,vector BLOB);`);
  const insert=db.prepare("INSERT INTO photo_embeddings VALUES(?,?,'test',?)");
  insert.run(1,1,vector(0.5,0.5));
  insert.run(2,2,vector(1,0));
  insert.run(3,3,vector(1,0));
  insert.run(4,4,vector(1));
  insert.run(5,5,vector(1,0));
  db.close();
  const worker=new Worker(new URL('../semantic-ranker.mjs',import.meta.url),{workerData:catalog});
  t.after(async()=>{await worker.terminate();await fs.rm(scratch,{recursive:true,force:true});});
  const response=once(worker,'message');
  worker.postMessage({request:1,model:'test',where:'video=? AND bin_state IS NULL',args:[0],snapshot:4,vector:vector(1,0)});
  assert.deepEqual((await response)[0],{request:1,ids:[2,1]});
});
