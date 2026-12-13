import fs from 'node:fs/promises';
import path from 'node:path';

import {libraryLocation} from './library-location.mjs';

export const root = await libraryLocation();
export const inbox = path.join(root, 'Inbox');
export const photos = path.join(root, 'Photos');
export const bin = path.join(root, 'Bin');
export const cache = path.join(root, '.cache');
export const video = /\.(mp4|mov|m4v|avi|mkv|webm|mts|m2ts|3gp)$/i;
export const supported = /\.(jpe?g|png|webp|tiff?|heic|heif|avif)$/i;

export async function* walk(dir) {
  for (const item of await fs.readdir(dir, {withFileTypes:true})) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) yield* walk(file);
    else if (item.isFile()) yield file;
  }
}
