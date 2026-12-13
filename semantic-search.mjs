import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const model = 'google/siglip2-giant-opt-patch16-384';
const workerFile = fileURLToPath(new URL('./semantic_worker.py', import.meta.url));
const python = process.env.SIGLIP_PYTHON || fileURLToPath(new URL(
  process.platform === 'win32' ? './.venv/Scripts/python.exe' : './.venv/bin/python', import.meta.url));

function encoder() {
  let child, waiting = [], idle;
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
    const stop = error => {
      if (child !== proc) return;
      child = null;
      clearTimeout(idle);
      proc.kill();
      for (const pending of waiting.splice(0)) pending.reject(error);
    };
    proc.on('error', stop);
    proc.stdin.on('error', stop);
    proc.on('close', () => stop(new Error(diagnostic.trim().split(/\r?\n/).at(-1) || 'Search worker stopped.')));
    createInterface({input: proc.stdout}).on('line', line => {
      if (proc !== child) return;
      const pending = waiting.shift();
      if (!pending) return;
      try {
        const reply = JSON.parse(line);
        if (reply.error) throw Error(reply.error);
        const bytes = Buffer.from(reply.vector, 'base64');
        if (!bytes.length || bytes.length % 4) throw Error('Invalid search embedding');
        pending.resolve(bytes);
      } catch (error) { pending.reject(error); }
      if (!waiting.length) idle = setTimeout(() => stop(new Error('Search worker idle')), 300_000).unref();
    });
  }
  process.once('exit', () => child?.kill());
  return request => new Promise((resolve, reject) => {
    clearTimeout(idle);
    if (!child) start();
    waiting.push({resolve, reject});
    child.stdin.write(JSON.stringify(request) + '\n');
  });
}

export function semanticSearch(db, preview) {
  const embed = encoder();
  db.exec(`CREATE TABLE IF NOT EXISTS photo_embeddings(
    seq INTEGER PRIMARY KEY, media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    model TEXT NOT NULL, vector BLOB NOT NULL, UNIQUE(model,media_id))`);
  const pending = db.prepare(`SELECT id,rel FROM media WHERE id>? AND video=0 AND source IS NULL AND bin_state IS NULL
    AND NOT EXISTS(SELECT 1 FROM photo_embeddings WHERE model=? AND media_id=media.id)
    ORDER BY id LIMIT 1`);
  const save = db.prepare('INSERT OR IGNORE INTO photo_embeddings(media_id,model,vector) SELECT id,?,? FROM media WHERE id=?');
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
        try { save.run(model, await embed({image: file}), row.id); }
        catch (e) {
          if(db.prepare('SELECT id FROM media WHERE id=? AND bin_state IS NULL').get(row.id))throw e;
        }
      }
    } catch (e) { error = e.message; stopped = true; }
    finally { indexing = false; }
  }
  let queryVector;
  db.function('photo_similarity', bytes => {
    const values = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let score = 0;
    for (let i = 0; i < queryVector.length; i++) score += values.getFloat32(i * 4, true) * queryVector[i];
    return score;
  });
  async function rank(text, where, args, snapshot) {
    const current = summary.get(model).snapshot;
    if (!current) return {ids: [], snapshot: current};
    snapshot = snapshot === null ? current : Math.min(current, Math.max(0, Number(snapshot) || 0));
    const vector = await embed({text});
    queryVector = Float32Array.from({length: vector.length / 4}, (_, i) => vector.readFloatLE(i * 4));
    const ranked = db.prepare(`SELECT id FROM media JOIN
      (SELECT media_id,vector FROM photo_embeddings WHERE model=? AND seq<=?) e ON e.media_id=media.id
      WHERE ${where} ORDER BY photo_similarity(e.vector) DESC,id LIMIT 100`)
      .all(model, snapshot, ...args);
    return {ids: ranked.map(row => row.id), snapshot};
  }
  return {
    index, rank,
    status: () => ({...summary.get(model), configured: configured(), indexing, skipped, error}),
    retry() {
      if (!indexing) { cursor = 0; error = ''; skipped = 0; stopped = false; void index(); }
    }
  };
}
