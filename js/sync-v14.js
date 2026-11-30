/* Accounts, durable local outbox and immutable Yandex Disk transport for v14. */
// Overridable only by the integration test, which works in its own temporary folder.
const V14_ROOT=globalThis.GRADEBOOK_V14_ROOT||'app:/gradebook-v14';
const V14_CACHE='gradebook_v14_accounts';
const V14_SESSION=HOSTED_TEAM_LOGIN?'gradebook_team_session':'gradebook_v14_session';
let v14Session=null,v14Replica=null,v14Baseline=null,v14Revision=0,v14NetworkBusy=false;
let v14LastError='',v14Waiting=0,V14_RELIST_MS=1500;
const V14_THEME_KEY=JSON.stringify(['settings','settings','theme']);
// Frozen initial journal shared by every device (see GradebookSync.genesis). Never edit:
// a different body under the same operation ID would be rejected by other replicas.
const V14_GENESIS=GradebookSync.genesis({settings:{subject:'',year:'2026/2027',showComments:false},
  groups:[],students:[],lessons:[],results:[],layouts:[],lessonTypes:[
    {id:'lecture',name:'Лекция',prefix:'Л',color:'#2f9a57',order:1},
    {id:'practice',name:'Практическое занятие',prefix:'ПР',color:'#347fd1',order:2},
    {id:'lab',name:'Лабораторная работа',prefix:'ЛР',color:'#8a55d1',order:3}]});

function v14RandomId(){
  if(globalThis.crypto?.randomUUID)return crypto.randomUUID();
  const bytes=new Uint8Array(24);crypto.getRandomValues(bytes);
  return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
}
function v14Key(session=v14Session){return `gradebook_v14:${session.user.id}:${session.workspace}`;}
/* Device identities. A fresh actor per page load grew every version vector with each
 * visit, so a tab reuses an identity of this account/journal. Exclusivity is a lease
 * kept in localStorage itself: exactly the scope in which two writers could collide,
 * unlike Web Locks, whose scope for pages opened from disk differs between browsers.
 * The lease is re-checked before every own operation, and the identity is reused only
 * if its last operation is present in the local journal. */
const v14Tab=v14RandomId();
const V14_LEASE_MS=20000,V14_LEASE_CONFIRM_MS=300;
function v14ActorsKey(session=v14Session){return v14Key(session)+':actors';}
function v14MarkKey(actor,session=v14Session){return v14Key(session)+':actor:'+actor;}
function v14LeaseKey(actor,session=v14Session){return v14Key(session)+':lease:'+actor;}
function v14Pool(session){
  try{const pool=JSON.parse(localStorage.getItem(v14ActorsKey(session))||'[]');
    return Array.isArray(pool)?pool.filter(x=>typeof x==='string'&&/^[a-f0-9-]{20,100}$/.test(x)):[];}
  catch(e){return [];}
}
function v14Lease(actor,session=v14Session){
  try{return JSON.parse(localStorage.getItem(v14LeaseKey(actor,session))||'null');}catch(e){return null;}
}
function v14TakeLease(actor,session=v14Session){
  localStorage.setItem(v14LeaseKey(actor,session),JSON.stringify({tab:v14Tab,until:Date.now()+V14_LEASE_MS}));
}
function v14Release(actor,session=v14Session){
  try{if(session&&actor&&v14Lease(actor,session)?.tab===v14Tab)localStorage.removeItem(v14LeaseKey(actor,session));}catch(e){}
}
async function v14ClaimActor(session,replica){
  for(const actor of v14Pool(session)){
    const lease=v14Lease(actor,session);
    if(lease&&lease.tab!==v14Tab&&lease.until>Date.now())continue;
    try{v14TakeLease(actor,session);}catch(e){break;}
    // Two tabs may take an expired lease at once; the later write wins, both re-read.
    await new Promise(resolve=>setTimeout(resolve,V14_LEASE_CONFIRM_MS));
    if(v14Lease(actor,session)?.tab!==v14Tab)continue;
    const mark=Number(localStorage.getItem(v14MarkKey(actor,session))||0);
    if(mark>0&&mark===(replica.clock[actor]||0))return actor;
    v14Release(actor,session);
  }
  return v14RandomId(); // Leased and pooled on its first operation.
}
function v14EnsureActor(replica=v14Replica){
  // Right before an own operation: someone else holds the lease or wrote further.
  const actor=replica.actor,lease=v14Lease(actor);
  const mark=Number(localStorage.getItem(v14MarkKey(actor))||0);
  if(lease&&lease.tab!==v14Tab||mark>(replica.clock[actor]||0))replica.actor=v14RandomId();
}
function v14MarkOwn(replica=v14Replica){
  // Single writer per identity (the lease holder), written before the journal itself.
  const actor=replica.actor,seq=replica.clock[actor];
  if(!seq)return;
  v14TakeLease(actor);
  localStorage.setItem(v14MarkKey(actor),String(seq));
  const pool=v14Pool(v14Session);
  if(!pool.includes(actor)){pool.push(actor);localStorage.setItem(v14ActorsKey(),JSON.stringify(pool));}
}
function v14Append(changes,replica=v14Replica){
  if(!changes.length)return null;
  v14EnsureActor(replica);
  const event=replica.append(changes);
  if(event)v14MarkOwn(replica);
  return event;
}
// After a duplicated ID: retire that identity everywhere on this device and re-apply
// own values that lost to the canonical variant (only where nobody wrote later).
function v14Heal(replica=v14Replica){
  const {lost,actors}=replica.takeDuplicates();
  if(!actors.size)return 0;
  const pool=v14Pool(v14Session),own=new Set([...pool,replica.actor]);
  try{localStorage.setItem(v14ActorsKey(),JSON.stringify(pool.filter(a=>!actors.has(a))));}catch(e){}
  if(actors.has(replica.actor)){v14Release(replica.actor);replica.actor=v14RandomId();}
  const mine=lost.filter(e=>own.has(e.actor));
  if(mine.length){
    v14EnsureActor(replica);
    if(replica.reissue(mine))v14MarkOwn(replica);
  }
  console.warn('Gradebook: повторяющийся ID операции, идентичность устройства заменена',[...actors]);
  return mine.length;
}
setInterval(()=>{
  try{if(v14Session&&v14Replica&&v14Lease(v14Replica.actor)?.tab===v14Tab)v14TakeLease(v14Replica.actor);}catch(e){}
},5000);
window.addEventListener('pagehide',()=>{if(v14Session&&v14Replica)v14Release(v14Replica.actor);});
function v14Shared(data){const out=clone(data);if(out.settings)delete out.settings.theme;return out;}
function v14Project(replica=v14Replica){
  // Theme is personal: kept in this browser only, never in the shared journal.
  const out=normalizeDB(replica.materialize());
  out.settings.theme=localStorage.getItem(THEME_KEY)||document.documentElement.dataset.theme||'light';
  return out;
}
function v14Conflicts(){return v14Replica?v14Replica.conflicts().filter(c=>c.key!==V14_THEME_KEY):[];}
function v14WriterText(writer){
  if(!writer||writer.actor==='genesis')return '';
  let when='';
  try{when=new Date(writer.createdAt).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});}catch(e){}
  return [writer.author,when].filter(Boolean).join(', ');
}
function v14ResultWriters(studentId,lessonId){
  if(!v14Replica)return null;
  const id=JSON.stringify([studentId,lessonId]),key=field=>JSON.stringify(['results',id,field]);
  return {value:v14WriterText(v14Replica.writer(key('value'))),comment:v14WriterText(v14Replica.writer(key('comment')))};
}
function v14Author(user=v14Session.user){return `${user.name} [${user.login}]`;}
function v14Read(key){
  const raw=localStorage.getItem(key);
  return raw?v14Decode(JSON.parse(raw)):null; // Never silently replace an unreadable journal.
}
/* Local journal, format 2: operations with packed contexts, acknowledgements as per-device
 * prefixes, the pending packet as operation IDs. Format 1 also kept a copy of the base and
 * a full copy of every unsent operation, which with growing vectors exceeded the quota. */
function v14PackAck(ids){
  const seqs=new Map(),extra=[];
  for(const id of new Set(ids)){
    const i=id.lastIndexOf(':'),actor=id.slice(0,i),seq=Number(id.slice(i+1));
    if(!seqs.has(actor))seqs.set(actor,[]);seqs.get(actor).push(seq);
  }
  const prefix={};
  for(const [actor,list] of seqs){
    list.sort((a,b)=>a-b);let n=0;
    for(const seq of list){if(seq===n+1)n=seq;else extra.push(actor+':'+seq);}
    if(n)prefix[actor]=n;
  }
  return {prefix,extra};
}
function v14UnpackAck(ack){
  if(Array.isArray(ack))return ack;
  const ids=[...(ack?.extra||[])];
  for(const [actor,n] of Object.entries(ack?.prefix||{}))for(let seq=1;seq<=n;seq++)ids.push(actor+':'+seq);
  return ids;
}
function v14Decode(data){
  if(data?.format!==2)return data;
  const events=GradebookSync.unpack(data.events),byId=new Map(events.map(e=>[e.id,e]));
  let packet=null;
  if(data.packet){
    const list=data.packet.ids.map(id=>byId.get(id));
    if(list.some(e=>!e))throw Error('Повреждён локальный журнал: неотправленный пакет ссылается на отсутствующие операции');
    packet={name:data.packet.name,data:{schema:'gradebook-v14-packet',workspace:data.packet.workspace,events:list}};
  }
  return {...data,events,ack:v14UnpackAck(data.ack),packet};
}
function v14Encode(envelope,replica){
  const packet=envelope.packet;
  return JSON.stringify({schema:14,format:2,events:GradebookSync.pack(replica.list()),
    ack:v14PackAck(envelope.ack||[]),downloaded:envelope.downloaded||[],target:envelope.target||'yandex',
    packet:packet?{name:packet.name,workspace:packet.data.workspace,ids:packet.data.events.map(e=>e.id)}:null});
}
function v14Store(key,text){
  try{localStorage.setItem(key,text);}
  catch(e){
    if(e?.name==='QuotaExceededError'||/quota/i.test(String(e?.message)))
      throw Error(`Хранилище браузера переполнено (журнал ${Math.ceil(text.length/1024)} КБ). Не закрывайте вкладку и экспортируйте базу в JSON.`);
    throw e;
  }
}
function v14Envelope(){return v14Read(v14Key())||{events:[],ack:[],packet:null};}
function v14Persist(envelope){
  // One atomic localStorage write contains all operations and the durable outbox.
  v14Store(v14Key(),v14Encode(envelope,v14Replica));
}
function v14MergeLocal(){
  const envelope=v14Envelope();
  v14Replica.merge(envelope.events);v14Heal();
  return envelope;
}
window.v14Save=function(touch){
  if(!v14Session){localStorage.setItem(DB_KEY,JSON.stringify(db));return;}
  if(touch){
    // Capture only this tab's edits before merging another tab's saved changes.
    const changes=GradebookSync.difference(v14Shared(v14Baseline),v14Shared(db));
    const envelope=v14MergeLocal();
    v14Append(changes);
    db=v14Project();
    db.meta.updatedAt=Date.now();
    v14Persist(envelope);
    v14Baseline=clone(db);v14Revision++;
  }else{
    // UI normalisation may save without a user edit. Do not drop the outbox.
    v14Persist(v14MergeLocal());v14Baseline=clone(db);
  }
  v14UpdateBadge();
};
function v14UpdateBadge(){
  const button=document.getElementById('accountsBtn');
  if(!button)return;
  const count=v14Conflicts().length;
  button.textContent=v14Session?`${v14Session.user.name} · ${v14Session.label}${count?' · ⚠ '+count:''}`:'Аккаунты';
  const sync=document.getElementById('syncNowBtn');
  if(sync){
    const ack=v14Session?new Set(v14Envelope().ack):null;
    const pending=v14Session?v14Replica.list().filter(e=>!ack.has(e.id)).length:0;
    const kind=!v14Session?'':v14NetworkBusy?'busy':v14LastError?'error':count?'conflict':pending?'pending':'ok';
    sync.className='btn icon sync-btn'+(kind?' '+kind:'');
    sync.title=!cloudConnected()?'Синхронизация: подключите базу данных или Яндекс Диск':
      !v14Session?'Синхронизация: войдите в аккаунт':
      v14NetworkBusy?'Синхронизация…':v14LastError?'Ошибка синхронизации: '+v14LastError+'. Нажмите, чтобы повторить':
      (pending?`Ожидают отправки: ${pending}. `:'Всё отправлено. ')+`Последний обмен: ${yandexLastSyncText()}. Нажмите, чтобы синхронизировать`;
    sync.setAttribute('aria-label',sync.title);
    sync.setAttribute('aria-busy',String(!!v14NetworkBusy));
  }
  const status=document.getElementById('syncStatus');
  status.hidden=!v14Session;
  if(v14Session){
    const ack=new Set(v14Envelope().ack);
    const pending=v14Replica.list().filter(e=>!ack.has(e.id)).length;
    status.textContent=v14LastError?'Ошибка синхронизации: '+v14LastError:
      v14NetworkBusy?'Синхронизация…':v14Waiting?`Получено не всё: ${v14Waiting} изменений ожидают недостающих пакетов`:pending?`Сохранено на этом устройстве · ожидают отправки: ${pending}`:
      `Изменения отправлены · последний обмен: ${yandexLastSyncText()}`;
  }
  const notice=document.getElementById('syncConflictNotice');
  notice.hidden=!count;
  notice.textContent=count?`Есть спорные изменения (${count}). Оба варианта сохранены. Открыть и выбрать…`:'';
}
function v14AdoptProjection(){
  db=v14Project();applyTheme(db.settings.theme);
  v14Baseline=clone(db);v14Revision++;
  state.groupId=db.groups.some(g=>g.id===state.groupId)?state.groupId:db.groups[0]?.id||null;
  closeEditingPages();renderMain();v14UpdateBadge();
}
async function v14Digest(text){
  if(!crypto?.subtle)throw Error('Для аккаунтов нужен современный браузер. Откройте HTML через localhost или HTTPS.');
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
function v14LoginName(login){
  const name=String(login).normalize('NFKC').trim().toLowerCase();
  if(!/^[a-zа-яё0-9_.-]{3,40}$/u.test(name))throw Error('Логин: 3–40 букв, цифр, точек, дефисов или подчёркиваний.');
  return name;
}
async function v14Password(password,salt){
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']);
  const bits=await crypto.subtle.deriveBits({name:'PBKDF2',salt:new TextEncoder().encode(salt),iterations:310000,hash:'SHA-256'},key,256);
  return Array.from(new Uint8Array(bits),b=>b.toString(16).padStart(2,'0')).join('');
}
// Yandex Disk transport: immutable files under app:/ of the shared OAuth application.
const GradebookYandex={
  id:'yandex',
  async ensureFolder(path){
    const res=await yandexApiFetch('https://cloud-api.yandex.net/v1/disk/resources?'+new URLSearchParams({path}),{method:'PUT'});
    if(res.status===409){
      const check=await yandexApiFetch('https://cloud-api.yandex.net/v1/disk/resources?'+new URLSearchParams({path}));
      if(!check.ok||(await check.json()).type!=='dir')throw Error('Вместо папки найден файл: '+path);
    }else if(!res.ok)throw Error('Не удалось создать папку: HTTP '+res.status);
  },
  async read(path){
    const res=await yandexApiFetch('https://cloud-api.yandex.net/v1/disk/resources/download?'+new URLSearchParams({path}));
    if(res.status===404)return null;
    const data=await res.json();
    if(!res.ok||!data.href)throw Error(data.message||'Не удалось получить файл: HTTP '+res.status);
    const file=await fetchWithRetry(data.href);
    if(!file.ok)throw Error('Не удалось скачать файл: HTTP '+file.status);
    return file.json();
  },
  async readMany(paths){
    // Up to 4 downloads at a time.
    const out=new Map();let next=0;
    const worker=async()=>{while(next<paths.length){const path=paths[next++];out.set(path,await this.read(path));}};
    await Promise.all(Array.from({length:Math.min(4,paths.length)},worker));
    return out;
  },
  async put(path,data){
    const res=await yandexApiFetch('https://cloud-api.yandex.net/v1/disk/resources/upload?'+new URLSearchParams({path,overwrite:'false'}));
    const link=await res.json();
    if(res.status===409)return;
    if(!res.ok||!link.href)throw Error(link.message||'Не удалось начать загрузку: HTTP '+res.status);
    const upload=await fetch(link.href,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
    if(!upload.ok&&upload.status!==409)throw Error('Не удалось отправить пакет: HTTP '+upload.status);
  },
  async list(folder){
    // Stable name sorting + full listing on every pass. No mutable manifest/cursor.
    // Uploads during paging shift offsets: if the total changed, list again (up to 3 times).
    for(let attempt=1;;attempt++){
      const {items,stable}=await v14ListPacketsOnce(folder);
      if(stable||attempt===3)return items.map(x=>x.name);
    }
  }
};
// The database, once connected on this device, replaces Yandex Disk for every journal.
function v14Backend(){return WEB_LOGIN||pgConnected()?GradebookPostgres:GradebookYandex;}
// Folders exist once created: check each only once per storage while the page is open.
const v14Folders=new Set();
async function v14EnsureFolder(path){
  const backend=v14Backend(),key=backend.id+'|'+path;
  if(v14Folders.has(key))return;
  await backend.ensureFolder(path);v14Folders.add(key);
}
function v14ReadCloud(path){return v14Backend().read(path);}
async function v14WriteImmutable(path,data,ownFile=false){
  await v14Backend().put(path,data);
  // Also verifies retries after a lost response, and simultaneous registration.
  const actual=await v14ReadCloud(path);
  // A packet name is random and only this device writes it: if it exists, it was uploaded
  // (its operations may since have been replaced by canonical variants of a duplicated ID).
  if(ownFile&&actual)return;
  if(GradebookSync.stable(actual)!==GradebookSync.stable(data))throw Error('Файл уже существует с другим содержимым. Данные не перезаписаны.');
}
function v14ValidateAccount(user,id){
  if(!user||user.schema!==14||user.id!==id||typeof user.name!=='string'||user.name.length>100||
    !/^[a-f0-9]{64}$/.test(user.passwordHash)||!/^[a-f0-9-]{20,100}$/.test(user.salt))
    throw Error('Некорректный файл аккаунта');
}
async function v14Authenticate(login,password,register=false,name='',offline=false){
  login=v14LoginName(login);
  const id=await v14Digest('gradebook-account:'+login),path=`${V14_ROOT}/accounts/${id}.json`;
  const cache=v14Read(V14_CACHE)||{};
  let user;
  if(register){
    if(password.length<8)throw Error('Пароль должен содержать не менее 8 символов.');
    if(!name.trim()||name.trim().length>100)throw Error('Укажите имя (до 100 символов).');
    await v14EnsureFolder(V14_ROOT);await v14EnsureFolder(V14_ROOT+'/accounts');
    if(await v14ReadCloud(path))throw Error('Этот логин уже занят. Войдите в аккаунт.');
    const salt=v14RandomId();
    user={schema:14,id,login,name:name.trim(),salt,passwordHash:await v14Password(password,salt)};
    await v14WriteImmutable(path,user);
  }else{
    user=offline?cache[id]:await v14ReadCloud(path);
    // Moving to a new storage: an account known on this device is carried over after the
    // password check. If someone registered the same login there first, the write fails.
    const moved=!offline&&!user&&cache[id];
    if(moved){
      v14ValidateAccount(cache[id],id);
      if(await v14Password(password,cache[id].salt)!==cache[id].passwordHash)throw Error('Неверный логин или пароль.');
      await v14EnsureFolder(V14_ROOT);await v14EnsureFolder(V14_ROOT+'/accounts');
      await v14WriteImmutable(path,cache[id]);user=cache[id];
    }
    if(!user)throw Error(offline?'Аккаунт ещё не сохранён на этом устройстве. Сначала войдите с интернетом.':'Неверный логин или пароль.');
    v14ValidateAccount(user,id);
    if(await v14Password(password,user.salt)!==user.passwordHash)throw Error('Неверный логин или пароль.');
  }
  v14ValidateAccount(user,id);
  const latest=v14Read(V14_CACHE)||{};latest[id]=user;
  localStorage.setItem(V14_CACHE,JSON.stringify(latest));return user;
}
async function v14Activate(user,mode,sharedName){
  if(state.dirty)throw Error('Сначала сохраните текущие изменения.');
  const label=mode==='shared'?String(sharedName||'').normalize('NFKC').trim().toLowerCase():'Личный журнал';
  if(!label||label.length>80)throw Error('Укажите имя общего журнала (до 80 символов).');
  const workspace=await v14Digest(mode==='shared'?'shared:'+label:'private:'+user.id);
  const session={user:{id:user.id,name:user.name,login:user.login},workspace,label,mode};
  const envelope=v14Read(v14Key(session));
  const replica=new GradebookSync.Replica(v14RandomId(),v14Author(user),envelope?.events||[]);
  // A new local journal starts from the shared genesis, not from this device's own
  // copy of the defaults: those raced with (and could revert) other teachers' edits.
  if(!envelope)replica.merge([V14_GENESIS]);
  const current=v14Replica&&v14Key(v14Session)===v14Key(session)?v14Replica.actor:null;
  // Re-opening the same journal in this tab keeps the identity this tab already holds.
  replica.actor=current&&(replica.clock[current]||0)===(v14Replica.clock[current]||0)?current:await v14ClaimActor(session,replica);
  try{
    if(state.dirty)throw Error('Сначала сохраните текущие изменения.');
    // Save the new profile first; storage failure leaves the active profile intact.
    v14Store(v14Key(session),v14Encode(envelope||{ack:[],packet:null,target:v14Backend().id},replica));
    sessionStorage.setItem(V14_SESSION,JSON.stringify(session));
  }catch(e){if(replica.actor!==current)v14Release(replica.actor,session);throw e;}
  if(v14Replica&&v14Replica.actor!==replica.actor)v14Release(v14Replica.actor);
  clearTimeout(yandexAutoTimer);v14Session=session;v14Replica=replica;v14LastError='';v14Waiting=0;
  v14AdoptProjection();closeModal();
  toast('Открыт '+label+'. Для старой базы используйте импорт JSON.');
  if(yadisk.autoSync)scheduleYandexAutoPush();
}
function v14Logout(){
  if(v14NetworkBusy||yandexSyncBusy)throw Error('Дождитесь завершения синхронизации.');
  if(state.dirty)throw Error('Сначала сохраните текущие изменения.');
  clearTimeout(yandexAutoTimer);sessionStorage.removeItem(V14_SESSION);
  if(v14Replica)v14Release(v14Replica.actor);
  v14Session=null;v14Replica=null;v14Baseline=null;v14Revision++;v14LastError='';v14Waiting=0;
  db=loadDB();state.groupId=db.groups[0]?.id||null;
  closeEditingPages();applyTheme(db.settings.theme||'light');renderMain();v14UpdateBadge();
}
function v14AccountsModal(){
  if(v14NetworkBusy||yandexSyncBusy){toast('Дождитесь завершения синхронизации');return;}
  const active=v14Session;
  openModal(`<div class="modal-head"><h3>Аккаунты · версия 14</h3><button class="btn" id="accountClose">Закрыть</button></div>
    <div class="modal-body">
    ${active?`<div class="cloud-card"><b>${esc(active.user.name)}</b> · ${esc(active.user.login)}<p>Журнал: ${esc(active.label)}</p>
      <button class="btn" id="accountConflicts">Спорные изменения (${v14Conflicts().length})</button>
      <button class="btn" id="accountLogout">Выйти</button></div>`:''}
    <p>${pgConnected()?'Журналы хранятся в базе данных':'Один Яндекс Диск и общий OAuth-токен для всех устройств'}. Каждый преподаватель входит под своим логином.</p>
    <div class="row"><div class="field"><label for="accountLogin">Логин</label><input id="accountLogin" autocomplete="username"></div>
    <div class="field"><label for="accountPassword">Пароль</label><input id="accountPassword" type="password" autocomplete="current-password"></div></div>
    <div class="field"><label for="accountName">Имя для нового аккаунта</label><input id="accountName" maxlength="100" autocomplete="name"></div>
    <div class="row"><div class="field"><label for="accountMode">Какой журнал открыть</label><select id="accountMode">
      <option value="shared">Общий: совместная работа</option><option value="private">Личный: отдельная база</option></select></div>
      <div class="field"><label for="accountWorkspace">Имя общего журнала</label><input id="accountWorkspace" value="основной" maxlength="80"></div></div>
    <p class="hint">Для совместной работы выберите одинаковое имя журнала. Личные журналы сохраняются отдельно.
    Старая локальная база остаётся доступна после выхода. Перенесите её через экспорт и импорт JSON один раз.</p>
    <label class="check-row"><input type="checkbox" id="accountOffline"><span>Войти офлайн в ранее использованный аккаунт</span></label>
    <p class="cloud-security">Пароль проверяет вход в интерфейс. Владельцы общего ${pgConnected()?'ключа команды имеют доступ ко всем данным в базе':'токена имеют доступ ко всем файлам на Диске'}: личные журналы не зашифрованы. Используйте общий ${pgConnected()?'ключ':'токен'} только в доверенной команде.</p>
    <p id="accountError" role="alert"></p>
    <div class="cloud-actions"><button class="btn primary" id="accountSignIn">Войти / открыть журнал</button>
      <button class="btn" id="accountRegister">Создать аккаунт</button><button class="btn" id="accountDatabase">База данных</button><button class="btn" id="accountDisk">Яндекс Диск</button></div></div>`);
  document.getElementById('accountClose').onclick=closeModal;
  document.getElementById('accountDisk').onclick=yandexDiskModal;
  document.getElementById('accountDatabase').onclick=databaseModal;
  document.getElementById('accountMode').onchange=e=>{document.getElementById('accountWorkspace').disabled=e.target.value==='private';};
  if(active){
    document.getElementById('accountConflicts').onclick=v14ConflictsModal;
    document.getElementById('accountLogout').onclick=()=>{try{v14Logout();v14AccountsModal();}catch(e){alert(e.message);}};
  }
  const act=async register=>{
    const login=document.getElementById('accountLogin').value,password=document.getElementById('accountPassword').value;
    const name=document.getElementById('accountName').value,mode=document.getElementById('accountMode').value;
    const workspace=document.getElementById('accountWorkspace').value,offline=document.getElementById('accountOffline').checked;
    const error=document.getElementById('accountError');
    const buttons=[...document.querySelectorAll('#modalBackdrop button')];buttons.forEach(b=>b.disabled=true);
    yandexSyncBusy=true;
    try{
      if(state.dirty)throw Error('Сначала сохраните текущие изменения.');
      const user=await v14Authenticate(login,password,register,name,offline);
      await v14Activate(user,mode,workspace);
    }catch(e){error.textContent=e.message;}
    finally{yandexSyncBusy=false;buttons.forEach(b=>b.disabled=false);}
  };
  document.getElementById('accountSignIn').onclick=()=>act(false);
  document.getElementById('accountRegister').onclick=()=>act(true);
}
async function v14ListPackets(folder){
  return (await v14Backend().list(folder)).filter(name=>/^packet_[a-f0-9-]+\.json$/.test(name));
}
async function v14ListPacketsOnce(folder){
  const items=[];let offset=0,total=null,stable=true;
  while(true){
    const res=await yandexApiFetch('https://cloud-api.yandex.net/v1/disk/resources?'+new URLSearchParams({path:folder,limit:'200',offset:String(offset),sort:'name'}));
    const data=await res.json();
    if(!res.ok||!data._embedded)throw Error(data.message||'Не удалось прочитать журнал изменений');
    const page=data._embedded.items;items.push(...page.filter(x=>x.type==='file'&&/^packet_[a-f0-9-]+\.json$/.test(x.name)));
    if(total!==null&&total!==data._embedded.total)stable=false;
    total=data._embedded.total;
    offset+=page.length;
    if(offset>=total)break;
    if(!page.length)throw Error('Неполный список файлов; повторите синхронизацию');
  }
  return {items:[...new Map(items.map(x=>[x.name,x])).values()],stable};
}
function v14CheckPacket(packet){
  if(!packet||packet.schema!=='gradebook-v14-packet'||packet.workspace!==v14Session.workspace||!Array.isArray(packet.events))
    throw Error('Несовместимый или чужой пакет изменений');
  packet.events.forEach(GradebookSync.validate);
}
async function v14Sync(silent=false){
  if(!v14Session)throw Error('Откройте «Аккаунты» и войдите. Старая база переносится через экспорт/импорт JSON.');
  if(v14NetworkBusy)throw Error('Синхронизация уже выполняется');
  if(state.dirty||document.querySelector('.journal-cell-input'))throw Error('Сначала сохраните текущие изменения.');
  v14NetworkBusy=true;v14LastError='';v14UpdateBadge();
  const revision=v14Revision;
  try{
    await v14EnsureFolder(V14_ROOT);await v14EnsureFolder(V14_ROOT+'/workspaces');
    const folder=V14_ROOT+'/workspaces/'+v14Session.workspace;
    await v14EnsureFolder(folder);
    let envelope=v14MergeLocal();
    // A different storage (e.g. moving from Yandex Disk to the database) has none of the
    // packets this device sent or received: send the whole local history there once.
    // Other devices do the same; operations are deduplicated by ID when merged.
    const target=v14Backend().id;
    if((envelope.target||'yandex')!==target){
      // The signed-in account goes along, so that it can sign in on other devices there.
      const account=WEB_LOGIN?null:(v14Read(V14_CACHE)||{})[v14Session.user.id];
      if(account){
        await v14EnsureFolder(V14_ROOT);await v14EnsureFolder(V14_ROOT+'/accounts');
        await v14WriteImmutable(`${V14_ROOT}/accounts/${account.id}.json`,account);
      }
      envelope.ack=[];envelope.downloaded=[];envelope.packet=null;envelope.target=target;
      v14Persist(envelope);
    }
    // Persist before network access; retries use exactly the same packet and filename.
    if(!envelope.packet){
      const ack=new Set(envelope.ack);
      const events=v14Replica.list().filter(e=>!ack.has(e.id));
      if(events.length)envelope.packet={name:'packet_'+v14RandomId()+'.json',data:{schema:'gradebook-v14-packet',workspace:v14Session.workspace,events}};
      v14Persist(envelope);
    }
    if(envelope.packet){
      await v14WriteImmutable(folder+'/'+envelope.packet.name,envelope.packet.data,true);
      // A tab may save new changes during the upload; keep its envelope/outbox.
      const latest=v14MergeLocal();
      latest.ack=[...new Set([...latest.ack,...envelope.packet.data.events.map(e=>e.id)])];
      if(latest.packet?.name===envelope.packet.name)latest.packet=null;
      v14Persist(latest);envelope=latest;
    }
    // Fetch every packet metadata; already known event IDs stay deduplicated.
    const known=new Set(envelope.downloaded||[]),fetched=new Map();
    const fetchNew=async()=>{
      const names=(await v14ListPackets(folder)).filter(name=>!known.has(name)&&!fetched.has(name));
      if(!names.length)return;
      const packets=await v14Backend().readMany(names.map(name=>folder+'/'+name));
      for(const name of names){
        const packet=packets.get(folder+'/'+name);
        // Listed but unreadable right now: fetched again on the next exchange.
        if(!packet)continue;
        v14CheckPacket(packet);fetched.set(name,packet.events);
      }
    };
    const missing=()=>{
      const have=new Set(v14Replica.list().map(e=>e.id));
      for(const list of fetched.values())for(const e of list)have.add(e.id);
      return [...fetched.values()].flat().flatMap(GradebookSync.dependencies).filter(id=>!have.has(id));
    };
    await fetchNew();
    // A listing can lag behind recent uploads: look again before merging a partial set.
    for(let round=1;round<=2&&missing().length;round++){
      await new Promise(resolve=>setTimeout(resolve,V14_RELIST_MS*round));
      await fetchNew();
    }
    if(state.dirty||document.querySelector('.journal-cell-input')||revision!==v14Revision)
      throw Error('Правки сохранены; база изменилась во время обмена. Повторите синхронизацию.');
    // Stage validation so a broken packet cannot partially alter the local replica.
    const latest=v14MergeLocal();
    const next=new GradebookSync.Replica(v14Replica.actor,v14Author(),v14Replica.list());
    // Merge what is complete now; operations still lacking dependencies wait for the next
    // exchange, and their packets are not marked as downloaded.
    const waiting=next.mergeReady([...fetched.values()].flat());
    const waitingIds=new Set(waiting.map(e=>e.id));
    const received=[...fetched.values()].flat().filter(e=>!waitingIds.has(e.id));
    const downloaded=[...fetched].filter(([,list])=>list.every(e=>!waitingIds.has(e.id))).map(([name])=>name);
    if(waiting.length)console.warn('Gradebook: нет зависимостей у операций',[...waitingIds].slice(0,20),
      'нужны:',[...new Set(waiting.flatMap(GradebookSync.dependencies).filter(id=>!next.events.has(id)&&!waitingIds.has(id)))].slice(0,20));
    v14Waiting=waitingIds.size;
    const reissued=v14Heal(next);
    v14Replica=next;
    db=v14Project(next);v14Baseline=clone(db);
    latest.ack=[...new Set([...latest.ack,...received.map(e=>e.id)])];
    latest.downloaded=[...new Set([...(latest.downloaded||[]),...downloaded])];
    v14Persist(latest);v14AdoptProjection();
    yadisk.lastSyncAt=Date.now();saveYandexConfig();
    if(reissued)toast(`Найдена повторно использованная идентичность устройства. Повторно применено правок: ${reissued}.`);
    else if(waiting.length&&!silent)toast(`Получено не всё: ${waitingIds.size} изменений ждут недостающих пакетов и придут при следующем обмене.`);
    else if(!silent)toast(v14Conflicts().length?'Обмен завершён. Проверьте спорные изменения.':'Все доступные изменения объединены');
    // A concurrent upload can appear just after listing: the next poll retrieves it.
  }catch(e){v14LastError=e.message;throw e;}
  finally{v14NetworkBusy=false;v14UpdateBadge();}
}
function v14ConflictLabel(key){
  const [table,id,field]=JSON.parse(key);
  const names={groups:'Группа',students:'Студент',lessonTypes:'Тип занятия',lessons:'Занятие',results:'Оценка',layouts:'Рассадка',settings:'Настройки'};
  const fields={value:'результат',comment:'комментарий',stars:'баллы',name:'название',note:'заметка','$exists':'удаление / сохранение'};
  let record=id;
  if(table==='results'){
    const [sid,lid]=JSON.parse(id),student=db.students.find(s=>s.id===sid),lesson=db.lessons.find(l=>l.id===lid);
    record=(student?.name||sid)+' · '+(lesson?.date||lid);
  }else record=db[table]?.find?.(r=>r.id===id)?.name||record;
  return `${names[table]}: ${record} · ${fields[field]||field}`;
}
function v14ConflictsModal(){
  if(!v14Replica)return v14AccountsModal();
  const conflicts=v14Conflicts();
  openModal(`<div class="modal-head"><h3>Спорные изменения</h3><button class="btn" id="conflictsClose">Закрыть</button></div>
    <div class="modal-body"><p>Выберите нужное значение. Решение будет отправлено при синхронизации. Исходные варианты сохраняются в истории пакетов.
    Пока спор не решён, журнал показывает один и тот же временный вариант на всех устройствах.</p>
    ${conflicts.length?conflicts.map((c,i)=>`<div class="cloud-card"><b>${esc(v14ConflictLabel(c.key))}</b>${c.candidates.map((v,j)=>{
      const [, ,field]=JSON.parse(c.key);
      const value=v.change.unset?'Поле удалено':field==='$exists'?(v.change.value?'Сохранить запись':'Удалить запись'):JSON.stringify(v.change.value);
      return `<div class="settings-row"><div><strong>${esc(value)}</strong><div class="hint">${esc(v.event.author)} · ${esc(v.event.createdAt)}</div></div>
      <button class="btn" data-resolve="${i}" data-candidate="${j}">Выбрать</button></div>`;
    }).join('')}</div>`).join(''):'<p>Спорных изменений нет.</p>'}</div>`);
  document.getElementById('conflictsClose').onclick=closeModal;
  document.querySelectorAll('[data-resolve]').forEach(button=>button.onclick=()=>{
    try{
      if(state.dirty||yandexSyncBusy||v14NetworkBusy)throw Error('Сначала сохраните правки и дождитесь синхронизации.');
      const c=conflicts[Number(button.dataset.resolve)],candidate=c.candidates[Number(button.dataset.candidate)];
      const envelope=v14MergeLocal();v14Append([candidate.change]);
      db=v14Project();v14Persist(envelope);v14AdoptProjection();
      scheduleYandexAutoPush();v14ConflictsModal();
    }catch(e){alert(e.message);}
  });
}
// Replace every legacy entry point. Never write journal-sync.json from v14.
yandexSyncNow=v14Sync;
yandexUploadSnapshot=v14Sync;
yandexVersionsModal=function(){
  if(!v14Session){toast('Войдите в аккаунт');return;}
  const events=v14Replica.list().slice().sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||b.id.localeCompare(a.id));
  openModal(`<div class="modal-head"><h3>История изменений</h3><button class="btn" id="historyClose">Закрыть</button></div>
    <div class="modal-body"><p>Все пакеты хранятся без автоматического удаления. Для восстановления импортируйте JSON: он станет новым набором изменений.</p>
    ${events.map(e=>`<div class="settings-row"><div>${esc(e.author)} · ${esc(e.createdAt)}<div class="hint">${e.changes.length} полей · ${esc(e.id)}</div></div></div>`).join('')}</div>`);
  document.getElementById('historyClose').onclick=closeModal;
};
const v14OldDiskModal=yandexDiskModal;
yandexDiskModal=function(){
  v14OldDiskModal();
  const card=document.getElementById('yandexSyncNowBtn').closest('.cloud-card');
  card.querySelector('.hint').textContent='Версия 14 объединяет изменения по полям. Для обмена войдите в аккаунт. Отправка и получение выполняют одинаковый безопасный обмен; спорные значения сохраняются.';
  document.querySelector('.cloud-path').textContent=v14Session?V14_ROOT+'/workspaces/'+v14Session.workspace:V14_ROOT;
  document.getElementById('yandexDownloadBtn').onclick=async()=>{
    await withYandexUiTask(()=>v14Sync(false));yandexDiskModal();
  };
  const accountButton=document.createElement('button');accountButton.className='btn';accountButton.textContent='Аккаунты и журналы';
  accountButton.onclick=v14AccountsModal;card.querySelector('.cloud-actions').prepend(accountButton);
};
document.getElementById('accountsBtn').onclick=v14AccountsModal;
document.getElementById('syncNowBtn').onclick=async()=>{
  if(!cloudConnected()){databaseModal();return;}
  if(!v14Session){v14AccountsModal();return;}
  if(v14NetworkBusy||yandexSyncBusy){toast('Синхронизация уже выполняется');return;}
  if(state.dirty||document.querySelector('.journal-cell-input')){toast('Сначала сохраните текущие изменения');return;}
  await withYandexUiTask(()=>v14Sync(false));
};
document.getElementById('syncConflictNotice').onclick=v14ConflictsModal;
// Other tabs retain their own drafts; their next save merges the durable local log.
window.addEventListener('storage',event=>{
  if(!v14Session||event.key!==v14Key()||state.dirty||document.querySelector('.journal-cell-input')||v14NetworkBusy)return;
  try{v14MergeLocal();v14AdoptProjection();}catch(e){alert('Не удалось прочитать изменения другой вкладки: '+e.message);}
});
try{
  const saved=JSON.parse(sessionStorage.getItem(V14_SESSION)||'null');
  if(saved&&(!WEB_LOGIN||webAuth?.email===saved.user.login)){
    const envelope=v14Read(v14Key(saved));
    if(!envelope)throw Error('Локальный журнал аккаунта не найден. Войдите заново.');
    const replica=new GradebookSync.Replica(v14RandomId(),v14Author(saved.user),envelope.events);
    v14Replica=replica;v14Session=saved;db=v14Project();v14Baseline=clone(db);
    state.groupId=db.groups[0]?.id||null;applyTheme(db.settings.theme);
    // The page starts synchronously with a provisional identity; switch to a reusable one
    // if this tab has not written anything yet.
    v14ClaimActor(saved,replica).then(actor=>{
      if(v14Replica===replica&&!replica.clock[replica.actor])replica.actor=actor;
      else if(v14Replica?.actor!==actor)v14Release(actor,saved);
    });
  }
}catch(e){sessionStorage.removeItem(V14_SESSION);alert('Не удалось открыть аккаунт: '+e.message);}
v14UpdateBadge();
