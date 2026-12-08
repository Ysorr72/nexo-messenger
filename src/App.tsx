import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { supabase } from './supabase';
import type { Session } from '@supabase/supabase-js';
import {
  ArrowLeft, Search, Plus, Send, Paperclip, MoreHorizontal, MessageCircle,
  LogOut, X, CheckCheck, Moon, Sun, LoaderCircle, Lock, ShieldCheck, Bell, BellOff,
} from 'lucide-react';
import { decryptMessage, encryptMessage, ensureLocalDevice } from './e2ee';
import { disablePush, enablePush, getPushEnabled, pushSupported } from './push';
import type { LocalDevice, PublicDevice } from './e2ee';

type Profile = { id: string; username: string | null; display_name: string | null; avatar_url: string | null };
type Chat = {
  id: string; kind: 'direct' | 'group'; title: string | null; updated_at: string;
  peer?: Profile;
  last?: { body: string | null; encrypted_payload?: string | null; created_at: string; sender_id: string };
};
type Msg = {
  id: string; conversation_id: string; sender_id: string; body: string | null;
  encrypted_payload?: string | null; encryption_version?: number | null; sender_device_id?: string | null;
  created_at: string; edited_at?: string | null; profile?: Profile;
  displayBody?: string; isEncrypted?: boolean;
};

const initials = (s: string) => s.trim().split(/\s+/).slice(0, 2).map(x => x[0]).join('').toUpperCase() || 'N';
const time = (s: string) => new Date(s).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [checking, setChecking] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [display, setDisplay] = useState('');
  const [register, setRegister] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');
  const [me, setMe] = useState<Profile | null>(null);
  const [device, setDevice] = useState<LocalDevice | null>(null);
  const [chats, setChats] = useState<Chat[]>([]);
  const [active, setActive] = useState<Chat | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState<Profile[]>([]);
  const [showPeople, setShowPeople] = useState(false);
  const [loadingChats, setLoadingChats] = useState(false);
  const [sending, setSending] = useState(false);
  const [mobileChat, setMobileChat] = useState(false);
  const [dark, setDark] = useState(true);
  const [error, setError] = useState('');
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => { setSession(data.session); setChecking(false); });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setChecking(false);
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (session) {
      void bootstrap();
      void getPushEnabled().then(setPushEnabled).catch(() => setPushEnabled(false));
    }
    else {
      setMe(null); setDevice(null); setChats([]); setActive(null); setMessages([]); setPushEnabled(false);
    }
    // bootstrap is intentionally tied to the authenticated user only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id]);

  async function bootstrap() {
    if (!session?.user) return;
    try {
      const localDevice = await ensureLocalDevice(session.user.id);
      setDevice(localDevice);
      const user = session.user;
      const name = (user.user_metadata?.display_name as string) || user.email?.split('@')[0] || 'Пользователь';
      await supabase.from('nexo_profiles').upsert({
        id: user.id,
        display_name: name,
        username: (user.user_metadata?.username as string) || null,
      }, { onConflict: 'id' });
      const { data: profile } = await supabase.from('nexo_profiles').select('*').eq('id', user.id).maybeSingle();
      setMe(profile as Profile | null);
      await loadChats();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось подготовить защищённое устройство.');
    }
  }

  async function loadChats() {
    if (!session?.user) return;
    setLoadingChats(true);
    const { data: members, error: memberError } = await supabase.from('nexo_members').select('conversation_id').eq('user_id', session.user.id);
    if (memberError) { setError(memberError.message); setLoadingChats(false); return; }
    const ids = (members || []).map(row => row.conversation_id);
    if (!ids.length) { setChats([]); setLoadingChats(false); return; }
    const { data: rows, error: chatError } = await supabase.from('nexo_conversations').select('*').in('id', ids).order('updated_at', { ascending: false });
    if (chatError) { setError(chatError.message); setLoadingChats(false); return; }
    const built: Chat[] = [];
    for (const row of rows || []) {
      const { data: otherMembers } = await supabase.from('nexo_members').select('user_id').eq('conversation_id', row.id).neq('user_id', session.user.id).limit(1);
      let peer: Profile | undefined;
      if (otherMembers?.[0]) {
        const { data: profile } = await supabase.from('nexo_profiles').select('*').eq('id', otherMembers[0].user_id).maybeSingle();
        peer = profile || undefined;
      }
      const { data: last } = await supabase.from('nexo_messages').select('body,encrypted_payload,created_at,sender_id').eq('conversation_id', row.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
      built.push({ ...row, peer, last: last || undefined });
    }
    setChats(built);
    setLoadingChats(false);
  }

  async function decryptRows(rows: Msg[], chatId: string): Promise<Msg[]> {
    if (!device) return rows.map(row => ({ ...row, displayBody: row.body || 'Ключи устройства ещё не готовы.' }));
    const senderDeviceIds = [...new Set(rows.map(row => row.sender_device_id).filter((id): id is string => Boolean(id)))];
    const { data: senderDevices } = senderDeviceIds.length
      ? await supabase.from('nexo_devices').select('id,user_id,identity_key_public,signed_prekey_public,signed_prekey_signature,revoked_at').in('id', senderDeviceIds)
      : { data: [] as PublicDevice[] };
    const deviceMap = new Map<string, PublicDevice>((senderDevices || []).map(item => [item.id, item as PublicDevice] as const));
    return Promise.all(rows.map(async row => {
      if (row.body !== null) return { ...row, displayBody: row.body, isEncrypted: false };
      if (!row.encrypted_payload || !row.sender_device_id) return { ...row, displayBody: 'Сообщение имеет неизвестный формат.' };
      try {
        const text = await decryptMessage(row.encrypted_payload, chatId, row.id, row.sender_device_id, device, deviceMap.get(row.sender_device_id));
        return { ...row, displayBody: text, isEncrypted: true };
      } catch (e) {
        const reason = e instanceof Error ? e.message : '';
        const displayBody = reason.includes('другое устройство')
          ? 'Это сообщение отправлено на другое устройство.'
          : 'Не удалось расшифровать сообщение на этом устройстве.';
        return { ...row, displayBody, isEncrypted: true };
      }
    }));
  }

  async function openChat(chat: Chat) {
    setActive(chat);
    setMobileChat(true);
    setShowPeople(false);
    setMessages([]);
    const { data, error: messageError } = await supabase.from('nexo_messages').select('*').eq('conversation_id', chat.id).order('created_at', { ascending: true }).limit(300);
    if (messageError) { setError(messageError.message); return; }
    const rows = (data || []) as Msg[];
    const ids = [...new Set(rows.map(message => message.sender_id))];
    const profiles = new Map<string, Profile>();
    if (ids.length) {
      const { data: profileRows } = await supabase.from('nexo_profiles').select('*').in('id', ids);
      (profileRows || []).forEach(profile => profiles.set(profile.id, profile as Profile));
    }
    const decrypted = await decryptRows(rows, chat.id);
    setMessages(decrypted.map(message => ({ ...message, profile: profiles.get(message.sender_id) })));
    if (session?.user) {
      await supabase.from('nexo_members').update({ last_read_at: new Date().toISOString() }).eq('conversation_id', chat.id).eq('user_id', session.user.id);
    }
  }

  useEffect(() => {
    if (!active || !device) return;
    const channel = supabase.channel(`nexo-${active.id}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'nexo_messages', filter: `conversation_id=eq.${active.id}` }, async payload => {
        const row = payload.new as Msg;
        const [processed] = await decryptRows([row], active.id);
        const { data: profile } = await supabase.from('nexo_profiles').select('*').eq('id', row.sender_id).maybeSingle();
        setMessages(previous => previous.some(item => item.id === row.id) ? previous : [...previous, { ...processed, profile: profile || undefined }]);
      })
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
  }, [active?.id, device?.id]);

  useEffect(() => { bottom.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  useEffect(() => {
    if (!session?.user) return;
    const channel = supabase.channel(`nexo-list-${session.user.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'nexo_messages' }, () => { void loadChats(); })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'nexo_conversations' }, () => { void loadChats(); })
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user.id]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!draft.trim() || !active || !session?.user || !device) return;
    setSending(true);
    const plaintext = draft.trim();
    setDraft('');
    try {
      const { data: members, error: membersError } = await supabase.from('nexo_members').select('user_id').eq('conversation_id', active.id);
      if (membersError) throw new Error(membersError.message);
      const participantIds = (members || []).map(member => member.user_id as string);
      const messageId = crypto.randomUUID();
      const encryptedPayload = await encryptMessage(plaintext, active.id, messageId, device, participantIds);
      const { data, error: insertError } = await supabase.from('nexo_messages').insert({
        id: messageId,
        conversation_id: active.id,
        sender_id: session.user.id,
        body: null,
        encrypted_payload: JSON.stringify(encryptedPayload),
        encryption_version: 1,
        sender_device_id: device.id,
      }).select('*').single();
      if (insertError) throw new Error(insertError.message);
      setMessages(previous => previous.some(item => item.id === data.id)
        ? previous
        : [...previous, { ...(data as Msg), displayBody: plaintext, isEncrypted: true, profile: me || undefined }]);
      await supabase.from('nexo_conversations').update({ updated_at: new Date().toISOString() }).eq('id', active.id);
      // Push is best-effort: message delivery must not depend on notification permissions.
      void supabase.functions.invoke('nexo-push', { body: { message_id: data.id } });
      void loadChats();
    } catch (e) {
      setDraft(plaintext);
      setError(e instanceof Error ? e.message : 'Не удалось отправить зашифрованное сообщение.');
    } finally {
      setSending(false);
      input.current?.focus();
    }
  }

  async function searchPeople(value: string) {
    setQuery(value);
    if (value.trim().length < 2 || !session?.user) { setPeople([]); return; }
    const term = value.trim().replace(/[,%()]/g, '');
    const { data } = await supabase.from('nexo_profiles').select('*')
      .or(`display_name.ilike.%${term}%,username.ilike.%${term}%`)
      .neq('id', session.user.id).limit(20);
    setPeople((data || []) as Profile[]);
  }

  async function startDirect(profile: Profile) {
    if (!session?.user) return;
    const { data: id, error: rpcError } = await supabase.rpc('nexo_start_direct', { other_user: profile.id });
    if (rpcError) { setError(rpcError.message); return; }
    const chat: Chat = { id, kind: 'direct', title: null, updated_at: new Date().toISOString(), peer: profile };
    await loadChats();
    await openChat(chat);
  }

  async function togglePush() {
    if (!session?.user || pushBusy) return;
    setPushBusy(true);
    try {
      if (pushEnabled) {
        await disablePush(session.user.id);
        setPushEnabled(false);
      } else {
        await enablePush(session.user.id);
        setPushEnabled(true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось изменить настройки уведомлений.');
    } finally {
      setPushBusy(false);
    }
  }

  async function authSubmit(event: FormEvent) {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError('');
    const result = register
      ? await supabase.auth.signUp({ email, password, options: { data: { display_name: display.trim() || email.split('@')[0] } } })
      : await supabase.auth.signInWithPassword({ email, password });
    if (result.error) setAuthError(result.error.message);
    else if (register && !result.data.session) setAuthError('Проверьте почту и подтвердите регистрацию.');
    setAuthBusy(false);
  }

  if (checking) return <div className="splash"><div className="logo-mark">N</div><span>NEXO</span><LoaderCircle className="spin" size={18} /></div>;

  if (!session) return (
    <main className="auth-page">
      <div className="auth-glow" />
      <section className="auth-card">
        <div className="brand"><div className="logo-mark">N</div><div><b>NEXO</b><small>Команда. Связь. Возможности.</small></div></div>
        <h1>{register ? 'Создать аккаунт' : 'С возвращением'}</h1>
        <p className="muted">{register ? 'Присоединяйтесь к своему пространству общения.' : 'Войдите, чтобы продолжить общение.'}</p>
        <form onSubmit={authSubmit} className="auth-form">
          {register && <label>Имя<input value={display} onChange={event => setDisplay(event.target.value)} placeholder="Как вас называть" autoComplete="name" /></label>}
          <label>Электронная почта<input type="email" value={email} onChange={event => setEmail(event.target.value)} placeholder="name@example.com" autoComplete="email" required /></label>
          <label>Пароль<input type="password" value={password} onChange={event => setPassword(event.target.value)} placeholder="Не менее 6 символов" autoComplete={register ? 'new-password' : 'current-password'} minLength={6} required /></label>
          {authError && <div className="notice error">{authError}</div>}
          <button className="primary wide" disabled={authBusy}>{authBusy ? <LoaderCircle className="spin" size={18} /> : register ? 'Создать аккаунт' : 'Войти'}</button>
        </form>
        <button className="text-button" onClick={() => { setRegister(!register); setAuthError(''); }}>{register ? 'Уже есть аккаунт? Войти' : 'Нет аккаунта? Зарегистрироваться'}</button>
        <div className="auth-foot">Защищённое пространство NEXO</div>
      </section>
    </main>
  );

  return (
    <main className={`app ${dark ? 'dark' : 'light'}`}>
      <aside className={`sidebar ${mobileChat ? 'hide-mobile' : ''}`}>
        <header className="side-head">
          <div className="brand compact"><div className="logo-mark">N</div><div><b>NEXO</b><small>MESSENGER</small></div></div>
          <button className="icon-btn" aria-label="Новый чат" onClick={() => { setShowPeople(true); setMobileChat(false); setQuery(''); setTimeout(() => document.getElementById('people-search')?.focus(), 50); }}><Plus /></button>
        </header>
        <div className="me-row">
          <div className="avatar self">{initials(me?.display_name || 'N')}</div>
          <div className="me-info"><b>{me?.display_name || 'Пользователь'}</b><small>Устройство защищено</small></div>
          <button className="icon-btn tiny" onClick={() => void togglePush()} disabled={pushBusy || !pushSupported()} title={pushEnabled ? 'Отключить push-уведомления' : 'Включить push-уведомления'} aria-label={pushEnabled ? 'Отключить уведомления' : 'Включить уведомления'}>{pushBusy ? <LoaderCircle className="spin" size={17} /> : pushEnabled ? <Bell size={17} /> : <BellOff size={17} />}</button>
          <button className="icon-btn tiny" onClick={() => setDark(!dark)} title="Сменить тему">{dark ? <Sun size={17} /> : <Moon size={17} />}</button>
          <button className="icon-btn tiny" onClick={() => supabase.auth.signOut()} title="Выйти"><LogOut size={17} /></button>
        </div>
        <div className="side-title">{showPeople ? 'НОВЫЙ ДИАЛОГ' : 'СООБЩЕНИЯ'}</div>
        {showPeople ? <>
          <div className="search-box"><Search size={17} /><input id="people-search" placeholder="Имя или @username" value={query} onChange={event => void searchPeople(event.target.value)} /><button className="clear-btn" onClick={() => { setShowPeople(false); setQuery(''); }}><X size={16} /></button></div>
          <div className="chat-list">
            {people.map(profile => <button className="chat-item" key={profile.id} onClick={() => void startDirect(profile)}><div className="avatar">{initials(profile.display_name || profile.username || 'U')}</div><div className="chat-meta"><b>{profile.display_name || profile.username || 'Пользователь'}</b><small>@{profile.username || 'nexo-user'}</small></div></button>)}
            {query.length > 1 && !people.length && <div className="empty-small">Никого не нашли</div>}
          </div>
        </> : <>
          <div className="search-box"><Search size={17} /><input placeholder="Поиск по чатам" value={query} onChange={event => setQuery(event.target.value)} />{query && <button className="clear-btn" onClick={() => setQuery('')}><X size={16} /></button>}</div>
          <div className="chat-list">
            {loadingChats && <div className="empty-small">Загружаем чаты…</div>}
            {chats.filter(chat => (chat.peer?.display_name || chat.title || '').toLowerCase().includes(query.toLowerCase())).map(chat => (
              <button className={`chat-item ${active?.id === chat.id ? 'selected' : ''}`} key={chat.id} onClick={() => void openChat(chat)}>
                <div className="avatar">{initials(chat.peer?.display_name || chat.title || 'N')}</div>
                <div className="chat-meta"><div className="chat-name"><b>{chat.peer?.display_name || chat.title || 'Групповой чат'}</b><small>{chat.last ? time(chat.last.created_at) : ''}</small></div><small className="last-line">{chat.last ? (chat.last.body || '🔒 Зашифрованное сообщение') : 'Начните общение'}</small></div>
              </button>
            ))}
            {!loadingChats && !chats.length && <div className="empty-state"><div className="empty-icon"><MessageCircle /></div><b>Пока тихо</b><p>Создайте первый диалог, чтобы начать общение.</p><button className="primary" onClick={() => setShowPeople(true)}>Найти собеседника</button></div>}
          </div>
        </>}
        <footer className="side-footer"><span><span className="online-dot" /> NEXO 1.2</span><span>Сквозное шифрование</span></footer>
      </aside>

      <section className={`conversation ${mobileChat ? 'show-mobile' : ''}`}>
        {active ? <>
          <header className="conversation-head">
            <button className="icon-btn back-btn" onClick={() => setMobileChat(false)}><ArrowLeft /></button>
            <div className="avatar">{initials(active.peer?.display_name || active.title || 'N')}</div>
            <div className="head-person"><b>{active.peer?.display_name || active.title || 'Диалог'}</b><small><ShieldCheck size={12} /> Новые сообщения защищены сквозным шифрованием</small></div>
            <div className="e2ee-pill" title="Шифрование выполняется на устройстве"><Lock size={14} /><span>E2EE</span></div>
            <button className="icon-btn" aria-label="Дополнительно"><MoreHorizontal /></button>
          </header>
          <div className="messages-wrap">
            <div className="date-chip">Сегодня</div>
            {messages.map(message => {
              const own = message.sender_id === session.user.id;
              return <div className={`message-row ${own ? 'own' : ''}`} key={message.id}>
                {!own && <div className="avatar mini">{initials(message.profile?.display_name || 'U')}</div>}
                <div className="bubble"><div className="bubble-text">{message.displayBody ?? message.body ?? 'Зашифрованное сообщение'}</div><div className="bubble-meta">{message.isEncrypted && <Lock size={10} />}<span>{time(message.created_at)}</span>{own && <CheckCheck size={14} />}</div></div>
              </div>;
            })}
            {!messages.length && <div className="first-message"><div className="empty-icon"><MessageCircle /></div><b>Это начало диалога</b><p>Новое сообщение будет зашифровано на вашем устройстве.</p></div>}
            <div ref={bottom} />
          </div>
          <form className="composer" onSubmit={send}>
            <button type="button" className="icon-btn attach" title="Вложения пока недоступны"><Paperclip size={19} /></button>
            <input ref={input} value={draft} onChange={event => setDraft(event.target.value)} placeholder="Написать сообщение…" />
            <button className="send-btn" disabled={!draft.trim() || sending || !device} aria-label="Отправить">{sending ? <LoaderCircle className="spin" size={18} /> : <Send size={19} />}</button>
          </form>
        </> : <div className="welcome"><div className="welcome-art"><div className="welcome-logo">N</div><span className="orbit o1" /><span className="orbit o2" /></div><h1>Всё важное —<br /><span>в одном месте.</span></h1><p>Выберите диалог или найдите человека,<br />чтобы начать общение в NEXO.</p><button className="primary" onClick={() => { setShowPeople(true); setMobileChat(false); }}><Plus size={17} /> Новый диалог</button><div className="welcome-foot">КОМАНДА. СВЯЗЬ. ВОЗМОЖНОСТИ.</div></div>}
      </section>
      {error && <div className="toast" role="status" onClick={() => setError('')}>{error}<X size={16} /></div>}
    </main>
  );
}
