import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const setting = fileURLToPath(new URL('./.photo-library', import.meta.url));
const defaultLibrary = fileURLToPath(new URL('./library', import.meta.url));
const exec=promisify(execFile);
const unc=/^(?:\\\\\?\\UNC\\|\\\\[^?.])/i;
const remoteLibraryError='Choose a local library folder and pass the network share with --media or PHOTO_MEDIA_HOME.';

export async function assertLocalLibrary(folder) {
  if (process.platform!=='win32' && process.platform!=='darwin') return;
  if (process.platform==='win32' && unc.test(folder)) throw new Error(remoteLibraryError);
  let ancestor=folder;
  for (;;) {
    try { ancestor=await fs.realpath(ancestor);break; }
    catch(error) {
      const parent=path.dirname(ancestor);
      if (error.code!=='ENOENT' || parent===ancestor) break;
      ancestor=parent;
    }
  }
  let remote;
  if (process.platform==='win32') {
    remote=unc.test(ancestor);
    if (!remote) {
      const {stdout}=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',
        "[IO.DriveInfo]::GetDrives() | Where-Object DriveType -eq Network | ForEach-Object Name"],{windowsHide:true});
      const mapped=new Set(stdout.trim().toUpperCase().split(/\r?\n/));
      remote=[folder,ancestor].some(dir=>mapped.has(path.parse(dir.replace(/^\\\\\?\\/,'')).root.toUpperCase()));
    }
  } else {
    const {stdout}=await exec('/sbin/mount',[]);
    const mounts=stdout.split('\n').flatMap(line=>{
      const match=line.match(/^(.+?) on (.+) \(([^,)]+)/);
      return match&&match[2]&&(ancestor===match[2]||ancestor.startsWith(match[2].replace(/\/$/,'')+'/'))?[match]:[];
    }).sort((a,b)=>b[2].length-a[2].length);
    const mount=mounts[0];
    remote=mount&&(/^(smbfs|afpfs|nfs|webdav|sshfs)$/i.test(mount[3]) || /^(\/\/|[^/]+:\/)/.test(mount[1]));
  }
  if (remote) throw new Error(remoteLibraryError);
}

export async function libraryLocations() {
  let savedRoot=defaultLibrary,savedMedia;
  try {
    [savedRoot,savedMedia]=(await fs.readFile(setting, 'utf8')).trimEnd().split(/\r?\n/);
    if (!path.isAbsolute(savedRoot) || (savedMedia && !path.isAbsolute(savedMedia))) {
      throw new Error('Set a valid library location with npm run library -- "folder".');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const root=path.resolve(process.env.PHOTO_HOME || savedRoot);
  const mediaRoot=path.resolve(process.env.PHOTO_MEDIA_HOME || (process.env.PHOTO_HOME ? root : savedMedia || root));
  return {root,mediaRoot};
}

export async function libraryLocation() {
  return (await libraryLocations()).root;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [folder, option, media, ...extra] = process.argv.slice(2);
  if (folder === undefined) {
    const {root,mediaRoot}=await libraryLocations();
    console.log(root);
    if (mediaRoot!==root) console.log('Media folder: '+mediaRoot);
  } else if (!folder.trim() || (option!==undefined && (option!=='--media' || !media?.trim())) || extra.length) {
    console.error('Usage: npm run library -- "local library folder" [--media "media folder"]');
    process.exitCode = 1;
  } else {
    const location = path.resolve(folder);
    const mediaLocation = media && path.resolve(media);
    await assertLocalLibrary(location);
    await fs.mkdir(location, {recursive:true});
    if (mediaLocation) await fs.mkdir(mediaLocation,{recursive:true});
    const temporary = setting + '.' + randomUUID();
    try {
      await fs.writeFile(temporary, [location,mediaLocation].filter(Boolean).join('\n')+'\n');
      await fs.rename(temporary, setting);
    } finally {
      await fs.rm(temporary, {force:true});
    }
    console.log('Saved library folder: ' + location);
    if (mediaLocation) console.log('Saved media folder: '+mediaLocation);
    console.log(process.env.PHOTO_HOME || process.env.PHOTO_MEDIA_HOME ? 'Environment variables override saved locations while set.' : 'Start or restart the server to use these settings.');
  }
}
