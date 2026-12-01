import crypto from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../db.js';
import * as evolution from '../adapters/evolution.js';
import { canonicalPhone, getChannelByInstance, updateMessageStatus } from '../services/messaging.js';
import { MAX_INBOUND_BYTES, MEDIA_TYPES, previewFor } from '../services/media.js';
import { ingestMessage } from '../services/ingest.js';

// Webhook da Evolution (WhatsApp por QR Code). O da API oficial fica em meta.js.
const router = Router();

const STATUS_MAP = {
  SERVER_ACK: 'sent',
  DELIVERY_ACK: 'delivered',
  READ: 'read',
  PLAYED: 'read',
  ERROR: 'failed',
};

const IGNORED_TYPES = ['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage'];

// Mensagens "embrulhadas" (temporarias, visualizacao unica, documento com legenda)
const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
];

function unwrap(message) {
  let cur = message;
  for (let i = 0; i < 4 && cur; i++) {
    const w = WRAPPERS.find((k) => cur[k]?.message);
    if (!w) break;
    cur = cur[w].message;
  }
  return cur || {};
}

function extractText(msg = {}) {
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.listResponseMessage?.title ||
    msg.templateButtonReplyMessage?.selectedDisplayText ||
    null
  );
}

const sizeOf = (node) => Number(node?.fileLength?.low ?? node?.fileLength) || 0;

// Como baixar a midia desta mensagem na Evolution
function evolutionFetcher(channel, key, rawMessage) {
  return async () => {
    const r = await evolution.getMediaBase64(channel.instance_name, key, rawMessage);
    return {
      buffer: Buffer.from(String(r.base64).replace(/^data:[^,]*,/, ''), 'base64'),
      mime: r.mimetype,
      name: r.fileName,
    };
  };
}

async function handleUpsert(channel, m) {
  const key = m?.key;
  if (!key?.remoteJid || !key.id) return;

  const jid = key.remoteJid;
  if (jid.endsWith('@g.us') || jid.includes('broadcast')) return; // ignora grupos e status

  const messageType = m.messageType || '';
  if (IGNORED_TYPES.includes(messageType)) return;

  const msg = unwrap(m.message);
  const mediaKey = Object.keys(MEDIA_TYPES).find((k) => msg[k]);
  const caption = extractText(msg);

  // Mensagem sem conteudo util (so metadados): ignora
  if (!mediaKey && !caption && Object.keys(msg).every((k) => k === 'messageContextInfo')) return;

  // Telefone real (quando o WhatsApp manda o identificador "lid", usa o alternativo se existir)
  const phoneJid = [jid, key.remoteJidAlt].find((j) => j && j.endsWith('@s.whatsapp.net'));
  const phone = phoneJid ? canonicalPhone(phoneJid.split('@')[0].replace(/\D/g, '')) : null;
  const fromMe = !!key.fromMe;

  let type;
  let body;
  let preview;
  let tooBig = false;
  if (mediaKey) {
    const node = msg[mediaKey];
    type = MEDIA_TYPES[mediaKey].type;
    tooBig = sizeOf(node) > MAX_INBOUND_BYTES;
    body = caption || (tooBig ? '[arquivo grande demais para exibir aqui]' : null);
    preview = previewFor(type, caption, node.fileName);
  } else if (caption) {
    type = 'text';
    body = caption;
    preview = caption;
  } else {
    type = messageType.replace('Message', '') || 'outro';
    body = `[${type}]`;
    preview = body;
  }

  const raw = Number(m.messageTimestamp?.low ?? m.messageTimestamp);
  const timestamp = Number.isFinite(raw) && raw > 0 ? new Date(raw * 1000) : new Date();

  await ingestMessage(channel, {
    jid,
    phone,
    pushName: m.pushName,
    fromMe,
    externalId: key.id,
    type,
    body,
    preview,
    timestamp,
    caption,
    media: mediaKey ? { tooBig, fetch: evolutionFetcher(channel, key, m.message) } : null,
  });
}

async function handleEvent(payload) {
  const event = String(payload?.event || '').toLowerCase().replace(/_/g, '.');
  const instance = payload?.instance || payload?.instanceName;
  if (!event || !instance) return;

  const channel = await getChannelByInstance(instance);
  const list = Array.isArray(payload.data) ? payload.data : [payload.data];

  if (event === 'connection.update') {
    const state = payload.data?.state;
    if (state) {
      const status = state === 'open' ? 'connected' : state === 'connecting' ? 'connecting' : 'disconnected';
      await supabase.from('channels').update({ status, updated_at: new Date().toISOString() }).eq('id', channel.id);
    }
    return;
  }

  if (event === 'messages.upsert') {
    const t0 = Date.now();
    for (const m of list) await handleUpsert(channel, m);
    console.log(`[webhook] mensagem processada em ${Date.now() - t0}ms`);
    return;
  }

  if (event === 'messages.update') {
    for (const u of list) {
      const id = u?.keyId || u?.key?.id || u?.messageId;
      const status = STATUS_MAP[String(u?.status || '').toUpperCase()];
      if (id && status) await updateMessageStatus(channel.id, id, status);
    }
  }
}

// Compara o segredo sem vazar informacao pelo tempo de resposta (buffers do mesmo tamanho)
function secretOk(given) {
  const expected = process.env.WEBHOOK_SECRET;
  if (!expected || typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// URL configurada na Evolution: /webhook/evolution?secret=SEU_WEBHOOK_SECRET
router.post('/evolution', (req, res) => {
  if (!secretOk(req.query.secret)) return res.sendStatus(401);
  res.sendStatus(200); // responde rapido; processa em seguida
  handleEvent(req.body).catch((e) => console.error('Erro no webhook:', e));
});

export default router;
