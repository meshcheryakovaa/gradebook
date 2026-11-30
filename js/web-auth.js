/* The hosted app uses a per-user Supabase session, separate from standalone credentials. */
const WEB_AUTH_KEY='gradebook_web_auth';
const WEB_LOGIN=globalThis.GRADEBOOK_CONFIG?.webLogin===true||
  (location.hostname==='meshcheryakovaa.github.io'&&/^\/gradebook(?:\/|$)/.test(location.pathname));
let webAuth=null,webRefresh=null;

function webReadAuth(){
  try{
    const saved=JSON.parse(sessionStorage.getItem(WEB_AUTH_KEY)||'null');
    if(typeof saved?.access_token==='string'&&(saved.gradebook===true||typeof saved.refresh_token==='string')&&
      typeof saved.email==='string'&&Number.isFinite(saved.expiresAt)&&
      (saved.gradebook!==true||saved.expiresAt>Date.now()))return saved;
  }catch(e){}
  return null;
}
if(WEB_LOGIN)webAuth=webReadAuth();

function webClearAuth(){
  webAuth=null;
  sessionStorage.removeItem(WEB_AUTH_KEY);
}
async function webRequest(path,body,token){
  const {url,apiKey}=GRADEBOOK_PRESET;
  if(!url||!apiKey)throw Error('Вход временно недоступен. Сообщите администратору журнала.');
  const headers={'Content-Type':'application/json',apikey:apiKey};
  if(token)headers.Authorization='Bearer '+token;
  let response;
  try{response=await fetch(url+path,{method:'POST',headers,body:JSON.stringify(body)});}
  catch(e){throw Error('Нет связи с сервером журнала. Проверьте подключение и повторите вход.');}
  const data=await response.json().catch(()=>null);
  if(!response.ok){
    const error=Error(data?.message||data?.msg||'Ошибка сервера журнала.');
    error.status=response.status;error.code=data?.error_code||data?.code;
    throw error;
  }
  return data;
}
function webSaveAuth(data,email){
  if(!data?.access_token||!data.refresh_token||!Number.isFinite(data.expires_in))
    throw Error('Сервер не вернул сеанс входа.');
  const session={access_token:data.access_token,refresh_token:data.refresh_token,
    expiresAt:Date.now()+data.expires_in*1000,email};
  sessionStorage.setItem(WEB_AUTH_KEY,JSON.stringify(session));webAuth=session;
}
const GRADEBOOK_SESSION_PATH='/functions/v1/gradebook-session';
async function webSignIn(login,password){
  if(!login.includes('@')){
    const data=await webRequest(GRADEBOOK_SESSION_PATH,{action:'login',login,password});
    if(typeof data?.token!=='string'||!Number.isFinite(data.expiresAt))
      throw Error('Сервер не вернул сеанс входа.');
    webAuth={gradebook:true,access_token:data.token,expiresAt:data.expiresAt,email:login};
    sessionStorage.setItem(WEB_AUTH_KEY,JSON.stringify(webAuth));
    return;
  }

  let data;
  try{data=await webRequest('/auth/v1/token?grant_type=password',{email:login,password});}
  catch(e){
    if(e.code==='invalid_credentials'||e.code==='email_not_confirmed'||e.status===400)
      throw Error('Проверьте почту, пароль и подтверждение почты.');
    if(e.status===429)throw Error('Слишком много попыток. Повторите вход позже.');
    throw e;
  }
  webSaveAuth(data,login);
}
async function webAccessToken(){
  if(!webAuth)throw Error('Войдите в аккаунт для синхронизации.');
  if(webAuth.expiresAt>Date.now()+30000)return webAuth.access_token;
  if(webAuth.gradebook){
    webClearAuth();
    throw Error('Сеанс истёк. Войдите снова.');
  }
  if(!webRefresh){
    const current=webAuth;
    webRefresh=(async()=>{
      try{
        const data=await webRequest('/auth/v1/token?grant_type=refresh_token',{refresh_token:current.refresh_token});
        if(webAuth!==current)throw Error('Войдите снова.');
        webSaveAuth(data,current.email);
        return webAuth.access_token;
      }catch(e){
        if(webAuth===current&&(e.status===400||e.status===401)){
          webClearAuth();
          throw Error('Сеанс истёк. Войдите снова.');
        }
        throw e;
      }
    })().finally(()=>{webRefresh=null;});
  }
  return webRefresh;
}
async function webRpc(action,args={}){
  const gradebook=webAuth?.gradebook===true;
  const token=await webAccessToken();
  if(gradebook)return webRequest(GRADEBOOK_SESSION_PATH,{action,args},token);
  return webRequest('/rest/v1/rpc/gradebook_web',{p_action:action,p_args:args},token);
}
