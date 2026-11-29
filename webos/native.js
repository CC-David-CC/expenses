import '../src/styles/index.css';
import {store,RECEIPTS_DIR} from '../src/lib/store.js';
import {initialize,workspace} from '../src/lib/workspace.js';
import {isValidISO} from '../src/lib/dates.js';
import {mountShell} from '../src/ui/shell.js';
import {applyTheme} from '../src/ui/theme.js';

function receipts(backup){
  if(backup?.app!=='expenses'||backup.version!==1||!backup.settings||!backup.expenses||Array.isArray(backup.expenses))throw Error('Invalid Expenses backup.');
  for(const rows of [backup.reports,backup.categories,backup.statements]){
    if(!Array.isArray(rows)||rows.some(r=>typeof r?.id!=='string'||!r.id)||new Set(rows.map(r=>r.id)).size!==rows.length)throw Error('Invalid expense records.');
  }
  const reports=new Set(backup.reports.map(r=>r.id)),ids=new Set(),refs=[];
  for(const [month,rows] of Object.entries(backup.expenses)){
    if(!/^\d{4}-\d{2}$/.test(month)||!Array.isArray(rows))throw Error('Invalid expense month.');
    for(const e of rows){
      if(!/^[\w-]+$/.test(e?.id)||ids.has(e.id)||!isValidISO(e.date)||!e.date.startsWith(month)||!Number.isFinite(e.amount)||e.reportId&&!reports.has(e.reportId))throw Error('Invalid expense.');
      ids.add(e.id);
      if(!e.receiptPath)continue;
      const prefix=RECEIPTS_DIR+'/'+e.id+'.';
      if(!e.receiptPath.startsWith(prefix)||!/^\w{1,10}$/.test(e.receiptPath.slice(prefix.length)))throw Error('Invalid receipt path.');
      refs.push({path:e.receiptPath,type:e.receiptMime});
    }
  }
  return refs;
}
window.prepareWebOSProject=async(doc,identity,codec)=>{
  let blobs=new Map();
  if(doc){const refs=receipts(doc.backup);
    if(!doc.receiptSizes||Object.keys(doc.receiptSizes).length!==refs.length)throw Error('Invalid receipt inventory.');
    blobs=codec.unpack(refs.map(r=>({...r,size:doc.receiptSizes[r.path]})),doc.files);}
  initialize(identity,doc?.backup,blobs);await store.init();
  return {activate(change){applyTheme(store.settings.theme);history.replaceState(null,'',location.pathname+'#/reports');mountShell(document.querySelector('#app'));store.addEventListener('change',change);},
    async snapshot(){const backup=structuredClone(await store.exportAll()),refs=receipts(backup),receiptSizes={};
      for(const r of refs){r.size=(await workspace.fs.read(r.path)).size;receiptSizes[r.path]=r.size;}
      return {backup,receiptSizes,files:await codec.pack(refs,p=>workspace.fs.read(p))};}};
};
