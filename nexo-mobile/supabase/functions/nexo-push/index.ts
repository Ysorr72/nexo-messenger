import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405, headers: corsHeaders });

  try {
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (!token) return Response.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders });
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const publishable = JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') || '{}').default || Deno.env.get('SUPABASE_ANON_KEY')!;
    const secret = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const userClient = createClient(supabaseUrl, publishable, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
    const { data: authData, error: authError } = await userClient.auth.getUser(token);
    if (authError || !authData.user) return Response.json({ error: 'Invalid session' }, { status: 401, headers: corsHeaders });

    const { message_id } = await req.json();
    if (typeof message_id !== 'string') return Response.json({ error: 'message_id is required' }, { status: 400, headers: corsHeaders });
    const admin = createClient(supabaseUrl, secret, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: message, error: messageError } = await admin.from('nexo_messages').select('id,conversation_id,sender_id').eq('id', message_id).maybeSingle();
    if (messageError || !message || message.sender_id !== authData.user.id) return Response.json({ error: 'Message not found or not owned by caller' }, { status: 403, headers: corsHeaders });

    const { data: recipients, error: memberError } = await admin.from('nexo_members').select('user_id').eq('conversation_id', message.conversation_id).neq('user_id', authData.user.id);
    if (memberError) throw memberError;
    const recipientIds = (recipients || []).map((row: { user_id: string }) => row.user_id);
    if (!recipientIds.length) return Response.json({ sent: 0 }, { headers: corsHeaders });
    const { data: subscriptions, error: subError } = await admin.from('nexo_push_subscriptions').select('id,subscription').in('user_id', recipientIds);
    if (subError) throw subError;
    if (!subscriptions?.length) return Response.json({ sent: 0 }, { headers: corsHeaders });

    const { error: dispatchError } = await admin.from('nexo_push_dispatches').insert({ message_id: message.id });
    if (dispatchError?.code === '23505') return Response.json({ sent: 0, already_dispatched: true }, { headers: corsHeaders });
    if (dispatchError) throw dispatchError;

    const publicKey = Deno.env.get('VAPID_PUBLIC_KEY');
    const privateKey = Deno.env.get('VAPID_PRIVATE_KEY');
    if (!publicKey || !privateKey) throw new Error('VAPID keys are not configured');
    webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT') || 'https://nexo-app-a15.pages.dev', publicKey, privateKey);
    const payload = JSON.stringify({ title: 'NEXO', body: 'Новое зашифрованное сообщение', url: '/', tag: `nexo-chat-${message.conversation_id}` });

    const results = await Promise.allSettled(subscriptions.map(async (row: { id: string; subscription: PushSubscriptionJSON }) => {
      try { await webpush.sendNotification(row.subscription, payload, { TTL: 3600 }); }
      catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) await admin.from('nexo_push_subscriptions').delete().eq('id', row.id);
        throw error;
      }
    }));
    const sent = results.filter(result => result.status === 'fulfilled').length;
    return Response.json({ sent, failed: results.length - sent }, { headers: corsHeaders });
  } catch (error) {
    console.error('nexo-push error', error);
    return Response.json({ error: error instanceof Error ? error.message : 'Push delivery failed' }, { status: 500, headers: corsHeaders });
  }
});
