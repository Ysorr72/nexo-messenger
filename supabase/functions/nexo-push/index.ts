import { createClient } from 'npm:@supabase/supabase-js@2';
import { ApplicationServer, importVapidKeys, Urgency } from 'jsr:@negrel/webpush@0.5.0';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, 'Content-Type': 'application/json' },
});

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const authorization = request.headers.get('Authorization');
  if (!authorization) return json({ error: 'Unauthorized' }, 401);
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authorization } } });
  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) return json({ error: 'Unauthorized' }, 401);

  let messageId: string;
  try { ({ message_id: messageId } = await request.json()); }
  catch { return json({ error: 'Expected message_id' }, 400); }
  if (!messageId) return json({ error: 'Expected message_id' }, 400);

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const { data: message, error: messageError } = await admin.from('nexo_messages')
    .select('id,conversation_id,sender_id').eq('id', messageId).maybeSingle();
  if (messageError) return json({ error: messageError.message }, 500);
  if (!message || message.sender_id !== user.id) return json({ error: 'Message not found' }, 404);

  const { data: memberRows, error: membersError } = await admin.from('nexo_members')
    .select('user_id').eq('conversation_id', message.conversation_id).neq('user_id', user.id);
  if (membersError) return json({ error: membersError.message }, 500);
  const recipientIds = [...new Set((memberRows || []).map((row) => row.user_id))];
  if (!recipientIds.length) return json({ sent: 0 });

  const [{ data: conversation }, { data: sender }] = await Promise.all([
    admin.from('nexo_conversations').select('kind,title').eq('id', message.conversation_id).maybeSingle(),
    admin.from('nexo_profiles').select('display_name').eq('id', user.id).maybeSingle(),
  ]);
  const { data: subscriptions, error: subscriptionError } = await admin.from('nexo_push_subscriptions')
    .select('endpoint,subscription').in('user_id', recipientIds);
  if (subscriptionError) return json({ error: subscriptionError.message }, 500);

  const exportedKeys = JSON.parse(Deno.env.get('VAPID_PRIVATE_JWK') || 'null');
  if (!exportedKeys?.publicKey || !exportedKeys?.privateKey) {
    return json({ error: 'VAPID_PRIVATE_JWK secret is not configured' }, 500);
  }
  const vapidKeys = await importVapidKeys(exportedKeys);
  const server = await ApplicationServer.new({
    contactInformation: Deno.env.get('VAPID_SUBJECT') || 'mailto:admin@nexo.app',
    vapidKeys,
  });
  const title = conversation?.kind === 'group' ? (conversation.title || 'NEXO') : (sender?.display_name || 'NEXO');
  const payload = JSON.stringify({
    title,
    body: conversation?.kind === 'group' ? `${sender?.display_name || 'Участник'}: новое зашифрованное сообщение` : 'Новое зашифрованное сообщение',
    tag: `nexo-${message.conversation_id}`,
    url: `/?conversation=${encodeURIComponent(message.conversation_id)}`,
  });

  let sent = 0;
  const staleEndpoints: string[] = [];
  const results = await Promise.allSettled((subscriptions || []).map(async (item) => {
    try {
      await server.subscribe(item.subscription).pushTextMessage(payload, { ttl: 86400, urgency: Urgency.High });
      sent += 1;
    } catch (error) {
      const status = (error as { response?: Response }).response?.status;
      if (status === 404 || status === 410) staleEndpoints.push(item.endpoint);
      else throw error;
    }
  }));
  if (staleEndpoints.length) {
    await admin.from('nexo_push_subscriptions').delete().in('endpoint', staleEndpoints);
  }
  const rejected = results.find((result) => result.status === 'rejected');
  if (rejected?.status === 'rejected') return json({ error: String(rejected.reason), sent }, 502);
  return json({ sent });
});
