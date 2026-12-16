const $=id=>document.getElementById(id);
const shapes={
 library:'<rect x="3" y="5" width="18" height="15" rx="2"/><circle cx="8" cy="10" r="1.5"/><path d="m4 18 5-5 4 3 3-5 5 6"/>',
 layers:'<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
 bin:'<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
 import:'<path d="M12 15V3m-4 4 4-4 4 4M4 14v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5"/>',
 download:'<path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/>',
 star:'<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/>',
 down:'<path d="m6 9 6 6 6-6"/>',plus:'<path d="M12 5v14M5 12h14"/>',
 filter:'<path d="M3 6h8m4 0h6M3 12h2m4 0h12M3 18h11m4 0h3"/><circle cx="13" cy="6" r="2"/><circle cx="7" cy="12" r="2"/><circle cx="16" cy="18" r="2"/>',
 settings:'<path d="M4 6h9m4 0h3M4 12h3m4 0h9M4 18h9m4 0h3"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="15" cy="18" r="2"/>',
 focus:'<path d="M8 3H4v5m12-5h4v5M4 16v5h4m8 0h4v-5"/><circle cx="12" cy="12" r="3"/>',
 grid:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
 expand:'<path d="M14 3h7v7m-7 0 7-7M10 21H3v-7m7 0-7 7"/>',left:'<path d="m15 5-7 7 7 7"/>',right:'<path d="m9 5 7 7-7 7"/>',
 info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v.5"/>',camera:'<path d="M3 7h4l2-3h6l2 3h4v13H3z"/><circle cx="12" cy="13" r="4"/>',
 film:'<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M7 5v14M17 5v14M2 10h5m-5 4h5m10-4h5m-5 4h5"/>'
};
function icons(){document.querySelectorAll('i[data-i]:empty').forEach(i=>i.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true">'+shapes[i.dataset.i]+'</svg>');}
icons();
const settingsForm=$('settingsForm');
const settingFields=Array.from(settingsForm.querySelectorAll('select[name]'));
const searchIdleField=$('searchIdleMinutes');
let savedSearchIdleMinutes;
const preferences={};
for(const field of settingFields){
 const saved=localStorage.getItem(field.name);
 preferences[field.name]=Array.from(field.options).some(option=>option.value===saved)?saved:field.value;
}
let state={},active=Number(localStorage.active)||1,viewCol=active,collections=false,mode=preferences.startupView,pos=0,total=0,pageStart=0,items=new Map(),version=0,busyStar=false;
const gridPageSize=()=>Number(preferences.gridPageSize);
let settingsOpen=false;
let snapshot=null;
let collectionPreview;
const params={query:'',searchBy:preferences.searchMethod,camera:'',year:'',month:'',sort:preferences.photoOrder};
const filterIds=['camera','year','month'];
$('sort').value=params.sort;
const dialog=$('dialog');
const binDialog=$('binDialog');
let movingToBin=false,binBusy=false,binOffset=0;
let loadingPhotos=false,renderedPhoto=null;
let searchError='';
let timer;
function toast(s){$('toast').textContent=s;$('toast').style.display='block';clearTimeout(timer);timer=setTimeout(()=>$('toast').style.display='none',2700);}
async function api(route,opts){const res=await fetch('/api/'+route,opts);const data=await res.json();if(!res.ok)throw Error(data.error);return data;}
const post=(route,obj)=>api(route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(obj)});
function opts(el,rows,val){el.replaceChildren(...rows.map(([text,value])=>new Option(text,value)));el.value=val;}
function renderFilterStatus(){
 let count=0;
 for(const id of filterIds){
   const selected=Boolean(params[id]);
   $(id).closest('.pick').classList.toggle('is-filtered',selected);
   count+=Number(selected);
 }
 const status=$('filterStatus');
 const label=count?count+(count===1?' filter active':' filters active'):'';
 if(status.textContent!==label)status.textContent=label;
}
function updateDateFilters(){
 const dates=state.months.filter(date=>/^\d{4}-(0[1-9]|1[0-2])$/.test(date));
 const years=[...new Set(dates.map(date=>date.slice(0,4)))];
 if(params.year&&!years.includes(params.year))years.push(params.year);
 const months=[...new Set(dates.filter(date=>date.startsWith(params.year)).map(date=>date.slice(5)))];
 if(params.month&&!months.includes(params.month))months.push(params.month);
 months.sort();
 opts($('year'),[['All years',''],...years.map(year=>[year,year])],params.year);
 opts($('month'),[['All months',''],...months.map(month=>[
   new Date(2000,Number(month)-1,1).toLocaleString('en-US',{month:'long'}),month
 ])],params.month);
}
function renderSearchStatus(){
 const search=state.search;
 const selectedDescription=$('searchBy').value==='description';
 const byDescription=params.query?params.searchBy==='description':selectedDescription;
 const needsSetup=selectedDescription&&!search?.configured;
 const matches=params.query?total+(byDescription&&total?' closest':' matching')+' '+(total===1?'photo':'photos'):'';
 const indexing=search&&(search.indexing?'Indexing… ':'')+search.indexed+' of '+state.count+' searchable'+(search.skipped?' · '+search.skipped+' skipped':'');
 const loadingMessage=byDescription&&search?.configured&&!search.modelReady?
   'Loading description search… This can take a moment.':'Searching…';
 const message=params.query&&loadingPhotos?loadingMessage:
   searchError?'Search failed. '+searchError:
   needsSetup?'Set up semantic search using the README.':
   !byDescription||!search?matches:
   search.error?'Indexing paused. '+search.error:
   [matches,indexing].filter(Boolean).join(' · ');
 const status=$('searchStatus');
 if(status.textContent!==message)status.textContent=message;
 $('retrySearch').hidden=!byDescription||!search?.configured||search.indexing||!(search.error||search.skipped);
 $('searchForm').querySelector('[type=submit]').disabled=needsSetup;
}
async function refresh(){
 syncBinButton();
 state=await api('state');
 if(searchIdleField.disabled||searchIdleField.value===String(savedSearchIdleMinutes))syncSearchIdleField();
 $('settingsCatalog').textContent=state.catalog;
 $('settingsOriginals').textContent=state.folder;
 $('binCount').hidden=!state.binCount;
 $('binCount').textContent=state.binCount.toLocaleString();
 renderSearchStatus();
 if(!state.collections.some(c=>c.id===active))active=state.collections[0].id;
 if(!state.collections.some(c=>c.id===viewCol))viewCol=active;
 opts($('active'),state.collections.map(c=>[c.name,c.id]),active);
 opts($('viewCollection'),state.collections.map(c=>[c.name+' ('+c.count+')',c.id]),viewCol);
 renderCollectionPreview();
 const cameras=state.cameras.map(({make,model})=>{
   const label=model.toLowerCase().startsWith(make.toLowerCase()+' ')?model:[make,model].filter(Boolean).join(' ');
   return [label,JSON.stringify([make,model])];
 });
 if(params.camera&&!cameras.some(([,value])=>value===params.camera))cameras.push([JSON.parse(params.camera).filter(Boolean).join(' '),params.camera]);
 opts($('camera'),[['All cameras',''],...cameras],params.camera);
 updateDateFilters();
 renderFilterStatus();
 renderImportStatus();
 $('export').href='/api/export?id='+viewCol;
 $('export').hidden=!state.collections.find(c=>c.id===viewCol)?.count;
}
async function reloadCurrent(focus){
 const offset=mode==='grid'?pageStart:Math.max(0,pos-20);
 if(await load(offset,mode==='loupe'?focus:undefined))render();
}
const photoView=()=>JSON.stringify([params,collections?viewCol:null,active]);
function displayedPhoto(){
 if(!loadingPhotos&&mode==='loupe'&&renderedPhoto?.view===photoView()&&renderedPhoto.photo.id===items.get(pos)?.id)return renderedPhoto.photo;
}
function syncBinButton(){
 $('moveToBin').disabled=movingToBin||!displayedPhoto();
}
async function moveToBin(){
 const photo=displayedPhoto();
 if(!photo||movingToBin)return;
 movingToBin=true;
 syncBinButton();
 try{
   await post('bin/move',{id:photo.id});
   if(renderedPhoto?.photo.id===photo.id)renderedPhoto=null;
   if(String(photo.id)===localStorage.lastPhoto)delete localStorage.lastPhoto;
   if(String(photo.id)===localStorage.libraryFocus)delete localStorage.libraryFocus;
   await refresh();
   await reloadCurrent();
   if(!total&&document.fullscreenElement)await document.exitFullscreen();
   toast('Moved to Bin');
 }finally{movingToBin=false;syncBinButton();}
}
function confirmBinEmpty(confirming){
 $('binActions').hidden=confirming;
 $('binConfirm').hidden=!confirming;
}
async function loadBin(offset=0){
 const {total,offset:start,rows}=await api('bin?offset='+offset);
 binOffset=start;
 $('binStatus').textContent=total?total.toLocaleString()+(total===1?' photo':' photos'):'The Bin is empty.';
 $('binList').replaceChildren(...rows.map(photo=>{
   const entry=document.createElement('li');
   const name=document.createElement('span');
   name.textContent=photo.name;
   name.title=photo.name;
   if(photo.status==='binned'){
     const img=new Image();
     img.src=imageUrl(photo.id,'small')+'&bin=1';
     img.alt='';
     img.loading='lazy';
     entry.append(img);
   }
   const restore=document.createElement('button');
   restore.className='action';
   restore.textContent=photo.status==='purging'?'Deletion pending':'Restore';
   restore.disabled=photo.status==='purging';
   restore.setAttribute('aria-label',restore.textContent+' '+photo.name);
   restore.onclick=()=>runBinAction(async()=>{
     const focus=items.get(pos)?.id;
     await post('bin/restore',{id:photo.id});
     await refresh();
     await reloadCurrent(focus);
     await loadBin(binOffset);
     $('binStatus').textContent=photo.name+' restored.';
     ($('binList').querySelector('button:not(:disabled)')||binDialog.querySelector('.close')).focus();
   });
   entry.append(name,restore);
   return entry;
 }));
 $('emptyBin').disabled=!total;
 $('binPager').hidden=total<=60;
 $('binBack').disabled=start===0;
 $('binNext').disabled=start+rows.length>=total;
 $('binPager').querySelector('span').textContent=(start+1)+'–'+(start+rows.length)+' of '+total;
}
async function runBinAction(action){
 if(binBusy)return;
 binBusy=true;
 binDialog.setAttribute('aria-busy','true');
 try{await action();}
 catch(error){$('binStatus').textContent=error.message;}
 finally{binBusy=false;binDialog.removeAttribute('aria-busy');}
}
async function load(offset=0,focus){
 const serial=++version;
 loadingPhotos=true;
 if(params.query||searchError){
   searchError='';
   renderSearchStatus();
 }
 syncBinButton();
 try{
   const {camera,...filters}=params;
   const q=new URLSearchParams({...filters,active,offset});
   if(mode==='grid'){
     q.set('view','grid');
     q.set('pageSize',gridPageSize());
   }
   if(camera){
     const [make,model]=JSON.parse(camera);
     q.set('cameraMake',make);
     q.set('cameraModel',model);
   }
   if(params.query && snapshot!==null)q.set('snapshot',snapshot);
   if(collections)q.set('collection',viewCol);
   if(focus)q.set('focus',focus);
   const data=await api('photos?'+q);
   if(serial!==version)return false;
   if(typeof data.modelReady==='boolean'&&state.search)state.search.modelReady=data.modelReady;
   snapshot=data.snapshot??null;
   total=data.total;
   pageStart=data.offset;
   items=new Map(data.rows.map((p,i)=>[pageStart+i,p]));
   if(focus)pos=data.focus;
   pos=Math.max(0,Math.min(pos,total-1));
   return true;
 }catch(error){
   if(serial!==version)return false;
   if(params.query)searchError=error.message;
   throw error;
 }
 finally{
   if(serial===version){
     loadingPhotos=false;
     if(params.query)renderSearchStatus();
     syncBinButton();
   }
 }
}
const safe=handler=>async(...args)=>{try{await handler(...args);}catch(e){toast(e.message);}};
async function reset(focus){snapshot=null;pos=0;if(await load(0,focus))render();}
async function go(n){
 n=Math.max(0,Math.min(n,total-1));pos=n;
 if(!items.has(n)||(!items.has(Math.max(0,n-5))||!items.has(Math.min(total-1,n+5)))){
   if(!await load(Math.max(0,n-20)))return;
 }
 render();
}
const ratio=s=>{if(!s)return 0;const [a,b=1]=String(s).split('/');return Number(a)/Number(b);};
const imageUrl=(id,s)=>'/image/'+id+'/'+s+'?library='+state.previewNamespace;
function renderCollectionPreview(){
 const panel=$('collectionPreview');
 panel.hidden=collections||!state.collections;
 if(panel.hidden){
   collectionPreview=null;
   return;
 }
 const {id,name,count}=state.collections.find(c=>c.id===active);
 const key=JSON.stringify([state.previewNamespace,id,name,count]);
 if(collectionPreview?.key===key)return;
 const preview=collectionPreview={key,id,offset:0,loading:false};
 $('collectionPreviewTitle').textContent=name;
 renderCollectionCount(count);
 const thumbnails=$('collectionThumbnails');
 thumbnails.replaceChildren();
 thumbnails.hidden=true;
 $('moreCollectionPhotos').hidden=true;
 const status=$('collectionPreviewStatus');
 status.textContent=count?'Loading photos…':'No photos in this collection yet.';
 status.hidden=false;
 if(count)void loadCollectionPreview();
}
function renderCollectionCount(count){
 const label=count.toLocaleString()+(count===1?' photo':' photos');
 if($('collectionPhotoCount').textContent!==label)$('collectionPhotoCount').textContent=label;
}
async function loadCollectionPreview(){
 const preview=collectionPreview;
 if(!preview||preview.loading)return;
 preview.loading=true;
 const thumbnails=$('collectionThumbnails');
 const more=$('moreCollectionPhotos');
 const status=$('collectionPreviewStatus');
 const isCurrent=()=>preview===collectionPreview&&preview.id===active&&!collections;
 try{
   const query=new URLSearchParams({collection:preview.id,active:preview.id,offset:preview.offset});
   const {rows,total}=await api('photos?'+query);
   if(!isCurrent())return;
   thumbnails.append(...rows.map(photo=>{
     const item=document.createElement('li');
     const img=new Image();
     img.alt=photo.name;
     img.title=photo.name;
     img.loading='lazy';
     img.src=imageUrl(photo.id,'small');
     item.append(img);
     return item;
   }));
   preview.offset+=rows.length;
   renderCollectionCount(total);
   thumbnails.hidden=!preview.offset;
   if(!total)status.textContent='No photos in this collection yet.';
   status.hidden=Boolean(total);
   more.textContent='Show more photos';
   if(document.activeElement===more&&preview.offset>=total)thumbnails.focus();
   more.hidden=!rows.length||preview.offset>=total;
 }catch{
   if(!isCurrent())return;
   status.textContent='Could not load collection photos.';
   status.hidden=false;
   more.textContent='Retry';
   more.hidden=false;
 }finally{preview.loading=false;}
}
$('moreCollectionPhotos').onclick=loadCollectionPreview;
let selection;
function clearPreview(){
 if(!selection)return;
 clearTimeout(selection.timer);
 selection.controller.abort();
 for(const img of selection.loading)img.removeAttribute('src');
 selection=null;
}
function showPreview(photo){
 const medium=imageUrl(photo.id,'medium');
 if(selection?.medium===medium)return;
 clearPreview();
 const current=selection={medium,level:0,controller:new AbortController(),loading:new Set()};
 function display(img){
   img.id='hero';
   img.alt=photo.name;
   function updateFit(){
     if($('hero')!==img)return;
     const canFill=img.naturalHeight>0 && img.naturalWidth>=img.naturalHeight;
     img.classList.toggle('can-fill',canFill);
     $('fit').hidden=!canFill;
   }
   img.addEventListener('load',updateFit,{once:true});
   $('hero').replaceWith(img);
   updateFit();
 }
 async function upgrade(url,level){
   const img=new Image();
   img.fetchPriority='high';
   current.loading.add(img);
   try{
     img.src=url;
     await img.decode();
     if(selection===current && level>current.level){
       current.level=level;
       display(img);
     }
   }catch{ /* Keep the available preview if a request fails or navigation cancels it. */ }
   finally{current.loading.delete(img);}
 }
 void upgrade(medium,1);
 const thumb=new Image();
 thumb.src=imageUrl(photo.id,'small');
 display(thumb);
 current.timer=setTimeout(()=>upgrade(imageUrl(photo.id,'large'),2),300);
 for(const index of [pos+1,pos-1]){
   const neighbor=items.get(index);
   if(neighbor)fetch(imageUrl(neighbor.id,'medium'),{
     priority:'low',signal:current.controller.signal,headers:{'X-Preview-Prefetch':'1'}
   }).then(response=>response.arrayBuffer()).catch(()=>{});
 }
}
function card(p,index,grid){
 const b=document.createElement('button');b.className=grid?'tile':'thumb'+(index===pos?' current':'');b.title=p.name;b.setAttribute('aria-label','View '+p.name);
 const img=new Image();img.alt='';img.loading=grid?'lazy':'eager';img.src=imageUrl(p.id,'small');b.append(img);
 if(grid){const label=document.createElement('strong');label.textContent=p.name;b.append(label);}
 if(p.starred){const mark=document.createElement('span');mark.className='starTag';mark.textContent='★';b.append(mark);}
 b.onclick=safe(async()=>{mode='loupe';await go(index);});
 return b;
}
function setStar(p){
 $('star').querySelector('span').textContent=p.starred?'Starred':'Star photo';
 $('star').setAttribute('aria-pressed',!!p.starred);
 $('star').title=(p.starred?'Remove from ':'Add to ')+state.collections.find(c=>c.id===active)?.name+' (S)';
 $('star').querySelector('svg').style.fill=p.starred?'currentColor':'none';
}
function render(){
 const empty=!total,grid=mode==='grid';
 renderedPhoto=null;
 syncBinButton();
 renderCollectionPreview();
 $('workspace').hidden=empty||grid;$('film').hidden=empty||grid;$('empty').hidden=!empty;
 $('gridview').hidden=empty||!grid;$('pager').hidden=empty||!grid||total<=gridPageSize();
 $('collectionBar').hidden=!collections;$('heading').textContent=collections?'Collections':'Photo library';
 updateNavigation();
 $('loupe').classList.toggle('selected',!grid);$('grid').classList.toggle('selected',grid);
 const descriptionSearch=params.query&&params.searchBy==='description';
 $('photoOrder').hidden=Boolean(descriptionSearch);
 $('clearSearch').hidden=!params.query;
 renderSearchStatus();
 $('empty').querySelector('h2').textContent=params.query?'No matching photos':'No photos here yet';
 $('empty').querySelector('p').textContent=descriptionSearch?'Check indexing progress or broaden your filters.':params.query?'Try a different filename or broaden your filters.':(params.camera||params.year||params.month)?'Try another camera or date filter.':collections?'Browse the library and press S to add a photo to your active collection.':'Open Import media to add photos and process the inbox.';
 if(empty||grid)clearPreview();
 if(empty)return;
 if(grid){
   $('gridview').replaceChildren(...Array.from(items,([i,p])=>card(p,i,true)));
   $('pager').querySelector('span').textContent=(pageStart+1)+'–'+(pageStart+items.size)+' of '+total;
   $('backPage').disabled=pageStart===0;$('nextPage').disabled=pageStart+items.size>=total;
   return;
 }
 const p=items.get(pos);if(!p)return;
 localStorage.lastPhoto=p.id;
 showPreview(p);
 renderedPhoto={photo:p,view:photoView()};
 syncBinButton();
 $('filename').textContent=p.name;$('counter').textContent=String(pos+1).padStart(3,'0')+' / '+String(total).padStart(3,'0');
 $('prev').disabled=pos===0;$('next').disabled=pos===total-1;
 $('cam').textContent=p.model||'Unknown model';$('maker').textContent=p.make||'Unknown maker';
 const t=ratio(p.exposure),ap=ratio(p.aperture),fl=ratio(p.focal);
 const specs=[ap?'ƒ/'+Number(ap.toFixed(1)):'',t?(t<1?'1/'+Math.round(1/t):Number(t.toFixed(1)))+'s':'',p.iso?'ISO '+p.iso:'',fl?Number(fl.toFixed(1))+'mm':''].filter(Boolean);
 $('specs').replaceChildren(...specs.map(s=>{const e=document.createElement('span');e.textContent=s;return e;}));
 const d=new Date(p.date),date=d.toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'});
 const info=[['Captured',date],['Dimensions',p.w+' × '+p.h],['File size',(p.bytes/1048576).toFixed(1)+' MB'],['Format',p.name.split('.').pop().toUpperCase().replace(/^JPG$/,'JPEG')],['Folder',p.rel.split(/[\\/]/).slice(0,-1).join(' / ')]];
 $('details').replaceChildren(...info.flatMap(([key,val])=>{const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=key;dd.textContent=val;return [dt,dd];}));
 setStar(p);
 $('total').textContent=total.toLocaleString()+' photos';
 const start=Math.max(0,Math.min(total-11,pos-5));
 $('strip').replaceChildren(...Array.from({length:Math.min(11,total)},(_,i)=>items.get(start+i)?card(items.get(start+i),start+i,false):null).filter(Boolean));
 $('strip').querySelector('.current')?.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant',container:'nearest'});
}
async function toggleStar(){
 const p=displayedPhoto();if(!p||busyStar)return;
 busyStar=true;
 try{
   const id=active,starred=!p.starred;
   await post('star',{collection:id,id:p.id,starred});
   if(id===active)p.starred=Number(starred);
   await refresh();
   if(collections&&viewCol===id&&!starred){if(!await load(Math.max(0,pos-20)))return;}
   render();
 }finally{busyStar=false;}
}
function show(html){$('modalBody').innerHTML=html;dialog.showModal();}
$('newCol').onclick=()=>{show('<h2>New collection</h2><form id="newForm"><label for="name">Collection name</label><input id="name" maxlength="80" placeholder="e.g. Summer selects" required><p>New stars will go into this collection.</p><p id="error"></p><button class="primary">Create collection</button></form>');$('name').focus();
 $('newForm').onsubmit=async e=>{e.preventDefault();try{const {id}=await post('collections',{name:$('name').value});active=viewCol=id;localStorage.active=id;dialog.close();await refresh();await reset(collections?null:localStorage.lastPhoto);toast('Collection created');}catch(err){$('error').textContent=err.message;}};};
let uploading=false,starting=false;
let lastPoll=Date.now();
function renderImportStatus(){
 const {processing,lastError,lastScan,inboxProgress,issueCount}=state;
 const running=starting||processing;
 const total=inboxProgress?.total;
 const processed=inboxProgress?.processed;
 const hasTotal=processing&&total>0;
 const count=hasTotal?processed.toLocaleString()+' of '+total.toLocaleString()+' files processed':'';
 $('status').textContent=hasTotal?'Organizing media · '+count:running?'Checking inbox…':lastError?'Import needs attention':'Library online';
 $('status').title=lastError||state.folder;

 const button=$('processInbox');
 if(!button)return;
 button.disabled=running||uploading;
 $('choose').disabled=uploading;
 const issues=$('importIssues');
 issues.hidden=!issueCount;
 if(issueCount)issues.firstElementChild.textContent='View '+issueCount.toLocaleString()+(issueCount===1?' import issue':' import issues');
 const duplicates=inboxProgress?.duplicates??0;
 $('duplicateLocation').hidden=running||!duplicates;
 $('duplicatePath').textContent=state.duplicatesFolder;
 const progress=$('inboxProgress');
 progress.hidden=!running;
 if(hasTotal){
   progress.max=total;
   progress.value=processed;
 }else{
   progress.removeAttribute('value');
 }
 let message='';
 if(running){
   message=count||'Checking inbox…';
 }else if(total===0){
   message='No supported files found in the inbox.';
 }else if(total>0){
   const {imported}=inboxProgress;
   const remaining=processed-imported-duplicates;
   message=imported.toLocaleString()+(imported===1?' file imported.':' files imported.');
   if(duplicates)message+=' '+duplicates.toLocaleString()+(duplicates===1?' duplicate moved out of the inbox.':' duplicates moved out of the inbox.');
   if(remaining)message+=' '+remaining.toLocaleString()+(remaining===1?' file could not be imported.':' files could not be imported.');
 }
 if(!running&&lastError)message=[message,lastError].filter(Boolean).join(' ');
 if(!running&&!lastError&&lastScan)message+=' Finished at '+new Date(lastScan).toLocaleTimeString()+'.';
 const status=$('importStatus');
 if(status.textContent!==message)status.textContent=message;
}
$('openImport').onclick=()=>{
 show('<h2>Import media</h2><p>Add files here or copy them into the inbox folder. Select Process inbox when you’re ready to organize them.</p><label>Inbox folder</label><code id="inboxPath"></code><label>Organized originals</label><code id="folderPath"></code><p id="importStatus" role="status"></p><div id="duplicateLocation" hidden><label>Duplicates folder</label><code id="duplicatePath"></code></div><p id="importIssues" hidden><a href="/api/inbox/issues" target="_blank" rel="noopener"></a></p><progress id="inboxProgress" aria-label="Inbox processing progress" hidden></progress><input type="file" id="upload" accept="image/*,video/*" multiple hidden><button id="choose">Add files to inbox</button> <button id="processInbox" class="primary">Process inbox</button>');
 $('inboxPath').textContent=state.inbox;
 $('folderPath').textContent=state.folder;
 renderImportStatus();
 $('processInbox').onclick=safe(async()=>{
   starting=true;
   renderImportStatus();
   try{
     Object.assign(state,await post('inbox/process'));
     lastPoll=Date.now();
   }finally{starting=false;renderImportStatus();}
 });
 $('choose').onclick=()=>$('upload').click();
 $('upload').onchange=safe(async e=>{
   const files=Array.from(e.target.files);
   uploading=true;
   renderImportStatus();
   try{
     for(const file of files)await api('upload?name='+encodeURIComponent(file.name),{method:'POST',body:file});
     toast('Files added to the inbox');
   }finally{uploading=false;e.target.value='';renderImportStatus();}
 });
};
function updateSearchMethod(){
 $('query').placeholder=$('searchBy').value==='filename'?'Enter a filename or part of it':'Describe a photo, e.g. a dog at the beach';
 renderSearchStatus();
}
$('searchBy').onchange=updateSearchMethod;
$('searchForm').onsubmit=safe(async e=>{
 e.preventDefault();
 params.query=$('query').value.trim();
 params.searchBy=$('searchBy').value;
 mode=params.query?'grid':mode;
 $('clearSearch').hidden=!params.query;
 try{await reset();}catch(error){total=0;items.clear();render();throw error;}
});
$('clearSearch').onclick=safe(async()=>{$('query').value=params.query='';await reset();});
$('retrySearch').onclick=safe(async()=>{await post('search/retry');await refresh();});
$('active').onchange=safe(async e=>{active=Number(e.target.value);localStorage.active=active;if(collections)viewCol=active;renderCollectionPreview();await refresh();await reset(collections?null:localStorage.lastPhoto);});
$('sort').onchange=safe(async e=>{
 params.sort=e.target.value;
 preferences.photoOrder=params.sort;
 localStorage.photoOrder=preferences.photoOrder;
 await reset();
});
for(const id of filterIds)$(id).onchange=safe(async e=>{
 params[id]=e.target.value;
 if(id==='year'){
   const available=state.months.some(date=>date.startsWith(params.year)&&date.slice(5)===params.month);
   if(!available)params.month='';
   updateDateFilters();
 }
 renderFilterStatus();
 await reset();
});
$('libNav').onclick=safe(async()=>{if(leaveSettings()&&!collections)return;collections=false;renderCollectionPreview();await reset(localStorage.libraryFocus||localStorage.lastPhoto||'sample');});
$('colNav').onclick=safe(async()=>{if(leaveSettings()&&collections)return;if(!collections)localStorage.libraryFocus=localStorage.lastPhoto||'';collections=true;renderCollectionPreview();viewCol=active;for(const id of filterIds)params[id]='';await refresh();await reset();});
$('viewCollection').onchange=safe(async e=>{viewCol=Number(e.target.value);await refresh();await reset();});
$('loupe').onclick=safe(async()=>{mode='loupe';await go(pos);});
$('grid').onclick=safe(async()=>{mode='grid';if(await load(pos))render();});
for(const [key,direction] of [['backPage',-1],['nextPage',1]])$(key).onclick=safe(async()=>{pos=Math.max(0,pageStart+direction*gridPageSize());if(await load(pos))render();});
$('star').onclick=safe(toggleStar);
$('moveToBin').onclick=safe(moveToBin);
$('binNav').onclick=()=>{
 confirmBinEmpty(false);
 $('binList').replaceChildren();
 $('binPager').hidden=true;
 $('emptyBin').disabled=true;
 $('binStatus').textContent='Loading…';
 binDialog.showModal();
 void runBinAction(()=>loadBin());
};
binDialog.addEventListener('click',e=>{if(e.target===binDialog&&!binBusy)binDialog.close();});
binDialog.addEventListener('cancel',e=>{if(binBusy)e.preventDefault();});
binDialog.querySelector('form').addEventListener('submit',e=>{if(binBusy)e.preventDefault();});
$('binBack').onclick=()=>runBinAction(()=>loadBin(binOffset-60));
$('binNext').onclick=()=>runBinAction(()=>loadBin(binOffset+60));
$('emptyBin').onclick=()=>{
 if(binBusy)return;
 confirmBinEmpty(true);
 $('cancelEmpty').focus();
};
$('cancelEmpty').onclick=()=>{
 if(binBusy)return;
 confirmBinEmpty(false);
 $('emptyBin').focus();
};
$('confirmEmpty').onclick=()=>runBinAction(async()=>{
 $('binStatus').textContent='Emptying the Bin…';
 const {deleted,failed}=await post('bin/empty',{confirm:true});
 confirmBinEmpty(false);
 await refresh();
 await loadBin();
 $('binStatus').textContent=deleted.toLocaleString()+(deleted===1?' photo':' photos')+' permanently deleted.'+
   (failed?' '+failed.toLocaleString()+' could not be deleted. Try emptying the Bin again.':'');
 binDialog.querySelector('.close').focus();
});
$('prev').onclick=safe(()=>go(pos-1));$('next').onclick=safe(()=>go(pos+1));
function setFraming(fit){
 $('canvas').classList.toggle('contain',fit);
 $('fit').querySelector('span').textContent=fit?'Fill':'Fit';
}
$('fit').onclick=()=>setFraming(!$('canvas').classList.contains('contain'));
async function full(){if(document.fullscreenElement)await document.exitFullscreen();else await $('canvas').requestFullscreen();}
$('expand').onclick=safe(full);
document.addEventListener('keydown',safe(async e=>{
 if(settingsOpen||dialog.open||binDialog.open||$('aboutDialog').open||e.target.isContentEditable||['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName)||e.ctrlKey||e.altKey||e.metaKey||mode==='grid'||!total)return;
 const k=e.key.toLowerCase();
 if(['arrowleft','arrowright','s','f','delete'].includes(k))e.preventDefault();
 if(k==='delete'&&!e.repeat&&!e.shiftKey)await moveToBin();
 if(k==='arrowleft')await go(pos-1);if(k==='arrowright')await go(pos+1);if(k==='s'&&!e.repeat)await toggleStar();if(k==='f'&&!e.repeat)await full();
}));
const aboutDialog=$('aboutDialog');
$('aboutNav').onclick=()=>aboutDialog.showModal();
aboutDialog.addEventListener('click',e=>{if(e.target===aboutDialog)aboutDialog.close();});
dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close();});
function updateNavigation(){
 $('libNav').classList.toggle('active',!settingsOpen&&!collections);
 $('colNav').classList.toggle('active',!settingsOpen&&collections);
 $('settingsNav').classList.toggle('active',settingsOpen);
 if(settingsOpen)$('settingsNav').setAttribute('aria-current','page');
 else $('settingsNav').removeAttribute('aria-current');
}
function syncSearchIdleField(){
 savedSearchIdleMinutes=state.search?.idleMinutes;
 searchIdleField.disabled=savedSearchIdleMinutes===undefined;
 if(!searchIdleField.disabled)searchIdleField.value=String(savedSearchIdleMinutes);
}
function showPage(focus=false){
 settingsOpen=location.pathname==='/settings';
 $('browsePage').hidden=settingsOpen;
 $('settingsPage').hidden=!settingsOpen;
 updateNavigation();
 if(settingsOpen){
   for(const field of settingFields)field.value=preferences[field.name];
   syncSearchIdleField();
   $('settingsStatus').textContent='';
   if(focus)$('settingsTitle').focus();
 }
}
function leaveSettings(){
 if(!settingsOpen)return false;
 history.pushState(null,'','/');
 showPage();
 return true;
}
$('settingsNav').onclick=e=>{
 if(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;
 e.preventDefault();
 if(settingsOpen)return;
 history.pushState(null,'','/settings');
 showPage(true);
};
window.addEventListener('popstate',()=>showPage(true));
settingsForm.onsubmit=safe(async e=>{
 e.preventDefault();
 const submit=settingsForm.querySelector('[type=submit]');
 if(submit.disabled)return;
 $('settingsStatus').textContent='';
 const idleMinutes=Number(searchIdleField.value);
 if(!searchIdleField.disabled&&idleMinutes!==savedSearchIdleMinutes){
   submit.disabled=true;
   try{
     const saved=await post('search/settings',{idleMinutes});
     savedSearchIdleMinutes=state.search.idleMinutes=saved.idleMinutes;
   }finally{submit.disabled=false;}
 }
 const previous={...preferences};
 for(const field of settingFields){
   preferences[field.name]=field.value;
   localStorage.setItem(field.name,field.value);
 }
 params.sort=$('sort').value=preferences.photoOrder;
 if(previous.searchMethod!==preferences.searchMethod){
   $('searchBy').value=preferences.searchMethod;
   updateSearchMethod();
 }
 if(previous.loupeFraming!==preferences.loupeFraming)setFraming(preferences.loupeFraming==='fit');
 if(previous.photoOrder!==preferences.photoOrder)await reset();
 else if(mode==='grid'&&previous.gridPageSize!==preferences.gridPageSize){
   if(await load(pos))render();
 }
 if(settingsOpen)$('settingsStatus').textContent='Preferences saved.';
});
$('searchBy').value=preferences.searchMethod;
updateSearchMethod();
setFraming(preferences.loupeFraming==='fit');
showPage();
await safe(async()=>{await refresh();await reset(localStorage.lastPhoto||'sample');})();
let polling=false;
setInterval(safe(async()=>{
 const interval=state.processing?5000:6500;
 if(polling||starting||Date.now()-lastPoll<interval)return;
 polling=true;
 lastPoll=Date.now();
 const old=state.count,oldBinCount=state.binCount;
 try{
   if(state.processing){
     const status=await api('inbox/status');
     if(status.processing){
       Object.assign(state,status);
       renderImportStatus();
       return;
     }
   }
   await refresh();
   const firstMatches=params.query&&!total&&snapshot!==null&&state.search.snapshot>snapshot;
   const catalogChanged=old!==state.count&&(!params.query||params.searchBy==='filename');
   if(!movingToBin&&!binBusy&&(catalogChanged||oldBinCount!==state.binCount||firstMatches))await reset(items.get(pos)?.id);
 }finally{polling=false;}
}),1000);
