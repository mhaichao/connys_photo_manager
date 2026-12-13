import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const setting = fileURLToPath(new URL('./.photo-library', import.meta.url));
const defaultLibrary = fileURLToPath(new URL('./library', import.meta.url));

export async function libraryLocation() {
  if (process.env.PHOTO_HOME) return path.resolve(process.env.PHOTO_HOME);
  try {
    const saved = (await fs.readFile(setting, 'utf8')).trimEnd();
    if (!path.isAbsolute(saved)) throw new Error('Set a valid library location with npm run library -- "folder".');
    return saved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return defaultLibrary;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [folder, ...extra] = process.argv.slice(2);
  if (folder === undefined) {
    console.log(await libraryLocation());
  } else if (!folder.trim() || extra.length) {
    console.error('Usage: npm run library -- "path to photo library"');
    process.exitCode = 1;
  } else {
    const location = path.resolve(folder);
    await fs.mkdir(location, {recursive:true});
    const temporary = setting + '.' + randomUUID();
    try {
      await fs.writeFile(temporary, location + '\n');
      await fs.rename(temporary, setting);
    } finally {
      await fs.rm(temporary, {force:true});
    }
    console.log('Saved library folder: ' + location);
    console.log(process.env.PHOTO_HOME ? 'PHOTO_HOME overrides this setting while it is set.' : 'Start or restart the server to use this folder.');
  }
}
