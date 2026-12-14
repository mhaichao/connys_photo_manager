import fs from 'node:fs/promises';
import path from 'node:path';
import {inbox,root,walk,supported,video} from './paths.mjs';
await Promise.all([root,inbox].map(dir=>fs.mkdir(dir,{recursive:true})));
const marker=path.join(root,'.test-imported');
if (await fs.stat(marker).catch(()=>null)) {
  console.log('Test set already imported.');
} else {
  let count=0;
  for await (const file of walk('test_photos')) {
    if (!supported.test(file) && !video.test(file)) continue;
    const target=path.join(inbox,path.relative('test_photos',file));
    await fs.mkdir(path.dirname(target),{recursive:true});
    try { await fs.link(file,target); }
    catch(e) { if(e.code!=='EEXIST') await fs.copyFile(file,target,1); }
    count++;
  }
  await fs.writeFile(marker,String(count));
  console.log('Staged '+count+' test files in Inbox.');
}
