import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import {
  ArrowLeft, Search, Plus, Send, LogOut, X, CheckCheck, Moon, Sun,
  LoaderCircle, Lock, ShieldCheck, Bell, BellOff, Users, UserRound, Settings,
  ImagePlus, Pencil, MessageCircle, UserPlus, Mic, Square
} from 'lucide-react';
import { supabase } from './supabase';
import { decryptMessage, encryptMessage, encryptVoiceBlob, decryptVoiceBlob, ensureLocalDevice } from './e2ee';
import type { LocalDevice, PublicDevice } from './e2ee';
import { disablePush, enablePush, getPushEnabled, pushSupported } from './push';

type Profile={id:string;username:string|null;display_name:string|null;avatar_url:string|null;about?:string};
type Chat={id:string;kind:'direct'|'group';title:string|null;updated_at:string;peer?:Profile;members?:Profile[];last?:{body:string|null;encrypted_payload?:string|null;created_at:string;sender_id:string}};
type Msg={id:string;conversation_id:string;sender_id:string;body:string|null;encrypted_payload?:string|null;encryption_version?:number|null;sender_device_id?:string|null;created_at:string;profile?:Profile;displayBody?:string;isEncrypted?:boolean};
type VoicePayload={type:'nexo-voice-v1';mimeType:string;storagePath?:string;key?:string;iv?:string;audio?:string;transcript:string;duration?:number};
type SpeechResultLike=ArrayLike<{transcript:string}>&{isFinal:boolean};
type SpeechRecognitionEventLike={resultIndex:number;results:ArrayLike<SpeechResultLike>};
type SpeechRecognitionLike={lang:string;continuous:boolean;interimResults:boolean;onresult:((event:SpeechRecognitionEventLike)=>void)|null;onerror:(()=>void)|null;onend:(()=>void)|null;start:()=>void;stop:()=>void};
type SpeechRecognitionConstructorLike=new()=>SpeechRecognitionLike;
const parseVoice=(value?:string):VoicePayload|null=>{
  if(!value)return null;
  try{
    const data=JSON.parse(value) as Partial<VoicePayload>;
    const safeMime=/^audio\/(webm|ogg|mp4|mpeg|wav)(;codecs=[a-z0-9.-]+)?$/i.test(data.mimeType||'');
    const legacyAudio=typeof data.audio==='string'&&data.audio.length>0&&data.audio.length<=900_000;
    const safePath=/^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.bin$/i.test(data.storagePath||'');
    const safeKey=/^[A-Za-z0-9+/]{43}=$/.test(data.key||'');
    const safeIv=/^[A-Za-z0-9+/]{16}$/.test(data.iv||'');
    const safeDuration=data.duration===undefined||(typeof data.duration==='number'&&Number.isInteger(data.duration)&&data.duration>0&&data.duration<=15);
    return data.type==='nexo-voice-v1'&&safeMime&&typeof data.transcript==='string'&&data.transcript.length<=6000&&safeDuration&&(legacyAudio||(safePath&&safeKey&&safeIv))
      ?data as VoicePayload:null;
  }catch{return null;}
};
const initials=(s:string)=>s.trim().split(/\s+/).slice(0,2).map(x=>x[0]).join('').toUpperCase()||'N';
const clock=(s:string)=>new Date(s).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
const err=(e:unknown)=>e instanceof Error?e.message:'Произошла ошибка. Попробуйте ещё раз.';

function Avatar({profile,size='normal'}:{profile?:Profile|null;size?:'normal'|'small'}) {
  const name=profile?.display_name||profile?.username||'NEXO';
  return <div className={`avatar ${size==='small'?'small':''}`}>{profile?.avatar_url?<img src={profile.avatar_url} alt="" />:initials(name)}</div>;
}

function VoiceNote({voice,conversationId,messageId}:{voice:VoicePayload;conversationId:string;messageId:string}) {
  const [audioUrl,setAudioUrl]=useState('');
  const [loading,setLoading]=useState(false);
  const [loadError,setLoadError]=useState('');
  useEffect(()=>()=>{if(audioUrl)URL.revokeObjectURL(audioUrl);},[audioUrl]);
  async function loadAudio(){
    if(audioUrl||loading)return;
    setLoading(true);setLoadError('');
    try{
      if(!voice.storagePath||!voice.key||!voice.iv)throw new Error('В сообщении нет ключа зашифрованного аудио.');
      const {data,error}=await supabase.storage.from('nexo-voice').download(voice.storagePath);
      if(error)throw new Error(error.message);
      if(!data)throw new Error('Файл голосового сообщения не найден.');
      const clear=await decryptVoiceBlob(data,voice.key,voice.iv,voice.mimeType,`NEXO-VOICE-1|${conversationId}|${messageId}`);
      setAudioUrl(URL.createObjectURL(clear));
    }catch(ex){setLoadError(err(ex));}
    finally{setLoading(false);}
  }
  return <div className="voice-note">
    {voice.audio?<audio controls preload="none" src={`data:${voice.mimeType};base64,${voice.audio}`} aria-label="Голосовое сообщение"/>:
      audioUrl?<audio controls preload="none" src={audioUrl} aria-label="Голосовое сообщение"/>:
      <button type="button" className="voice-load" onClick={()=>void loadAudio()} disabled={loading}>{loading?<LoaderCircle className="spin"/>:<Mic/>}{loading?'Загрузка и расшифровка…':loadError?'Повторить загрузку':`Прослушать · 0:${String(voice.duration||0).padStart(2,'0')}`}</button>}
    {voice.transcript&&<p>{voice.transcript}</p>}
    {loadError&&<small role="status">{loadError}</small>}
    <small>Голосовое · E2EE · расшифровка браузером</small>
  </div>;
}

export default function App(){
  const [session,setSession]=useState<Session|null>(null),[checking,setChecking]=useState(true);
  const [startupIntro,setStartupIntro]=useState(false);
  const [email,setEmail]=useState(''),[password,setPassword]=useState(''),[display,setDisplay]=useState(''),[signupUsername,setSignupUsername]=useState('');
  const [register,setRegister]=useState(false),[authBusy,setAuthBusy]=useState(false),[authError,setAuthError]=useState('');
  const [me,setMe]=useState<Profile|null>(null),[device,setDevice]=useState<LocalDevice|null>(null);
  const [chats,setChats]=useState<Chat[]>([]),[active,setActive]=useState<Chat|null>(null),[messages,setMessages]=useState<Msg[]>([]);
  const [draft,setDraft]=useState(''),[query,setQuery]=useState(''),[people,setPeople]=useState<Profile[]>([]);
  const [selected,setSelected]=useState<string[]>([]),[groupTitle,setGroupTitle]=useState('');
  const [creatingGroup,setCreatingGroup]=useState(false);
  const [showPeople,setShowPeople]=useState(false),[showGroup,setShowGroup]=useState(false),[showProfile,setShowProfile]=useState(false);
  const [profileName,setProfileName]=useState(''),[profileUsername,setProfileUsername]=useState(''),[profileAbout,setProfileAbout]=useState('');
  const [avatarFile,setAvatarFile]=useState<File|null>(null),[savingProfile,setSavingProfile]=useState(false),[profileNotice,setProfileNotice]=useState('');
  const [loading,setLoading]=useState(false),[sending,setSending]=useState(false),[mobileChat,setMobileChat]=useState(false);
  const [dark,setDark]=useState(true),[error,setError]=useState(''),[pushEnabled,setPushEnabled]=useState(false),[pushBusy,setPushBusy]=useState(false);
  const [voiceRecording,setVoiceRecording]=useState(false),[voiceSeconds,setVoiceSeconds]=useState(0),[voiceTranscript,setVoiceTranscript]=useState('');
  const bottom=useRef<HTMLDivElement>(null),input=useRef<HTMLInputElement>(null),audioContext=useRef<AudioContext|null>(null);
  const startupBuffer=useRef<AudioBuffer|null>(null),recorderRef=useRef<MediaRecorder|null>(null),streamRef=useRef<MediaStream|null>(null);
  const recognitionRef=useRef<SpeechRecognitionLike|null>(null),voiceChunks=useRef<BlobPart[]>([]),voiceTranscriptRef=useRef('');
  const voiceInterval=useRef<number|null>(null),voiceStartedAt=useRef(0);

  useEffect(()=>()=>{if(voiceInterval.current!==null)window.clearInterval(voiceInterval.current);try{recognitionRef.current?.stop();}catch{/* Ignore cleanup races. */}if(recorderRef.current){recorderRef.current.onstop=null;if(recorderRef.current.state==='recording')recorderRef.current.stop();}streamRef.current?.getTracks().forEach(track=>track.stop());},[]);
  useEffect(()=>{
    void (async()=>{try{
      const response=await fetch('/nexo-signature.mp3.b64');if(!response.ok)return;
      const binary=atob((await response.text()).trim()),bytes=new Uint8Array(binary.length);
      for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
      const Context=window.AudioContext;if(!Context)return;
      audioContext.current??=new Context();
      startupBuffer.current=await audioContext.current.decodeAudioData(bytes.buffer);
    }catch{/* Login works even if the optional brand audio cannot load. */}})();
  },[]);
  function primeStartupAudio(){
    try{const Context=window.AudioContext;if(!Context)return;audioContext.current??=new Context();void audioContext.current.resume();}
    catch{/* Audio is an enhancement; login must work without it. */}
  }
  function playStartupSound(){
    try{
      const context=audioContext.current,buffer=startupBuffer.current;if(!context||!buffer)return;
      void context.resume();const source=context.createBufferSource(),gain=context.createGain();
      source.buffer=buffer;gain.gain.value=.72;source.connect(gain);gain.connect(context.destination);source.start();
    }catch{/* Some browsers block audio until a user gesture. */}
  }
  function showStartup(){setStartupIntro(true);window.setTimeout(()=>setStartupIntro(false),1350);}

  useEffect(()=>{
    supabase.auth.getSession().then(({data})=>{setSession(data.session);if(data.session)showStartup();setChecking(false);});
    const {data:{subscription}}=supabase.auth.onAuthStateChange((event,next)=>{setSession(next);if(event==='SIGNED_IN')showStartup();setChecking(false);});
    return()=>subscription.unsubscribe();
  },[]);
  useEffect(()=>{
    if(session?.user){void bootstrap();void getPushEnabled(session.user.id).then(setPushEnabled).catch(()=>setPushEnabled(false));}
    else{setMe(null);setDevice(null);setChats([]);setActive(null);setMessages([]);}
  },[session?.user.id]);
  useEffect(()=>{if(!session?.user)return;
    const channel=supabase.channel(`nexo-members-${session.user.id}`)
      .on('postgres_changes',{event:'*',schema:'public',table:'nexo_members',filter:`user_id=eq.${session.user.id}`},()=>{void loadChats();})
      .subscribe();
    return()=>{void supabase.removeChannel(channel);};
  },[session?.user.id]);
  async function bootstrap(){
    if(!session?.user)return;
    try{
      const local=await ensureLocalDevice(session.user.id);setDevice(local);
      const u=session.user, fallback=(u.email||'user').split('@')[0];
      const {data:existingProfile,error:profileLookupError}=await supabase.from('nexo_profiles').select('id,username,display_name').eq('id',u.id).maybeSingle();
      if(profileLookupError)throw new Error(profileLookupError.message);
      if(!existingProfile){
        const {error:insertError}=await supabase.from('nexo_profiles').insert({
          id:u.id,display_name:(u.user_metadata?.display_name as string)||fallback,
          username:(u.user_metadata?.username as string)||null
        });
        if(insertError){
          if(insertError.code!=='23505')throw new Error(insertError.message);
          const {data:createdByAnotherTab,error:verifyError}=await supabase.from('nexo_profiles').select('id').eq('id',u.id).maybeSingle();
          if(verifyError)throw new Error(verifyError.message);
          if(!createdByAnotherTab)throw new Error('Этот никнейм уже занят. Выберите другой в настройках профиля.');
        }
      }else{
        const profilePatch:{username?:string;display_name?:string}={};
        if(!existingProfile.username&&typeof u.user_metadata?.username==='string')profilePatch.username=u.user_metadata.username;
        if(!existingProfile.display_name&&typeof u.user_metadata?.display_name==='string')profilePatch.display_name=u.user_metadata.display_name;
        if(Object.keys(profilePatch).length){
          const {error:syncError}=await supabase.from('nexo_profiles').update(profilePatch).eq('id',u.id);
          if(syncError)throw new Error(syncError.message);
        }
      }
      const {data,error:profileError}=await supabase.from('nexo_profiles').select('*').eq('id',u.id).maybeSingle();
      if(profileError)throw new Error(profileError.message);
      setMe(data as Profile|null);await loadChats();
    }catch(e){setError(err(e));}
  }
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
      .on('postgres_changes',{event:'INSERT',schema:'public',table:'nexo_messages'},()=>{void loadChats();})
      .on('postgres_changes',{event:'*',schema:'public',table:'nexo_conversations'},()=>{void loadChats();})
      .subscribe(status=>{
        if(status==='CHANNEL_ERROR'||status==='TIMED_OUT')setError('Realtime Supabase не подключён. Проверьте публикацию nexo_messages и nexo_conversations.');
      });
    return()=>{void supabase.removeChannel(channel);};
  },[session?.user.id]);
  useEffect(()=>{
    if(!session?.user||!chats.length)return;
    const conversationId=new URLSearchParams(window.location.search).get('conversation');
    const chat=conversationId?chats.find(item=>item.id===conversationId):undefined;
    if(chat){void openChat(chat);window.history.replaceState({},'',window.location.pathname);}
  },[session?.user.id,chats]);

  async function dispatchPush(messageId:string){
    try{
      const {data,error}=await supabase.functions.invoke('nexo-push',{body:{message_id:messageId}});
      if(error)setError(`Сообщение доставлено, но push не отправлен: ${error.message}`);
      else if(data&&Number(data.sent)===0)console.info('NEXO push: нет активных подписок у участников.');
    }catch(ex){setError(`Сообщение доставлено, но push сервер недоступен: ${err(ex)}`);}
  }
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
      const {error:updateError}=await supabase.from('nexo_conversations').update({updated_at:new Date().toISOString()}).eq('id',active.id);
      if(updateError)console.warn('NEXO: сообщение отправлено, но список бесед не обновлён.',updateError.message);
      void dispatchPush(data.id);
      void loadChats();
    }catch(ex){setDraft(plain);setError(err(ex));}
    finally{setSending(false);input.current?.focus();}
  }
  async function startVoiceRecording(){
    if(!active||!session?.user||!device)return;
    if(!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder==='undefined'){setError('Браузер не поддерживает запись голосовых. Откройте NEXO по HTTPS и разрешите доступ к микрофону.');return;}
    try{
      const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,channelCount:1}});
      streamRef.current=stream;voiceChunks.current=[];voiceTranscriptRef.current='';setVoiceTranscript('');setVoiceSeconds(0);
      const mimeTypes=['audio/webm;codecs=opus','audio/ogg;codecs=opus','audio/mp4'].filter(type=>{try{return MediaRecorder.isTypeSupported(type);}catch{return false;}});
      let recorder:MediaRecorder|null=null,lastRecorderError:unknown=null;
      for(const mimeType of [...mimeTypes,'']){try{recorder=mimeType?new MediaRecorder(stream,{mimeType,audioBitsPerSecond:24000}):new MediaRecorder(stream);break;}catch(ex){lastRecorderError=ex;}}
      if(!recorder)throw new Error(`Браузер не смог создать запись. Обновите браузер и попробуйте снова. ${lastRecorderError?err(lastRecorderError):''}`);
      recorderRef.current=recorder;
      recorder.ondataavailable=event=>{if(event.data.size)voiceChunks.current.push(event.data);};
      recorder.onstop=()=>{
        const blob=new Blob(voiceChunks.current,{type:recorder.mimeType||'audio/webm'});
        stream.getTracks().forEach(track=>track.stop());streamRef.current=null;recorderRef.current=null;
        if(blob.size)void sendVoiceMessage(blob,voiceTranscriptRef.current.trim(),active);
        else setError('Запись пустая. Удерживайте кнопку, пока говорите.');
      };
      recorder.start(250);voiceStartedAt.current=Date.now();setVoiceRecording(true);
      voiceInterval.current=window.setInterval(()=>{
        const elapsed=Math.floor((Date.now()-voiceStartedAt.current)/1000);setVoiceSeconds(elapsed);
        if(elapsed>=15)stopVoiceRecording();
      },250);
      const recognitionApi=window as Window&{SpeechRecognition?:SpeechRecognitionConstructorLike;webkitSpeechRecognition?:SpeechRecognitionConstructorLike};
      const Recognition=recognitionApi.SpeechRecognition||recognitionApi.webkitSpeechRecognition;
      if(Recognition){
        try{
          const recognition=new Recognition();recognition.lang='ru-RU';recognition.continuous=true;recognition.interimResults=true;
          recognition.onresult=event=>{
            const text=Array.from(event.results).map(result=>result[0]?.transcript||'').join(' ').trim().slice(0,6000);
            voiceTranscriptRef.current=text;setVoiceTranscript(text);
          };
          recognition.onerror=()=>{recognitionRef.current=null;};
          recognition.onend=()=>{recognitionRef.current=null;};
          recognitionRef.current=recognition;recognition.start();
        }catch{recognitionRef.current=null;}
      }
    }catch(ex){streamRef.current?.getTracks().forEach(track=>track.stop());streamRef.current=null;setVoiceRecording(false);setError(err(ex));}
  }
  function stopVoiceRecording(){
    if(voiceInterval.current!==null){window.clearInterval(voiceInterval.current);voiceInterval.current=null;}
    try{recognitionRef.current?.stop();}catch{/* Recognition may already have ended. */}
    recognitionRef.current=null;setVoiceRecording(false);
    if(recorderRef.current?.state==='recording')recorderRef.current.stop();
  }
  async function sendVoiceMessage(blob:Blob,transcript:string,chat:Chat|null){
    if(!chat||!session?.user||!device)return;
    if(blob.size>2*1024*1024){setError('Голосовое длиннее лимита 2 МБ. Запишите фрагмент короче.');return;}
    setSending(true);
    let uploadedPath:string|undefined;
    try{
      const {data:members,error:mErr}=await supabase.from('nexo_members').select('user_id').eq('conversation_id',chat.id);
      if(mErr)throw new Error(mErr.message);
      const id=crypto.randomUUID(),participants=(members||[]).map(m=>m.user_id as string);
      const aad=`NEXO-VOICE-1|${chat.id}|${id}`;
      const encryptedAudio=await encryptVoiceBlob(blob,aad);
      const storagePath=`${session.user.id}/${chat.id}/${id}.bin`;
      const {error:uploadError}=await supabase.storage.from('nexo-voice').upload(storagePath,encryptedAudio.ciphertext,{contentType:'application/octet-stream',upsert:false});
      if(uploadError)throw new Error(`Хранилище голосовых не настроено. Примените миграцию 202612110001_nexo_voice_push.sql: ${uploadError.message}`);
      uploadedPath=storagePath;
      const payload:VoicePayload={type:'nexo-voice-v1',mimeType:blob.type||'audio/webm',storagePath,key:encryptedAudio.key,iv:encryptedAudio.iv,transcript:transcript.slice(0,6000),duration:Math.max(1,Math.min(15,Math.round((Date.now()-voiceStartedAt.current)/1000)))};
      const encrypted=await encryptMessage(JSON.stringify(payload),chat.id,id,device,participants);
      const encryptedPayload=JSON.stringify(encrypted);
      const {data,error:e2}=await supabase.from('nexo_messages').insert({
        id,conversation_id:chat.id,sender_id:session.user.id,body:null,
        encrypted_payload:encryptedPayload,encryption_version:1,sender_device_id:device.id
      }).select('*').single();
      if(e2)throw new Error(e2.message);
      setMessages(prev=>prev.some(m=>m.id===data.id)?prev:[...prev,{...(data as Msg),displayBody:JSON.stringify(payload),isEncrypted:true,profile:me||undefined}]);
      const {error:updateError}=await supabase.from('nexo_conversations').update({updated_at:new Date().toISOString()}).eq('id',chat.id);
      if(updateError)console.warn('NEXO: голосовое отправлено, но список бесед не обновлён.',updateError.message);
      void dispatchPush(data.id);
      void loadChats();
    }catch(ex){
      if(uploadedPath)await supabase.storage.from('nexo-voice').remove([uploadedPath]);
      setError(err(ex));
    }finally{setSending(false);}
  }
  async function searchPeople(value:string){
    setQuery(value);
    const term=value.trim().replace(/^@/,'').replace(/[,()%*\\]/g,'').trim();
    if(term.length<2||!session?.user){setPeople([]);return;}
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
    e.preventDefault();if(!session?.user||!groupTitle.trim()||selected.length<1||creatingGroup)return;
    setCreatingGroup(true);
    try{
      const {data:conversationId,error:e1}=await supabase.rpc('nexo_create_group',{p_title:groupTitle.trim(),p_member_ids:selected});
      if(e1)throw new Error(e1.message.includes('nexo_create_group')?'Примените миграцию supabase/migrations/202612100001_nexo_create_group.sql в Supabase.':e1.message);
      const {data:conv,error:e2}=await supabase.from('nexo_conversations').select('*').eq('id',conversationId).single();
      if(e2)throw new Error(e2.message);
      const {data:profiles}=await supabase.from('nexo_profiles').select('*').in('id',[session.user.id,...selected]);
      const chat:Chat={...conv,kind:'group',members:(profiles||[]) as Profile[]};
      setGroupTitle('');setSelected([]);setShowGroup(false);await loadChats();await openChat(chat);
    }catch(ex){setError(err(ex));}
    finally{setCreatingGroup(false);}
  }
  function openProfile(){
    setProfileNotice('');setError('');setProfileName(me?.display_name||'');setProfileUsername(me?.username||'');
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
      if(e2){if(e2.code==='23505')throw new Error('Этот никнейм уже занят. Выберите другой.');throw new Error(e2.message);}
      if(!data)throw new Error('Профиль не вернул сохранённые данные. Попробуйте ещё раз.');
      setMe(data as Profile);setShowProfile(false);setProfileNotice('Профиль сохранён');setError('');await loadChats();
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
    e.preventDefault();primeStartupAudio();setAuthBusy(true);setAuthError('');
    const username=signupUsername.trim().replace(/^@/,'').toLowerCase();
    if(register&&!/^[a-z0-9_]{3,24}$/.test(username)){setAuthError('Никнейм: 3–24 символа, латиница, цифры и _.');setAuthBusy(false);return;}
    const result=register
      ?await supabase.auth.signUp({email,password,options:{data:{display_name:display.trim()||email.split('@')[0],username}}})
      :await supabase.auth.signInWithPassword({email,password});
    if(result.error)setAuthError(result.error.message);
    else if(register&&!result.data.session)setAuthError('Проверьте почту и подтвердите регистрацию.');
    else if(result.data.session)playStartupSound();
    setAuthBusy(false);
  }
  const visibleChats=useMemo(()=>chats.filter(c=>{
    const title=c.kind==='group'?c.title:(c.peer?.display_name||c.peer?.username||'');
    return !query||`${title} ${c.peer?.username||''}`.toLowerCase().includes(query.toLowerCase());
  }),[chats,query]);
  if(checking)return <div className="splash"><div className="splash-orb"><i/><i/></div><b>NEXO</b><small>СВЯЗЬ В ДВИЖЕНИИ</small></div>;
  if(!session)return <main className="auth-page"><section className="auth-card">
    <div className="brand"><div className="logo">N</div><div><b>NEXO</b><small>ЛИЧНЫЕ ДИАЛОГИ · ЗАЩИЩЁННАЯ СВЯЗЬ</small></div></div>
    <h1>{register?'Создать аккаунт':'С возвращением'}</h1><p className="muted">{register?'Присоединяйтесь к NEXO.':'Войдите, чтобы продолжить общение.'}</p>
    <form className="form" onSubmit={authSubmit}>
      {register&&<><label>Имя<input value={display} onChange={e=>setDisplay(e.target.value)} placeholder="Как вас называть" autoComplete="name"/></label><label>Никнейм<input required minLength={3} maxLength={24} value={signupUsername} onChange={e=>setSignupUsername(e.target.value)} placeholder="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false}/><small>3–24 символа: латиница, цифры, подчёркивание.</small></label></>}
      <label>Электронная почта<input type="email" required value={email} onChange={e=>setEmail(e.target.value)} autoComplete="email"/></label>
      <label>Пароль<input type="password" required minLength={6} value={password} onChange={e=>setPassword(e.target.value)} autoComplete={register?'new-password':'current-password'}/></label>
      {authError&&<div className="notice">{authError}</div>}
      <button className="primary wide" disabled={authBusy}>{authBusy?<LoaderCircle className="spin"/>:register?'Создать аккаунт':'Войти'}</button>
    </form>
    <button className="link" onClick={()=>{setRegister(!register);setAuthError('');}}>{register?'Уже есть аккаунт? Войти':'Нет аккаунта? Зарегистрироваться'}</button>
  </section></main>;

  return <main className={`app ${dark?'dark':'light'} ${startupIntro?'intro-active':''}`}>
    <aside className={"nav-rail" + (mobileChat ? " hide-mobile" : "")} aria-label="Основная навигация">
      <div className="rail-brand" aria-label="NEXO"><div className="logo">N</div></div>
      <button className={"rail-action" + (!showPeople ? " active" : "")} aria-label="Сообщения" title="Сообщения" onClick={()=>{setShowPeople(false);setShowGroup(false);}}><MessageCircle/></button>
      <button className={"rail-action" + (showPeople ? " active" : "")} aria-label="Новый диалог" title="Новый диалог" onClick={()=>{setShowPeople(true);setShowGroup(false);setQuery('');setPeople([]);}}><UserPlus/></button>
      <div className="rail-spacer"/>
      <button className="rail-profile" aria-label="Мой профиль" title="Мой профиль" onClick={openProfile}><Avatar profile={me} size="small"/></button>
    </aside>
    <aside className={`sidebar ${mobileChat?'hide-mobile':''}`}>
      <header className="side-head"><div className="brand compact"><div className="logo">N</div><div><b>NEXO</b><small>MESSENGER 1.3</small></div></div>
        <button className="icon-btn" title="Новый чат" onClick={()=>{setShowPeople(true);setShowGroup(false);setQuery('');setPeople([]);}}><Plus/></button></header>
      <div className="me-row"><button className="profile-button" onClick={openProfile}><Avatar profile={me}/><span><b>{me?.display_name||'Пользователь'}</b><small>@{me?.username||'настроить профиль'}</small></span><Pencil size={14}/></button>
        <button className="icon-btn small-btn" onClick={()=>void togglePush()} disabled={pushBusy||!pushSupported()} title={pushEnabled?'Выключить уведомления':'Включить уведомления'} aria-label={pushEnabled?'Выключить уведомления':'Включить уведомления'}>{pushBusy?<LoaderCircle className="spin"/>:pushEnabled?<Bell/>:<BellOff/>}</button>
        <button className="icon-btn small-btn" onClick={()=>setDark(!dark)} title={dark?'Светлая тема':'Тёмная тема'} aria-label={dark?'Светлая тема':'Тёмная тема'}>{dark?<Sun/>:<Moon/>}</button>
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
          <span className="chat-info"><b>{c.kind==='group'?c.title:(c.peer?.display_name||c.peer?.username||'Диалог')}</b><small>{c.last?.body|| (c.last?.encrypted_payload?'Зашифрованное сообщение':c.kind==='group'?'Групповой чат':'Начните общение')}</small></span>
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
            {(()=>{const voice=parseVoice(m.displayBody??m.body??'');return voice
              ?<VoiceNote key={m.id} voice={voice} conversationId={m.conversation_id} messageId={m.id}/>
              :<div className="bubble-text">{m.displayBody??m.body??'Зашифрованное сообщение'}</div>;})()}
            <div className="bubble-meta">{m.isEncrypted&&<Lock/>}<span>{clock(m.created_at)}</span>{own&&<CheckCheck/>}</div></div>
        </div>;})}
        {!messages.length&&<div className="first-message"><div className="empty-icon"><ShieldCheck/></div><b>Это начало диалога</b><p>Сообщения шифруются на устройствах участников.</p></div>}
        <div ref={bottom}/></div>
      <form className="composer" onSubmit={send}>
        <button type="button" className={`voice-btn ${voiceRecording?'recording':''}`} onClick={()=>voiceRecording?stopVoiceRecording():void startVoiceRecording()}
          disabled={!device||sending} aria-label={voiceRecording?'Завершить запись':'Записать голосовое сообщение'} title={voiceRecording?'Завершить запись':'Голосовое до 15 секунд · расшифровка зависит от браузера и может обрабатываться его сервисом'}>
          {voiceRecording?<Square/>:<Mic/>}
        </button>
        {voiceRecording&&<span className="voice-timer" aria-live="polite">00:{String(voiceSeconds).padStart(2,'0')}</span>}
        <input ref={input} value={draft} onChange={e=>setDraft(e.target.value)} disabled={voiceRecording} placeholder={voiceRecording?(voiceTranscript||'Говорите…'):'Написать сообщение…'}/>
        <button className="send-btn" disabled={!draft.trim()||sending||!device||voiceRecording}>{sending?<LoaderCircle className="spin"/>:<Send/>}</button></form>
      </>:<div className="welcome"><div className="welcome-art"><div className="welcome-logo">N</div><span/></div>
        <h1>Связь.<br/><strong>На орбите.</strong></h1><p>Личные диалоги и команды —<br/>в защищённом пространстве NEXO.</p>
        <button className="primary" onClick={()=>setShowPeople(true)}><Plus/> Новый диалог</button><small>КОМАНДА. СВЯЗЬ. ВОЗМОЖНОСТИ.</small></div>}
    </section>

    {showGroup&&<div className="modal-backdrop"><form className="modal" onSubmit={createGroup}>
      <header><div><h2>Новая группа</h2><p>Добавьте участников и задайте название.</p></div><button type="button" className="icon-btn" onClick={()=>setShowGroup(false)}><X/></button></header>
      <label>Название группы<input required maxLength={60} value={groupTitle} onChange={e=>setGroupTitle(e.target.value)} placeholder="Например, Команда проекта"/></label>
      <label>Найти участников<input value={query} onChange={e=>void searchPeople(e.target.value)} placeholder="Введите имя или @username"/></label>
      <div className="member-picker">{people.map(p=><label className="member-choice" key={p.id}><input type="checkbox" checked={selected.includes(p.id)} disabled={selected.length>=49&&!selected.includes(p.id)} onChange={e=>setSelected(prev=>e.target.checked?[...prev,p.id]:prev.filter(x=>x!==p.id))}/><Avatar profile={p}/><span><b>{p.display_name||p.username}</b><small>@{p.username||'—'}</small></span></label>)}</div>
      <div className="modal-actions"><span>{selected.length}/49 приглашено · вы будете владельцем</span><button className="primary" disabled={!groupTitle.trim()||selected.length<1||creatingGroup}>{creatingGroup?<LoaderCircle className="spin"/>:'Создать группу'}</button></div>
    </form></div>}

    {showProfile&&<div className="modal-backdrop"><form className="modal profile-modal" onSubmit={saveProfile}>
      <header><div><h2>Мой профиль</h2><p>Информация, которую увидят другие участники.</p></div><button type="button" className="icon-btn" onClick={()=>setShowProfile(false)}><X/></button></header>
      <div className="avatar-edit"><Avatar profile={me}/><label className="file-pick"><ImagePlus/> Загрузить аватар<input type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>setAvatarFile(e.target.files?.[0]||null)}/></label>{avatarFile&&<small>{avatarFile.name}</small>}</div>
      <label>Отображаемое имя<input required maxLength={60} value={profileName} onChange={e=>setProfileName(e.target.value)}/></label>
      <label>Никнейм<input required minLength={3} maxLength={24} value={profileUsername} onChange={e=>setProfileUsername(e.target.value)} placeholder="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false}/><small>3–24 символа: латиница, цифры, подчёркивание.</small></label>
      <label>О себе<textarea maxLength={160} value={profileAbout} onChange={e=>setProfileAbout(e.target.value)} placeholder="Коротко о себе"/></label>
      <div className="modal-actions"><span>@{profileUsername.replace(/^@/,'')}</span><button className="primary" disabled={savingProfile}>{savingProfile?<LoaderCircle className="spin"/>:'Сохранить'}</button></div>
    </form></div>}
    {startupIntro&&<div className="startup-intro" aria-hidden="true"><div className="intro-orbit intro-orbit-a"/><div className="intro-orbit intro-orbit-b"/><div className="intro-orb">N</div><div className="intro-wordmark">NEXO</div></div>}
    {error&&<button className="toast" role="alert" onClick={()=>setError('')} aria-label={`${error} Закрыть уведомление`}>{error}<X aria-hidden="true"/></button>}
    {profileNotice&&<button className="toast success-toast" role="status" onClick={()=>setProfileNotice('')} aria-label={`${profileNotice} Закрыть уведомление`}>{profileNotice}<X aria-hidden="true"/></button>}
  </main>;
}

