import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Worker} from 'node:worker_threads';

const model = 'google/siglip2-giant-opt-patch16-384';
const defaultIdleMinutes = 15;
const idleOptions = [5, 15, 30, 60, 0];
const workerFile = fileURLToPath(new URL('./semantic_worker.py', import.meta.url));
const python = process.env.SIGLIP_PYTHON || fileURLToPath(new URL(
  process.platform === 'win32' ? './.venv/Scripts/python.exe' : './.venv/bin/python', import.meta.url));

function encoder(idleMinutes) {
  let child, waiting = [], idle, idleSince = null, ready = false;
  function stop(proc, error) {
    if (child !== proc) return;
    child = null;
    ready = false;
    idleSince = null;
    clearTimeout(idle);
    proc.kill();
    for (const pending of waiting.splice(0)) pending.reject(error);
  }
  function scheduleIdle() {
    clearTimeout(idle);
    if (idleSince === null || idleMinutes === 0) return;
    const proc = child;
    const remaining = idleMinutes * 60_000 - (performance.now() - idleSince);
    idle = setTimeout(() => stop(proc, new Error('Search worker idle')), remaining).unref();
  }
  function start() {
    const proc = spawn(python, ['-u', workerFile, model], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: {...process.env, PYTHONIOENCODING: 'utf-8', PYTORCH_ENABLE_MPS_FALLBACK: '1'}
    });
    child = proc;
    let diagnostic = '';
    proc.stderr.on('data', chunk => {
      diagnostic = (diagnostic + chunk).slice(-1500);
      process.stderr.write(chunk);
    });
    proc.on('error', error => stop(proc, error));
    proc.stdin.on('error', error => stop(proc, error));
    proc.on('close', () => stop(proc, new Error(diagnostic.trim().split(/\r?\n/).at(-1) || 'Search worker stopped.')));
    createInterface({input: proc.stdout}).on('line', line => {
      if (proc !== child) return;
      let pending;
      try {
        const reply = JSON.parse(line);
        if (reply.ready === true) {
          ready = true;
          return;
        }
        pending = waiting.shift();
        if (!pending) return;
        if (reply.error) throw Error(reply.error);
        const bytes = Buffer.from(reply.vector, 'base64');
        if (!bytes.length || bytes.length % 4) throw Error('Invalid search embedding');
        pending.resolve(bytes);
      } catch (error) { (pending ?? waiting.shift())?.reject(error); }
      if (!waiting.length) {
        idleSince = performance.now();
        scheduleIdle();
      }
    });
  }
  process.once('exit', () => child?.kill());
  const embed = request => new Promise((resolve, reject) => {
    clearTimeout(idle);
    idleSince = null;
    if (!child) start();
    waiting.push({resolve, reject});
    child.stdin.write(JSON.stringify(request) + '\n');
  });
  return {
    embed, modelReady: () => ready,
    setIdleMinutes(minutes) {
      idleMinutes = minutes;
      scheduleIdle();
    }
  };
}

function rankingWorker(catalog) {
  let worker,lastRequest=0;
  const waiting=new Map();
  function start() {
    const thread=new Worker(new URL('./semantic-ranker.mjs',import.meta.url),{workerData:catalog});
    const failed=error=>{
      if(worker!==thread)return;
      worker=null;
      for(const request of waiting.values())request.reject(error);
      waiting.clear();
    };
    thread.on('error',failed);
    thread.on('exit',code=>failed(Error('Search ranking worker stopped ('+code+').')));
    thread.on('message',({request,ids,error})=>{
      const job=waiting.get(request);
      waiting.delete(request);
      if(!waiting.size)thread.unref();
      if(error)job?.reject(Error(error));
      else job?.resolve(ids);
    });
    return thread;
  }
  return data=>new Promise((resolve,reject)=>{
    worker??=start();
    worker.ref();
    const request=++lastRequest;
    waiting.set(request,{resolve,reject});
    try{worker.postMessage({...data,request});}
    catch(error){
      waiting.delete(request);
      if(!waiting.size)worker.unref();
      reject(error);
    }
  });
}

function cached(cache,key,limit,load) {
  let result=cache.get(key);
  if(result)cache.delete(key);
  else result=load().catch(error=>{
    if(cache.get(key)===result)cache.delete(key);
    throw error;
  });
  cache.set(key,result);
  if(cache.size>limit)cache.delete(cache.keys().next().value);
  return result;
}

export function semanticSearch(db, preview, catalog) {
  const storedIdleMinutes = Number(db.prepare("SELECT value FROM library_info WHERE key='search_idle_minutes'").get()?.value);
  let idleMinutes = idleOptions.includes(storedIdleMinutes) ? storedIdleMinutes : defaultIdleMinutes;
  const saveIdleMinutes = db.prepare(`INSERT INTO library_info(key,value) VALUES('search_idle_minutes',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
  const {embed, modelReady, setIdleMinutes} = encoder(idleMinutes);
  const rankInWorker=rankingWorker(catalog);
  db.exec(`CREATE TABLE IF NOT EXISTS photo_embeddings(
    seq INTEGER PRIMARY KEY, media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    model TEXT NOT NULL, vector BLOB NOT NULL, UNIQUE(model,media_id));
    CREATE INDEX IF NOT EXISTS embeddings_by_sequence ON photo_embeddings(model,seq);
    INSERT OR IGNORE INTO library_info SELECT 'embedding_sequence',coalesce(max(seq),0) FROM photo_embeddings;
    CREATE TRIGGER IF NOT EXISTS preserve_embedding_sequence AFTER INSERT ON photo_embeddings BEGIN
      UPDATE library_info SET value=NEW.seq WHERE key='embedding_sequence' AND CAST(value AS INTEGER)<NEW.seq;
    END;`);
  const pending = db.prepare(`SELECT id,rel FROM media WHERE id>? AND video=0 AND source IS NULL AND bin_state IS NULL
    AND NOT EXISTS(SELECT 1 FROM photo_embeddings WHERE model=? AND media_id=media.id)
    ORDER BY id LIMIT 1`);
  const save = db.prepare(`INSERT OR IGNORE INTO photo_embeddings(seq,media_id,model,vector)
    SELECT (SELECT CAST(value AS INTEGER)+1 FROM library_info WHERE key='embedding_sequence'),id,?,? FROM media WHERE id=?`);
  const summary = db.prepare(`SELECT count(*) FILTER(WHERE bin_state IS NULL) AS "indexed",
    coalesce(max(seq),0) snapshot FROM photo_embeddings JOIN media ON media.id=media_id WHERE photo_embeddings.model=?`);
  let indexing = false, cursor = 0, error = '', skipped = 0, stopped = false;
  const configured = () => Boolean(process.env.SIGLIP_PYTHON || existsSync(python));
  async function index(startId) {
    if (startId) cursor = Math.min(cursor, startId - 1);
    if (indexing || stopped || !configured()) return;
    indexing = true;
    try {
      for (;;) {
        const row = pending.get(cursor, model);
        if (!row) break;
        cursor = row.id;
        let file;
        try { file = await preview(row, 960, 3); }
        catch (e) {
          if(e.code!=='PHOTO_UNAVAILABLE'){skipped++; console.error('Could not index', row.rel, e.message);}
          continue;
        }
        try { save.run(model,await embed({image:file}),row.id); }
        catch (e) {
          if(db.prepare('SELECT id FROM media WHERE id=? AND bin_state IS NULL').get(row.id))throw e;
        }
      }
    } catch (e) { error = e.message; stopped = true; }
    finally { indexing = false; }
  }
  const rankings=new Map(), queryVectors=new Map();
  let revision=0;
  const latestEmbedding=db.prepare('SELECT seq FROM photo_embeddings WHERE model=? ORDER BY seq DESC LIMIT 1');
  async function rank(text,where,args,requestedSnapshot) {
    for(;;){
      const current=latestEmbedding.get(model)?.seq||0;
      const snapshot=requestedSnapshot===null?current:Math.min(current,Math.max(0,Math.trunc(Number(requestedSnapshot))||0));
      if(!snapshot)return {ids:[],snapshot};
      const startedAt=revision;
      const key=JSON.stringify([text,where,args,snapshot]);
      const ids=await cached(rankings,key,12,async()=>{
        const vector=await cached(queryVectors,text,16,()=>embed({text}));
        return rankInWorker({model,where,args,snapshot,vector});
      });
      if(startedAt===revision)return {ids,snapshot};
    }
  }
  return {
    configured, modelReady, index, rank,
    invalidate(){revision++;rankings.clear();},
    status: () => ({...summary.get(model), configured: configured(), modelReady: modelReady(), idleMinutes, indexing, skipped, error}),
    updateIdleMinutes(minutes) {
      if (!idleOptions.includes(minutes)) return false;
      saveIdleMinutes.run(minutes);
      idleMinutes = minutes;
      setIdleMinutes(minutes);
      return true;
    },
    retry() {
      if (!indexing) { cursor = 0; error = ''; skipped = 0; stopped = false; void index(); }
    }
  };
}
