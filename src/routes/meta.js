import crypto from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../db.js';
import { metaDriver, describeMetaError } from '../drivers/meta.js';
import { decryptSecret } from '../services/secrets.js';
import { canonicalPhone, updateMessageStatus } from '../services/messaging.js';
import { previewFor } from '../services/media.js';
import { ingestMessage } from '../services/ingest.js';

// Webhook do WhatsApp oficial (Meta). Cadastrado no painel da Meta com:
//   URL: https://SEU-SERVIDOR/webhook/meta     Token de verificacao: o que o Finly mostra em Conexoes
const router = Router();

// ---------- canal pelo numero (Phone Number ID) ----------

const cache = new Map(); // phone_number_id -> { channel, exp }

async function channelByPhoneId(phoneNumberId) {
  const hit = cache.get(phoneNumberId);
  if (hit && hit.exp > Date.now()) return hit.channel;
  const { data, error } = await supabase
    .from('channels')
    .select('*')
    .eq('driver', 'meta_cloud')
    .eq('config->>phone_number_id', String(phoneNumberId))
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (data) cache.set(phoneNumberId, { channel: data, exp: Date.now() + 60_000 });
  return data;
}

export function forgetMetaChannelCache() {
  cache.clear();
}

// ---------- verificacao (Meta confirma que a URL e nossa) ----------

router.get('/', async (req, res) => {
  try {
    const mode = req.query['hub.mode'];
    const token = String(req.query['hub.verify_token'] || '');
    const challenge = req.query['hub.challenge'];
    if (mode !== 'subscribe' || !token) return res.sendStatus(403);

    let ok = !!process.env.META_VERIFY_TOKEN && token === process.env.META_VERIFY_TOKEN;
    if (!ok) {
      const { data } = await supabase.from('channels').select('config').eq('driver', 'meta_cloud');
      ok = (data || []).some((c) => c.config?.verify_token && c.config.verify_token === token);
    }
    if (!ok) return res.sendStatus(403);
    res.status(200).type('text/plain').send(String(challenge ?? ''));
  } catch (e) {
    console.error('Verificacao do webhook da Meta:', e.message);
    res.sendStatus(500);
  }
});

// ---------- assinatura (so a Meta consegue assinar com o App Secret) ----------

function validSignature(rawBody, header, appSecret) {
  if (!rawBody || !header || !appSecret) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- traducao das mensagens recebidas ----------

const MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'sticker'];

function translate(channel, value, msg) {
  const from = String(msg.from || '').replace(/\D/g, '');
  if (!from) return null;
  const base = {
    jid: `${from}@s.whatsapp.net`,
    phone: canonicalPhone(from),
    pushName: (value.contacts || []).find((c) => c.wa_id === msg.from)?.profile?.name || null,
    fromMe: false,
    externalId: msg.id,
    timestamp: new Date((Number(msg.timestamp) || Date.now() / 1000) * 1000),
    media: null,
  };

  if (msg.type === 'reaction') return null;

  if (MEDIA_KINDS.includes(msg.type)) {
    const node = msg[msg.type] || {};
    return {
      ...base,
      type: msg.type,
      body: node.caption || null,
      caption: node.caption || null,
      preview: previewFor(msg.type, node.caption, node.filename),
      media: {
        tooBig: false,
        fetch: async () => {
          const r = await metaDriver.downloadMedia(channel, node.id);
          return { buffer: r.buffer, mime: node.mime_type || r.mime, name: node.filename };
        },
      },
    };
  }

  let text = null;
  if (msg.type === 'text') text = msg.text?.body;
  else if (msg.type === 'interactive') text = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title;
  else if (msg.type === 'button') text = msg.button?.text;

  if (text) return { ...base, type: 'text', body: text, caption: text, preview: text };
  const label = msg.type === 'location' ? 'localizacao' : msg.type === 'contacts' ? 'contato' : msg.type || 'outro';
  return { ...base, type: label, body: `[${label}]`, caption: null, preview: `[${label}]` };
}

const STATUS_MAP = { sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed' };

async function handleStatus(channel, st) {
  const status = STATUS_MAP[st.status];
  if (!status || !st.id) return;
  const error = status === 'failed' ? describeMetaError(st.errors?.[0] || {}) : null;
  await updateMessageStatus(channel.id, st.id, status, error);
}

async function handleTemplateEvent(channel, value) {
  const status = String(value.event || '').toUpperCase();
  if (!value.message_template_name || !status) return;
  await supabase
    .from('message_templates')
    .update({ status, synced_at: new Date().toISOString() })
    .eq('channel_id', channel.id)
    .eq('name', value.message_template_name)
    .eq('language', value.message_template_language);
}

async function handleChange(channel, change) {
  const value = change.value || {};
  if (change.field === 'messages') {
    for (const msg of value.messages || []) {
      const m = translate(channel, value, msg);
      if (m) await ingestMessage(channel, m);
    }
    for (const st of value.statuses || []) await handleStatus(channel, st);
  } else if (change.field === 'message_template_status_update') {
    await handleTemplateEvent(channel, value);
  }
}

// ---------- recebimento ----------

router.post('/', async (req, res) => {
  try {
    if (req.body?.object !== 'whatsapp_business_account') return res.sendStatus(404);

    const jobs = [];
    const secrets = new Map(); // phone_number_id -> canal valido
    let rejected = 0;

    for (const entry of req.body.entry || []) {
      for (const change of entry.changes || []) {
        const pnid = change.value?.metadata?.phone_number_id;
        if (!pnid) continue;
        const channel = await channelByPhoneId(pnid);
        if (!channel) continue; // numero que nao e nosso: ignora

        if (!secrets.has(pnid)) {
          let secret = '';
          try {
            secret = decryptSecret(channel.config?.app_secret_enc);
          } catch (e) {
            console.error('App Secret ilegivel:', e.message);
          }
          secrets.set(pnid, validSignature(req.rawBody, req.get('x-hub-signature-256'), secret));
        }
        if (!secrets.get(pnid)) { rejected++; continue; }
        jobs.push({ channel, change });
      }
    }

    if (!jobs.length && rejected) return res.sendStatus(401);
    res.sendStatus(200); // responde rapido; processa em seguida

    for (const { channel, change } of jobs) {
      handleChange(channel, change).catch((e) => console.error('Erro no webhook da Meta:', e));
    }
  } catch (e) {
    console.error('Webhook da Meta:', e.message);
    if (!res.headersSent) res.sendStatus(500);
  }
});

export default router;
