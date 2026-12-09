import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import {
  ArrowLeft, Search, Plus, Send, LogOut, X, CheckCheck, Moon, Sun,
  LoaderCircle, Lock, ShieldCheck, Bell, BellOff, Users, UserRound, Settings,
  ImagePlus, Pencil, MessageCircle, UserPlus
} from 'lucide-react';
import { supabase } from './supabase';
import { decryptMessage, encryptMessage, ensureLocalDevice } from './e2ee';
import type { LocalDevice, PublicDevice } from './e2ee';
import { disablePush, enablePush, getPushEnabled, pushSupported } from './push';

type Profile={id:string;username:string|null;display_name:string|null;avatar_url:string|null;about?:string};
type Chat={id:string;kind:'direct'|'group';title:string|null;updated_at:string;peer?:Profile;members?:Profile[];last?:{body:string|null;encrypted_payload?:string|null;created_at:string;sender_id:string}};
type Msg={id:string;conversation_id:string;sender_id:string;body:string|null;encrypted_payload?:string|null;encryption_version?:number|null;sender_device_id?:string|null;created_at:string;profile?:Profile;displayBody?:string;isEncrypted?:boolean};
const initials=(s:string)=>s.trim().split(/\s+/).slice(0,2).map(x=>x[0]).join('').toUpperCase()||'N';
const clock=(s:string)=>new Date(s).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
const err=(e:unknown)=>e instanceof Error?e.message:'Произошла ошибка. Попробуйте ещё раз.';

function Avatar({profile,size='normal'}:{profile?:Profile|null;size?:'normal'|'small'}) {
  const name=profile?.display_name||profile?.username||'NEXO';
  return <div className={`avatar ${size==='small'?'small':''}`}>{profile?.avatar_url?<img src={profile.avatar_url} alt="" />:initials(name)}</div>;
}

export default function App(){
  const [session,setSession]=useState<Session|null>(null),[checking,setChecking]=useState(true);
  const [email,setEmail]=useState(''),[password,setPassword]=useState(''),[display,setDisplay]=useState('');
  const [register,setRegister]=useState(false),[authBusy,setAuthBusy]=useState(false),[authError,setAuthError]=useState('');
  const [me,setMe]=useState<Profile|null>(null),[device,setDevice]=useState<LocalDevice|null>(null);
  const [chats,setChats]=useState<Chat[]>([]),[active,setActive]=useState<Chat|null>(null),[messages,setMessages]=useState<Msg[]>([]);
  const [draft,setDraft]=useState(''),[query,setQuery]=useState(''),[people,setPeople]=useState<Profile[]>([]);
  const [selected,setSelected]=useState<string[]>([]),[groupTitle,setGroupTitle]=useState('');
  const [showPeople,setShowPeople]=useState(false),[showGroup,setShowGroup]=useState(false),[showProfile,setShowProfile]=useState(false);
  const [profileName,setProfileName]=useState(''),[profileUsername,setProfileUsername]=useState(''),[profileAbout,setProfileAbout]=useState('');
  const [avatarFile,setAvatarFile]=useState<File|null>(null),[savingProfile,setSavingProfile]=useState(false);
  const [loading,setLoading]=useState(false),[sending,setSending]=useState(false),[mobileChat,setMobileChat]=useState(false);
  const [dark,setDark]=useState(true),[error,setError]=useState(''),[pushEnabled,setPushEnabled]=useState(false),[pushBusy,setPushBusy]=useState(false);
  const bottom=useRef<HTMLDivElement>(null),input=useRef<HTMLInputElement>(null);

  useEffect(()=>{
    supabase.auth.getSession().then(({data})=>{setSession(data.session);setChecking(false);});
    const {data:{subscription}}=supabase.auth.onAuthStateChange((_event,next)=>{setSession(next);setChecking(false);});
    return()=>subscription.unsubscribe();
  },[]);
  useEffect(()=>{
    if(session?.user){void bootstrap();void getPushEnabled().then(setPushEnabled).catch(()=>setPushEnabled(false));}
    else{setMe(null);setDevice(null);setChats([]);setActive(null);setMessages([]);}
  },[session?.user.id]);
  async function bootstrap(){
    const u = session.user;
const fallback = (u.email || 'user').split('@')[0];

const { data: existing, error: profileReadError } =
  await supabase.from('nexo_profiles')
    .select('*')
    .eq('id', u.id)
    .maybeSingle();

if (profileReadError) throw new Error(profileReadError.message);

let profile = existing;

if (!profile) {
  const { data: created, error: createError } =
    await supabase.from('nexo_profiles')
      .insert({
        id: u.id,
        display_name: (u.user_metadata?.display_name as string) || fallback,
        username: (u.user_metadata?.username as string) || null
      })
      .select('*')
      .single();

  if (createError) throw new Error(createError.message);
  profile = created;
}

setMe(profile as Profile | null);
await loadChats();
  async function loadChats(){
    if(!session?.user)return;setLoading(true);
    const {data:members,error:mErr}=await supabase.from('nexo_members').select('conversation_id').eq('user_id',session.user.id);
    if(mErr){setError(mErr.message);setLoading(false);return;}
    const ids=(members||[]).map(x=>x.conversation_id);
    if(!ids.length){setChats([]);setLoading(false);return;}
    const {data:rows,error:cErr}=await supabase.from('nexo_conversations').select('*').in('id',ids).order('updated_at',{ascending:false});
    if(cErr){setError(cErr.message);setLoading(false);return;}
    const built:Chat[]=[];
    for(const row of rows||[]){
      const {data:ms}=await supabase.from('nexo_members').select('user_id').eq('conversation_id',row.id);
      const userIds=(ms||[]).map(x=>x.user_id);
      const {data:profiles}=await supabase.from('nexo_profiles').select('*').in('id',userIds);
      const list=(profiles||[]) as Profile[];
      const {data:last}=await supabase.from('nexo_messages').select('body,encrypted_payload,created_at,sender_id')
        .eq('conversation_id',row.id).order('created_at',{ascending:false}).limit(1).maybeSingle();
      const peer=list.find(p=>p.id!==session.user.id);
      built.push({...row,peer,members:list,last:last||undefined});
    }
    setChats(built);setLoading(false);
  }
  async function decryptRows(rows:Msg[],chatId:string):Promise<Msg[]>{
    if(!device)return rows.map(r=>({...r,displayBody:r.body||'Ключи устройства ещё не готовы.'}));
    const ids=[...new Set(rows.map(r=>r.sender_device_id).filter((x):x is string=>Boolean(x)))];
    const {data}=ids.length?await supabase.from('nexo_devices')
      .select('id,user_id,identity_key_public,signed_prekey_public,signed_prekey_signature,revoked_at').in('id',ids):{data:[] as PublicDevice[]};
    const map=new Map<string,PublicDevice>((data||[]).map(d=>[d.id,d as PublicDevice]));
    return Promise.all(rows.map(async r=>{
      if(r.body!==null)return {...r,displayBody:r.body,isEncrypted:false};
      if(!r.encrypted_payload||!r.sender_device_id)return {...r,displayBody:'Неизвестный формат сообщения.'};
      try{return {...r,displayBody:await decryptMessage(r.encrypted_payload,chatId,r.id,r.sender_device_id,device,map.get(r.sender_device_id)),isEncrypted:true};}
      catch{return {...r,displayBody:'Не удалось расшифровать на этом устройстве.',isEncrypted:true};}
    }));
  }
  async function openChat(chat:Chat){
    setActive(chat);setMobileChat(true);setShowPeople(false);setShowGroup(false);setMessages([]);
    const {data,error:e}=await supabase.from('nexo_messages').select('*').eq('conversation_id',chat.id).order('created_at',{ascending:true}).limit(300);
    if(e){setError(e.message);return;}
    const rows=(data||[]) as Msg[],ids=[...new Set(rows.map(r=>r.sender_id))];
    const {data:profiles}=ids.length?await supabase.from('nexo_profiles').select('*').in('id',ids):{data:[] as Profile[]};
    const map=new Map<string,Profile>((profiles||[]).map(p=>[p.id,p as Profile]));
    const decoded=await decryptRows(rows,chat.id);
    setMessages(decoded.map(m=>({...m,profile:map.get(m.sender_id)})));
    if(session?.user)await supabase.from('nexo_members').update({last_read_at:new Date().toISOString()}).eq('conversation_id',chat.id).eq('user_id',session.user.id);
  }
  useEffect(()=>{
    if(!active||!device)return;
    const channel=supabase.channel(`nexo-${active.id}`).on('postgres_changes',
      {event:'INSERT',schema:'public',table:'nexo_messages',filter:`conversation_id=eq.${active.id}`},
      async payload=>{
        const row=payload.new as Msg,[processed]=await decryptRows([row],active.id);
        const {data:profile}=await supabase.from('nexo_profiles').select('*').eq('id',row.sender_id).maybeSingle();
        setMessages(prev=>prev.some(x=>x.id===row.id)?prev:[...prev,{...processed,profile:profile||undefined}]);
      }).subscribe();
    return()=>{void supabase.removeChannel(channel);};
  },[active?.id,device?.id]);
  useEffect(()=>{bottom.current?.scrollIntoView({behavior:'smooth'});},[messages]);
  useEffect(()=>{
    if(!session?.user)return;
    const channel=supabase.channel(`nexo-list-${session.user.id}`)
      .on('postgres_changes',{event:'*',schema:'public',table:'nexo_messages'},()=>{void loadChats();})
      .on('postgres_changes',{event:'*',schema:'public',table:'nexo_conversations'},()=>{void loadChats();})
      .subscribe();
    return()=>{void supabase.removeChannel(channel);};
  },[session?.user.id]);

  async function send(e:FormEvent){
    e.preventDefault();if(!draft.trim()||!active||!session?.user||!device)return;
    setSending(true);const plain=draft.trim();setDraft('');
    try{
      const {data:members,error:mErr}=await supabase.from('nexo_members').select('user_id').eq('conversation_id',active.id);
      if(mErr)throw new Error(mErr.message);
      const id=crypto.randomUUID(),participants=(members||[]).map(m=>m.user_id as string);
      const encrypted=await encryptMessage(plain,active.id,id,device,participants);
      const {data,error:e2}=await supabase.from('nexo_messages').insert({
        id,conversation_id:active.id,sender_id:session.user.id,body:null,
        encrypted_payload:JSON.stringify(encrypted),encryption_version:1,sender_device_id:device.id
      }).select('*').single();
      if(e2)throw new Error(e2.message);
      setMessages(prev=>prev.some(m=>m.id===data.id)?prev:[...prev,{...(data as Msg),displayBody:plain,isEncrypted:true,profile:me||undefined}]);
      await supabase.from('nexo_conversations').update({updated_at:new Date().toISOString()}).eq('id',active.id);
      const {error:pushError}=await supabase.functions.invoke(
  'nexo-push',
  {body:{message_id:data.id}}
);
if(pushError) {
  setError('Сообщение отправлено, но уведомление не отправлено: '+pushError.message);
}
      void loadChats();
    }catch(ex){setDraft(plain);setError(err(ex));}
    finally{setSending(false);input.current?.focus();}
  }
  async function searchPeople(value:string){
    setQuery(value);
    if(value.trim().length<2||!session?.user){setPeople([]);return;}
    const term=value.trim().replace(/[,%()]/g,'');
    const {data,error:e}=await supabase.from('nexo_profiles').select('*')
      .or(`display_name.ilike.%${term}%,username.ilike.%${term}%`).neq('id',session.user.id).limit(30);
    if(e){setError(e.message);return;}setPeople((data||[]) as Profile[]);
  }
  async function startDirect(profile:Profile){
    if(!session?.user)return;
    const {data,error:e}=await supabase.rpc('nexo_start_direct',{other_user:profile.id});
    if(e){setError(e.message);return;}
    const chat:Chat={id:data,kind:'direct',title:null,updated_at:new Date().toISOString(),peer:profile};
    await loadChats();await openChat(chat);
  }
  async function createGroup(e:FormEvent){
    e.preventDefault();if(!session?.user||!groupTitle.trim()||selected.length<2)return;
    try{
      const {data:conv,error:e1}=await supabase.from('nexo_conversations').insert({
        kind:'group',title:groupTitle.trim(),created_by:session.user.id,encryption_mode:'e2ee_v1'
      }).select('*').single();
      if(e1)throw new Error(e1.message);
      const ids=[session.user.id,...selected];
      const {error:e2}=await supabase.from('nexo_members').insert(ids.map((user_id,i)=>({
        conversation_id:conv.id,user_id,role:i===0?'owner':'member'
      })));
      if(e2)throw new Error(e2.message);
      const chat:Chat={...conv,kind:'group',members:[...(me?[me]:[]),...people.filter(p=>selected.includes(p.id))]};
      setGroupTitle('');setSelected([]);setShowGroup(false);await loadChats();await openChat(chat);
    }catch(ex){setError(err(ex));}
  }
  function openProfile(){
    setProfileName(me?.display_name||'');setProfileUsername(me?.username||'');
    setProfileAbout(me?.about||'');setAvatarFile(null);setShowProfile(true);
  }
  async function saveProfile(e:FormEvent){
    e.preventDefault();if(!session?.user||!me)return;
    const username=profileUsername.trim().replace(/^@/,'').toLowerCase();
    if(!/^[a-z0-9_]{3,24}$/.test(username)){setError('Никнейм: 3–24 символа, латиница, цифры и _');return;}
    if(!profileName.trim()){setError('Укажите отображаемое имя.');return;}
    setSavingProfile(true);
    try{
      let avatar_url=me.avatar_url;
      if(avatarFile){
        if(!['image/jpeg','image/png','image/webp'].includes(avatarFile.type))throw new Error('Аватар должен быть JPG, PNG или WebP.');
        if(avatarFile.size>5*1024*1024)throw new Error('Размер аватара не должен превышать 5 МБ.');
        const path=`${session.user.id}/${crypto.randomUUID()}.${avatarFile.type.split('/')[1]}`;
        const {error:uploadError}=await supabase.storage.from('nexo-avatars').upload(path,avatarFile,{upsert:true,contentType:avatarFile.type});
        if(uploadError)throw new Error(uploadError.message);
        avatar_url=supabase.storage.from('nexo-avatars').getPublicUrl(path).data.publicUrl;
      }
      const {data,error:e2}=await supabase.from('nexo_profiles').update({
        display_name:profileName.trim(),username,about:profileAbout.trim(),avatar_url
      }).eq('id',session.user.id).select('*').single();
      if(e2)throw new Error(e2.message);
      setMe(data as Profile);setShowProfile(false);await loadChats();
    }catch(ex){setError(err(ex));}
    finally{setSavingProfile(false);}
  }
  async function togglePush(){
    if(!session?.user||pushBusy)return;setPushBusy(true);
    try{if(pushEnabled){await disablePush(session.user.id);setPushEnabled(false);}
      else{await enablePush(session.user.id);setPushEnabled(true);}}
    catch(ex){setError(err(ex));}finally{setPushBusy(false);}
  }
  async function authSubmit(e:FormEvent){
    e.preventDefault();setAuthBusy(true);setAuthError('');
    const result=register
      ?await supabase.auth.signUp({email,password,options:{data:{display_name:display.trim()||email.split('@')[0]}}})
      :await supabase.auth.signInWithPassword({email,password});
    if(result.error)setAuthError(result.error.message);
    else if(register&&!result.data.session)setAuthError('Проверьте почту и подтвердите регистрацию.');
    setAuthBusy(false);
  }
  const visibleChats=useMemo(()=>chats.filter(c=>{
    const title=c.kind==='group'?c.title:(c.peer?.display_name||c.peer?.username||'');
    return !query||`${title} ${c.peer?.username||''}`.toLowerCase().includes(query.toLowerCase());
  }),[chats,query]);
  if(checking)return <div className="splash"><div className="logo">N</div><b>NEXO</b><LoaderCircle className="spin"/></div>;
  if(!session)return <main className="auth-page"><section className="auth-card">
    <div className="brand"><div className="logo">N</div><div><b>NEXO</b><small>КОМАНДА. СВЯЗЬ. ВОЗМОЖНОСТИ.</small></div></div>
    <h1>{register?'Создать аккаунт':'С возвращением'}</h1><p className="muted">{register?'Присоединяйтесь к NEXO.':'Войдите, чтобы продолжить общение.'}</p>
    <form className="form" onSubmit={authSubmit}>
      {register&&<label>Имя<input value={display} onChange={e=>setDisplay(e.target.value)} placeholder="Как вас называть"/></label>}
      <label>Электронная почта<input type="email" required value={email} onChange={e=>setEmail(e.target.value)} autoComplete="email"/></label>
      <label>Пароль<input type="password" required minLength={6} value={password} onChange={e=>setPassword(e.target.value)} autoComplete={register?'new-password':'current-password'}/></label>
      {authError&&<div className="notice">{authError}</div>}
      <button className="primary wide" disabled={authBusy}>{authBusy?<LoaderCircle className="spin"/>:register?'Создать аккаунт':'Войти'}</button>
    </form>
    <button className="link" onClick={()=>{setRegister(!register);setAuthError('');}}>{register?'Уже есть аккаунт? Войти':'Нет аккаунта? Зарегистрироваться'}</button>
  </section></main>;

  return <main className={`app ${dark?'dark':'light'}`}>
    <aside className={`sidebar ${mobileChat?'hide-mobile':''}`}>
      <header className="side-head"><div className="brand compact"><div className="logo">N</div><div><b>NEXO</b><small>MESSENGER 1.3</small></div></div>
        <button className="icon-btn" title="Новый чат" onClick={()=>{setShowPeople(true);setShowGroup(false);setQuery('');setPeople([]);}}><Plus/></button></header>
      <div className="me-row"><button className="profile-button" onClick={openProfile}><Avatar profile={me}/><span><b>{me?.display_name||'Пользователь'}</b><small>@{me?.username||'настроить профиль'}</small></span><Pencil size={14}/></button>
        <button className="icon-btn small-btn" onClick={()=>void togglePush()} disabled={pushBusy||!pushSupported()} title="Push">{pushBusy?<LoaderCircle className="spin"/>:pushEnabled?<Bell/>:<BellOff/>}</button>
        <button className="icon-btn small-btn" onClick={()=>setDark(!dark)} title="Тема">{dark?<Sun/>:<Moon/>}</button>
        <button className="icon-btn small-btn" onClick={()=>supabase.auth.signOut()} title="Выйти"><LogOut/></button>
      </div>
      <div className="section-title">{showPeople?'НОВЫЙ ДИАЛОГ':'СООБЩЕНИЯ'}</div>
      {showPeople?<div className="search-panel">
        <div className="search-box"><Search/><input placeholder="Имя или @username" value={query} onChange={e=>void searchPeople(e.target.value)}/><button onClick={()=>{setShowPeople(false);setShowGroup(false);setQuery('');}}><X/></button></div>
        <button className="group-create" onClick={()=>{setShowGroup(true);setSelected([]);setGroupTitle('');}}><Users/> Создать группу</button>
        <div className="people-list">{people.map(p=><button className="person-row" key={p.id} onClick={()=>void startDirect(p)}><Avatar profile={p}/><span><b>{p.display_name||p.username}</b><small>@{p.username||'без никнейма'}</small></span><MessageCircle/></button>)}
          {query.length>1&&!people.length&&<p className="empty">Ничего не найдено</p>}</div>
      </div>:<><div className="search-box chat-search"><Search/><input placeholder="Поиск по чатам" value={query} onChange={e=>setQuery(e.target.value)}/><button onClick={()=>setQuery('')}><X/></button></div>
        <div className="chat-list">{visibleChats.map(c=><button className={`chat-item ${active?.id===c.id?'selected':''}`} key={c.id} onClick={()=>void openChat(c)}>
          {c.kind==='group'?<div className="group-avatar"><Users/></div>:<Avatar profile={c.peer}/>}
          <span className="chat-info"><b>{c.kind==='group'?c.title:(c.peer?.display_name||c.peer?.username||'Диалог')}</b><small>{c.last?.body|| (c.last?.encrypted_payload?'🔒 Зашифрованное сообщение':c.kind==='group'?'Групповой чат':'Начните общение')}</small></span>
          <em>{c.kind==='group'?'ГРУППА':''}</em>
        </button>)}
        {!visibleChats.length&&!loading&&<div className="empty-list"><MessageCircle/><b>Пока тихо</b><p>Создайте первый диалог или группу.</p><button className="primary" onClick={()=>setShowPeople(true)}>Новый чат</button></div>}
        {loading&&<div className="empty">Загрузка чатов…</div>}</div></>}
      <footer className="side-footer"><span><i/> NEXO 1.3</span><span>Сквозное шифрование</span></footer>
    </aside>
    <section className={`conversation ${mobileChat?'show-mobile':''}`}>
      {active?<><header className="conversation-head"><button className="icon-btn back" onClick={()=>setMobileChat(false)}><ArrowLeft/></button>
        {active.kind==='group'?<div className="group-avatar"><Users/></div>:<Avatar profile={active.peer}/>}
        <div className="head-person"><b>{active.kind==='group'?active.title:(active.peer?.display_name||active.peer?.username||'Диалог')}</b>
          <small>{active.kind==='group'?`${active.members?.length||0} участников · `:''}<ShieldCheck size={13}/> E2EE включено</small></div>
        <span className="secure"><Lock/> E2EE</span>
      </header><div className="messages">
        <div className="date-chip">Защищённая переписка</div>
        {messages.map(m=>{const own=m.sender_id===session.user.id;return <div className={`message-row ${own?'own':''}`} key={m.id}>
          {!own&&<Avatar profile={m.profile} size="small"/>}
          <div className="bubble">{!own&&active.kind==='group'&&<b className="sender-name">{m.profile?.display_name||'Участник'}</b>}
            <div className="bubble-text">{m.displayBody??m.body??'Зашифрованное сообщение'}</div>
            <div className="bubble-meta">{m.isEncrypted&&<Lock/>}<span>{clock(m.created_at)}</span>{own&&<CheckCheck/>}</div></div>
        </div>;})}
        {!messages.length&&<div className="first-message"><div className="empty-icon"><ShieldCheck/></div><b>Это начало диалога</b><p>Сообщения шифруются на устройствах участников.</p></div>}
        <div ref={bottom}/></div>
      <form className="composer" onSubmit={send}><input ref={input} value={draft} onChange={e=>setDraft(e.target.value)} placeholder="Написать сообщение…"/>
        <button className="send-btn" disabled={!draft.trim()||sending||!device}>{sending?<LoaderCircle className="spin"/>:<Send/>}</button></form>
      </>:<div className="welcome"><div className="welcome-art"><div className="welcome-logo">N</div><span/></div>
        <h1>Всё важное —<br/><strong>в одном месте.</strong></h1><p>Выберите диалог или найдите человека,<br/>чтобы начать общение в NEXO.</p>
        <button className="primary" onClick={()=>setShowPeople(true)}><Plus/> Новый диалог</button><small>КОМАНДА. СВЯЗЬ. ВОЗМОЖНОСТИ.</small></div>}
    </section>

    {showGroup&&<div className="modal-backdrop"><form className="modal" onSubmit={createGroup}>
      <header><div><h2>Новая группа</h2><p>Добавьте участников и задайте название.</p></div><button type="button" className="icon-btn" onClick={()=>setShowGroup(false)}><X/></button></header>
      <label>Название группы<input required maxLength={60} value={groupTitle} onChange={e=>setGroupTitle(e.target.value)} placeholder="Например, Команда проекта"/></label>
      <label>Найти участников<input value={query} onChange={e=>void searchPeople(e.target.value)} placeholder="Введите имя или @username"/></label>
      <div className="member-picker">{people.map(p=><label className="member-choice" key={p.id}><input type="checkbox" checked={selected.includes(p.id)} onChange={e=>setSelected(prev=>e.target.checked?[...prev,p.id]:prev.filter(x=>x!==p.id))}/><Avatar profile={p}/><span><b>{p.display_name||p.username}</b><small>@{p.username||'—'}</small></span></label>)}</div>
      <div className="modal-actions"><span>{selected.length} выбрано</span><button className="primary" disabled={!groupTitle.trim()||selected.length<2}>Создать группу</button></div>
    </form></div>}

    {showProfile&&<div className="modal-backdrop"><form className="modal profile-modal" onSubmit={saveProfile}>
      <header><div><h2>Мой профиль</h2><p>Информация, которую увидят другие участники.</p></div><button type="button" className="icon-btn" onClick={()=>setShowProfile(false)}><X/></button></header>
      <div className="avatar-edit"><Avatar profile={me}/><label className="file-pick"><ImagePlus/> Загрузить аватар<input type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>setAvatarFile(e.target.files?.[0]||null)}/></label>{avatarFile&&<small>{avatarFile.name}</small>}</div>
      <label>Отображаемое имя<input required maxLength={60} value={profileName} onChange={e=>setProfileName(e.target.value)}/></label>
      <label>Никнейм<input required maxLength={24} value={profileUsername} onChange={e=>setProfileUsername(e.target.value)} placeholder="username"/><small>3–24 символа: латиница, цифры, подчёркивание.</small></label>
      <label>О себе<textarea maxLength={160} value={profileAbout} onChange={e=>setProfileAbout(e.target.value)} placeholder="Коротко о себе"/></label>
      <div className="modal-actions"><span>@{profileUsername.replace(/^@/,'')}</span><button className="primary" disabled={savingProfile}>{savingProfile?<LoaderCircle className="spin"/>:'Сохранить'}</button></div>
    </form></div>}
    {error&&<button className="toast" onClick={()=>setError('')}>{error}<X/></button>}
  </main>;
}
