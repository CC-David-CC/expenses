import '../src/styles/index.css';
import {store,RECEIPTS_DIR} from '../src/lib/store.js';
import {initialize,workspace} from '../src/lib/workspace.js';
import initializeWasm, {receiptInventory} from './wasm/webos_expenses.js';
import wasmUrl from './wasm/webos_expenses_bg.wasm?url';
import {mountShell} from '../src/ui/shell.js';
import {applyTheme} from '../src/ui/theme.js';

function receipts(backup) {
  return JSON.parse(receiptInventory(JSON.stringify(backup), RECEIPTS_DIR));
}
window.prepareWebOSProject=async(doc,identity,codec)=>{
  await initializeWasm({module_or_path: wasmUrl});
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
