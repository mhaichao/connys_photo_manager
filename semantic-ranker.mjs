import {DatabaseSync} from 'node:sqlite';
import {parentPort,workerData} from 'node:worker_threads';

const db=new DatabaseSync(workerData,{readOnly:true});
db.exec('PRAGMA busy_timeout=5000');
let query;
db.function('photo_similarity',bytes=>{
  const values=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let score=0;
  for(let i=0;i<query.length;i++)score+=values.getFloat32(i*4,true)*query[i];
  return score;
});

parentPort.on('message',({request,model,where,args,snapshot,vector})=>{
  try{
    const view=new DataView(vector.buffer,vector.byteOffset,vector.byteLength);
    query=Float32Array.from({length:vector.byteLength/4},(_,i)=>view.getFloat32(i*4,true));
    const rows=db.prepare(`SELECT id FROM media JOIN
      (SELECT media_id,vector FROM photo_embeddings WHERE model=? AND seq<=? AND length(vector)=?) e ON e.media_id=media.id
      WHERE ${where} ORDER BY photo_similarity(e.vector) DESC,id LIMIT 100`)
      .all(model,snapshot,vector.byteLength,...args);
    parentPort.postMessage({request,ids:rows.map(row=>row.id)});
  }catch(error){parentPort.postMessage({request,error:error.message});}
});
