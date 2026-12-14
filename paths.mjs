import fs from 'node:fs/promises';
import path from 'node:path';

import {libraryLocations} from './library-location.mjs';

export const {root,mediaRoot} = await libraryLocations();
export const inbox = path.join(mediaRoot, 'Inbox');
export const photos = path.join(mediaRoot, 'Photos');
export const duplicates = path.join(mediaRoot, 'Duplicates');
export const bin = path.join(mediaRoot, 'Bin');
export const cache = path.join(root, '.cache');
export const video = /\.(mp4|mov|m4v|avi|mkv|webm|mts|m2ts|3gp)$/i;
export const supported = /\.(jpe?g|png|webp|tiff?|heic|heif|avif)$/i;

export async function* walk(dir,onError) {
  let items;
  try { items=await fs.readdir(dir,{withFileTypes:true}); }
  catch(error){
    if(!onError)throw error;
    onError(dir,error);
    return;
  }
  for (const item of items) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) yield* walk(file,onError);
    else if (item.isFile()) yield file;
  }
}
