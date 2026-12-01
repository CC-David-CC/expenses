import {createAppProjectStore,mountBinaryStudio} from './binary-studio.mjs';
import manifest from './app.json' with {type:'json'};

const maxBytes=32*1024*1024;
const projectStore=createAppProjectStore({resource:manifest.id,name:manifest.name,maxBytes:128*1024*1024});
const accountingStore=createAppProjectStore({resource:'accounting',name:'Accounting',maxBytes});
const bookSelector=({path,project})=>project ? {project} : {path};

async function readNamed(files,path,signal) {
  const file=await files.read(path,{signal});
  const info=await files.version(path,{signal});
  if (info.sha256!==file.sha256 || !info.acceptedRevision) throw Error('Reopen the latest saved project.');
  return {path,revision:info.acceptedRevision,document:JSON.parse(new TextDecoder().decode(file.data))};
}

async function readProject(store,files,project,revision=null) {
  const accepted=await store.open(files,project,revision);
  return {project,title:accepted.title,revision:accepted.acceptedRevision,
    document:JSON.parse(new TextDecoder().decode(accepted.data))};
}

function element(tag,text) {
  const node=document.createElement(tag);
  if (text!==undefined) node.textContent=text;
  return node;
}

function button(text,action) {
  const control=element('button',text);
  control.type='button';
  control.onclick=action;
  return control;
}

function label(text,control) {
  const node=element('label',text+' ');
  node.append(control);
  return node;
}

function installLedger(view,host,context,signal) {
  const launch=button('Accounting posting',open);
  view.element.querySelector('.binary-studio-tools').append(launch);
  const request=(operation,fields)=>context.files.request(operation,{resource:manifest.id,...fields});
  const kinds=[
    ['expense','Expense account',['expense','otherExpense','cogs']],
    ['payable','Accounts payable',['ap']],
    ['bank','Settlement account',['bank','otherCurrentAsset']],
  ];

  function open() {
    if (view.element.querySelector('.expense-accounting-posting')) return;
    const dialog=element('dialog');
    dialog.className='expense-accounting-posting';
    dialog.setAttribute('aria-label','Accounting posting');
    dialog.style.cssText='max-width:90vw;max-height:85dvh;overflow:auto';
    const business=element('select'),books=element('select'),confirmed=element('input');
    const projects=element('select');
    const projectRevisions=new Map();
    projects.add(new Option('Choose project',''));
    let nextProject=null;
    const status=element('p'),fileName=element('p'),receipts=element('ul');
    confirmed.type='checkbox';
    status.setAttribute('role','status');
    const fields=new Map(kinds.map(([key])=>[key,element('select')]));
    let binding=null,target=null,ledgers=[],busy=false;

    const choose=button('Choose Accounting file',()=>run(async()=>{
      const selected=await host.storage.pickWorkspaceFile({extensions:['.accountingbook'],signal});
      if (!selected) return;
      projects.value='';
      setTarget(null);
      setTarget(await readNamed(context.files,String(selected).replace(/^\//,''),signal));
    }));
    const more=button('More Accounting projects',()=>run(()=>loadProjects(nextProject)));
    const connect=button('Connect Accounting',()=>run(async()=>{
      const current=view.inspect();
      if (!binding || current.dirty || current.path!==binding.path || current.project!==binding.project ||
          current.acceptedRevision!==binding.acceptedRevision)
        throw Error('Save and reopen the current expense book before connecting Accounting.');
      const selected=ledgers.find(b=>b.id===books.value);
      const accounts=Object.fromEntries([...fields].map(([key,select])=>[key,select.value]));
      const destination=target.project ? {destinationProject:target.project} : {destination:target.path};
      await request('ledger-route',{business:business.value,...bookSelector(binding),revision:binding.acceptedRevision,
        ...destination,destinationRevision:target.revision,destinationBook:selected.id,
        currency:selected.doc.backup.settings.currency||'USD',accounts});
      await refresh();
    }));
    const refreshButton=button('Refresh journal receipts',()=>run(refresh));
    const close=button('Close',()=>dialog.close());
    const controls=element('p');
    controls.append(connect,' ',refreshButton,' ',close);
    dialog.append(element('h2','Accounting posting'),label('Business',business),label('Saved Accounting project',projects),more,choose,fileName,
      label('Destination book',books));
    for (const [key,text] of kinds) {
      const row=element('p');
      row.append(label(text,fields.get(key)));
      dialog.append(row);
    }
    const confirm=element('p');
    confirm.append(label('Existing approvals and reimbursements are recorded in the selected book',confirmed));
    dialog.append(confirm,
      element('p','New approvals create payables. Reimbursements clear them. Corrections post the difference.'),
      status,receipts,controls);

    async function loadProjects(after) {
      const page=await accountingStore.list(context.files,after);
      for (const project of page.projects) {
        projectRevisions.set(project.id,project.acceptedRevision);
        projects.add(new Option(project.title,project.id));
      }
      nextProject=page.next;
    }

    function setTarget(saved) {
      target=saved;
      const doc=saved?.document;
      ledgers=doc ? [{id:doc.location?.id??'@primary',name:doc.location?.name??'Primary book',doc},
        ...(doc.books??[]).map(b=>({id:b.profile.id,name:b.profile.name,doc:b.document}))] : [];
      books.replaceChildren(...ledgers.map(book=>new Option(
        book.name+' · '+(book.doc.backup.settings.currency||'USD'),book.id)));
      fileName.textContent=saved?.title??saved?.path??'';
      fillAccounts();
    }

    function fillAccounts() {
      const rows=ledgers.find(b=>b.id===books.value)?.doc.backup.collections.accounts??[];
      for (const [key,,types] of kinds) fields.get(key).replaceChildren(new Option('Choose account',''),
        ...rows.filter(row=>row.active!==false&&types.includes(row.type)).map(row=>new Option(row.name,row.id)));
      confirmed.checked=false;
      update();
    }
    function update() {
      const unavailable=busy||!binding||!business.value;
      business.disabled=busy;
      choose.disabled=unavailable;
      projects.disabled=unavailable||!projectRevisions.size;
      more.hidden=!nextProject;
      more.disabled=unavailable;
      refreshButton.disabled=unavailable;
      books.disabled=unavailable||!target;
      connect.disabled=books.disabled||!confirmed.checked||[...fields.values()].some(select=>!select.value);
      for (const select of fields.values()) select.disabled=books.disabled;
    }
    async function refresh() {
      const {routes}=await request('ledger-status',{business:business.value,...bookSelector(binding)});
      const rows=routes.flatMap(route=>route.receipts);
      const delivered=rows.filter(row=>row.revision).length;
      status.textContent=routes.length
        ? delivered+' posted · '+(rows.length-delivered)+' pending'
        : 'No Accounting route for this business and expense book.';
      receipts.replaceChildren(...rows.map(row=>element('li',
        [row.day,row.kind.replace('expense-',''),row.corrects?'Correction':null,row.revision??row.issue??'Pending'].filter(Boolean).join(' · '))));
    }
    async function run(action) {
      if (busy || !dialog.open) return;
      busy=true;
      update();
      try { await action(); }
      catch (error) {
        if (dialog.open&&!signal.aborted) status.textContent=error.status===409
          ? 'Reopen the current projects and check any existing route.' : error.message;
      } finally { busy=false;update(); }
    }
    business.onchange=()=>{if (binding) void run(refresh);};
    projects.onchange=()=>void run(async()=>{
      const id=projects.value;
      setTarget(null);
      if (id) setTarget(await readProject(accountingStore,context.files,id,projectRevisions.get(id)));
    });
    books.onchange=fillAccounts;
    confirmed.onchange=update;
    for (const field of fields.values()) field.onchange=update;
    const end=()=>dialog.close();
    dialog.onclose=()=>{
      signal.removeEventListener('abort',end);
      dialog.remove();
      if (!signal.aborted) launch.focus();
    };
    signal.addEventListener('abort',end,{once:true});
    view.element.append(dialog);
    dialog.showModal();
    void run(async()=>{
      const current=view.inspect();
      if (current.dirty || !(current.path||current.project) || !current.acceptedRevision) throw Error('Save and reopen the expense book first.');
      const {businesses}=await request('team-list',{});
      business.append(...businesses.filter(row=>row.role==='manager').map(row=>new Option(row.name,row.id)));
      if (!business.value) throw Error('A business manager can configure Accounting posting.');
      binding=current;
      await refresh();
      try { await loadProjects(null); }
      catch (error) { if (![403,404].includes(error.status)) throw error; }
    });
  }
}

export function mount(host) {
  const view=mountBinaryStudio(host, {
    name:manifest.name,extension:manifest.extension,openExtensions:[manifest.extension],
    browserSession:true,scopedStorage:true,projectStore,
  });
  if (host.session().public.kind!=='registered') return view;
  const controller=new AbortController();
  const dispose=view.dispose;
  view.dispose=()=>{controller.abort(); dispose();};
  view.ready.then(async()=>{
    const context=await host.storage.workspaceFileContext();
    if (!context.valid() || controller.signal.aborted) return;
    const {installTeamProjects}=await import('./team-projects.mjs');
    await installTeamProjects(view,context,controller.signal,manifest);
    if (controller.signal.aborted) return;
    installLedger(view,host,context,controller.signal);
  }).catch(error=>{
    if (!controller.signal.aborted && ![403,404].includes(error.status)) console.warn('Expenses team controls unavailable.',error.message);
  });
  return view;
}
