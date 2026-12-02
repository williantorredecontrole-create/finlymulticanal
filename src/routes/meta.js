import crypto from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../db.js';
import { metaDriver, describeMetaError } from '../drivers/meta.js';
import { instagramDriver } from '../drivers/instagram.js';
import { decryptSecret } from '../services/secrets.js';
import { canonicalPhone, updateMessageStatus } from '../services/messaging.js';
import { previewFor } from '../services/media.js';
import { ingestMessage } from '../services/ingest.js';

// Webhook da Meta: WhatsApp oficial (object = whatsapp_business_account) e Instagram Direct (object = instagram).
// Cadastrado no painel da Meta com:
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

// ---------- canal Instagram pelo ID da conta profissional (entry[].id) ----------

const igCache = new Map(); // ig_business_id -> { channel, exp }

async function channelByInstagramId(igId) {
  const hit = igCache.get(igId);
  if (hit && hit.exp > Date.now()) return hit.channel;
  const { data, error } = await supabase
    .from('channels')
    .select('*')
    .eq('driver', 'instagram')
    .eq('config->>ig_business_id', String(igId))
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (data) igCache.set(igId, { channel: data, exp: Date.now() + 60_000 });
  return data;
}

export function forgetMetaChannelCache() {
  cache.clear();
  igCache.clear();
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
      const { data } = await supabase.from('channels').select('config').in('driver', ['meta_cloud', 'instagram']);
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

// ---------- Instagram Direct ----------

const IG_MEDIA = { image: 'image', video: 'video', audio: 'audio', file: 'document' };
const IG_DEFAULT_MIME = { image: 'image/jpeg', video: 'video/mp4', audio: 'audio/mp4', document: 'application/octet-stream' };

// Um evento messaging[] pode virar varias mensagens (texto + cada anexo). Devolve uma lista para o ingestMessage.
function translateInstagram(channel, ev) {
  const msg = ev.message;
  const igId = String(channel.config?.ig_business_id || '');
  const senderId = String(ev.sender?.id || '');
  if (!msg || msg.is_deleted || !senderId || senderId === igId) return [];

  const base = {
    jid: senderId, // conversa = ID do cliente no Instagram
    phone: null,
    instagramId: senderId,
    pushName: null,
    fromMe: false,
    timestamp: new Date(Number(ev.timestamp) || Date.now()),
    media: null,
    enrichContact: () => instagramDriver.fetchProfile(channel, senderId),
  };

  const pieces = [];
  const story = msg.reply_to?.story ? 'Respondeu ao seu story: ' : '';
  if (msg.text) pieces.push({ type: 'text', body: story + msg.text, caption: msg.text, preview: story + msg.text });

  for (const a of msg.attachments || []) {
    const url = a?.payload?.url || null;
    const kind = IG_MEDIA[a?.type];
    if (kind && url) {
      pieces.push({
        type: kind,
        body: null,
        caption: null,
        preview: previewFor(kind, null, null),
        media: {
          tooBig: false,
          fetch: async () => {
            const r = await instagramDriver.downloadMedia(channel, url);
            return { buffer: r.buffer, mime: r.mime && r.mime !== 'application/octet-stream' ? r.mime : IG_DEFAULT_MIME[kind] };
          },
        },
      });
    } else if (a?.type === 'like_heart') {
      pieces.push({ type: 'text', body: '❤️', caption: '❤️', preview: '❤️' });
    } else if (a?.type === 'story_mention') {
      const t = 'Mencionou você em um story' + (url ? `: ${url}` : '');
      pieces.push({ type: 'text', body: t, caption: t, preview: 'Mencionou você em um story' });
    } else if (['share', 'ig_reel', 'reel', 'ig_post'].includes(a?.type)) {
      const t = 'Compartilhou uma publicação' + (url ? `: ${url}` : '');
      pieces.push({ type: 'text', body: t, caption: t, preview: 'Compartilhou uma publicação' });
    } else {
      const label = a?.type || 'anexo';
      pieces.push({ type: label, body: `[${label}]`, caption: null, preview: `[${label}]` });
    }
  }
  if (!pieces.length) {
    const t = msg.is_unsupported ? 'Mensagem não suportada pela API do Instagram' : '[mensagem vazia]';
    pieces.push({ type: 'text', body: t, caption: null, preview: t });
  }
  // ID da Meta (mid) e unico por mensagem; anexos extras ganham sufixo para nao colidir
  return pieces.map((p, i) => ({ ...base, ...p, externalId: i === 0 ? msg.mid : `${msg.mid}#${i}` }));
}

async function handleInstagramEvent(channel, ev) {
  const msg = ev.message;
  if (msg) {
    // Eco = mensagem que nos mesmos enviamos. O painel ja gravou; so garante o status "enviada" e nao cria duplicada.
    if (msg.is_echo) {
      if (msg.mid) await updateMessageStatus(channel.id, msg.mid, 'sent');
      return;
    }
    for (const m of translateInstagram(channel, ev)) await ingestMessage(channel, m);
    return;
  }
  // cliente leu as mensagens ate esta (mid)
  if (ev.read?.mid) await updateMessageStatus(channel.id, ev.read.mid, 'read');
}

async function handleInstagram(req, res) {
  const jobs = [];
  const valid = new Map(); // ig_business_id -> assinatura confere?
  let rejected = 0;

  for (const entry of req.body.entry || []) {
    const igId = String(entry.id || '');
    if (!igId || !Array.isArray(entry.messaging)) continue;
    const channel = await channelByInstagramId(igId);
    if (!channel) continue; // conta que nao e nossa: ignora

    if (!valid.has(igId)) {
      let secret = '';
      try {
        secret = decryptSecret(channel.config?.app_secret_enc);
      } catch (e) {
        console.error('App Secret do Instagram ilegivel:', e.message);
      }
      valid.set(igId, validSignature(req.rawBody, req.get('x-hub-signature-256'), secret));
    }
    if (!valid.get(igId)) { rejected++; continue; }
    for (const ev of entry.messaging) jobs.push({ channel, ev });
  }

  if (!jobs.length && rejected) return res.sendStatus(401);
  res.sendStatus(200); // responde rapido; processa em seguida
  // em ordem: duas mensagens seguidas do mesmo cliente nao disputam a criacao do contato/conversa
  (async () => {
    for (const { channel, ev } of jobs) {
      await handleInstagramEvent(channel, ev).catch((e) => console.error('Erro no webhook do Instagram:', e));
    }
  })();
}

// ---------- recebimento ----------

router.post('/', async (req, res) => {
  try {
    if (req.body?.object === 'instagram') return await handleInstagram(req, res);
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
