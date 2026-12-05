import crypto from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../db.js';
import { ingestMessage } from '../services/ingest.js';
import { updateMessageStatus } from '../services/messaging.js';
import { canonicalPhone } from '../services/phone.js';
import { MAX_INBOUND_BYTES, previewFor } from '../services/media.js';
import { decryptSecret } from '../services/secrets.js';

// Webhook oficial da Meta: WhatsApp Cloud API (driver 'meta_cloud') e Instagram Messaging API (driver 'instagram').
// O da Evolution (WhatsApp por QR Code) fica em webhook.js. Montado em /webhook/meta.
const router = Router();

const DRIVERS = ['meta_cloud', 'instagram'];
const CACHE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 30_000;

const GRAPH_URL = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v21.0'}`;
const IG_GRAPH_URL = process.env.META_IG_GRAPH_URL || `https://graph.instagram.com/${process.env.META_GRAPH_VERSION || 'v21.0'}`;

const WA_STATUS_MAP = {
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
};

const WA_MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'sticker'];
const IG_MEDIA_KINDS = ['image', 'video', 'audio', 'file'];

// ---------------------------------------------------------------------------
// Cache em memoria (60s) dos canais meta_cloud / instagram
// ---------------------------------------------------------------------------

let generation = 0;
let cached = null;
let cachedAt = 0;
let inflight = null;

// Chamado por src/routes/channels.js quando um canal e criado/editado/removido
export function forgetMetaChannelCache() {
  generation += 1;
  cached = null;
  cachedAt = 0;
  inflight = null;
}

async function loadChannels() {
  if (cached && Date.now() - cachedAt < CACHE_TTL_MS) return cached;
  if (inflight) return inflight;

  const gen = generation;
  const p = supabase
    .from('channels')
    .select('*')
    .in('driver', DRIVERS)
    .then(({ data, error }) => {
      if (error) throw error;
      const rows = data || [];
      if (gen === generation) {
        cached = rows;
        cachedAt = Date.now();
      }
      return rows;
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

const cfg = (channel) => channel?.config || {};

// ---------------------------------------------------------------------------
// Seguranca
// ---------------------------------------------------------------------------

// Compara strings sem vazar informacao pelo tempo de resposta (hash gera buffers do mesmo tamanho)
function safeEqual(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

async function safeDecrypt(value) {
  if (!value) return null;
  try {
    return (await decryptSecret(value)) || null;
  } catch (e) {
    console.error('[meta] falha ao decifrar segredo do canal:', e.message);
    return null;
  }
}

// Segredos possiveis do app: variavel de ambiente + app_secret_enc de cada canal
async function collectAppSecrets(channels) {
  const secrets = new Set();
  if (process.env.META_APP_SECRET) secrets.add(process.env.META_APP_SECRET);
  for (const c of channels) {
    const s = await safeDecrypt(cfg(c).app_secret_enc);
    if (s) secrets.add(s);
  }
  return [...secrets];
}

function signatureOk(req, secrets) {
  const header = req.get('x-hub-signature-256');
  const raw = req.rawBody;
  if (typeof header !== 'string' || !header.startsWith('sha256=') || !raw) return false;

  const given = Buffer.from(header.slice('sha256='.length), 'hex');
  if (given.length !== 32) return false;

  let ok = false;
  for (const secret of secrets) {
    const expected = crypto.createHmac('sha256', secret).update(raw).digest();
    if (crypto.timingSafeEqual(expected, given)) ok = true; // sem curto-circuito
  }
  return ok;
}

async function getAccessToken(channel) {
  const fromChannel = await safeDecrypt(cfg(channel).token_enc || cfg(channel).access_token_enc);
  return fromChannel || process.env.META_ACCESS_TOKEN || null;
}

// ---------------------------------------------------------------------------
// Download de midia / perfil
// ---------------------------------------------------------------------------

function assertSize(bytes) {
  if (Number(bytes) > MAX_INBOUND_BYTES) throw new Error('arquivo maior que o limite permitido');
}

// WhatsApp Cloud: 1) consulta o media-id para obter a URL; 2) baixa o binario (ambos com Bearer)
function whatsappFetcher(channel, mediaId, fallbackMime, fileName) {
  return async () => {
    const token = await getAccessToken(channel);
    if (!token) throw new Error('token de acesso da Meta nao configurado');
    const headers = { Authorization: `Bearer ${token}` };

    const infoRes = await fetch(`${GRAPH_URL}/${encodeURIComponent(mediaId)}`, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!infoRes.ok) throw new Error(`Meta respondeu ${infoRes.status} ao buscar a midia`);
    const info = await infoRes.json();
    if (!info?.url) throw new Error('Meta nao devolveu a URL da midia');
    assertSize(info.file_size);

    const fileRes = await fetch(info.url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!fileRes.ok) throw new Error(`Meta respondeu ${fileRes.status} ao baixar a midia`);
    const buffer = Buffer.from(await fileRes.arrayBuffer());
    assertSize(buffer.length);

    return { buffer, mime: info.mime_type || fallbackMime || undefined, name: fileName || undefined };
  };
}

// Instagram: o anexo ja vem com URL direta (CDN)
function instagramFetcher(url, fallbackMime) {
  return async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`CDN do Instagram respondeu ${res.status}`);
    assertSize(res.headers.get('content-length'));
    const buffer = Buffer.from(await res.arrayBuffer());
    assertSize(buffer.length);
    const mime = (res.headers.get('content-type') || '').split(';')[0].trim() || fallbackMime || undefined;
    return { buffer, mime, name: undefined };
  };
}

// Perfil do remetente no Instagram (so e chamado pelo ingest quando falta o @username)
function instagramProfileFetcher(channel, senderId) {
  return async () => {
    const token = await getAccessToken(channel);
    if (!token) return null;
    const url = `${IG_GRAPH_URL}/${encodeURIComponent(senderId)}?fields=name,username&access_token=${encodeURIComponent(token)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Instagram respondeu ${res.status} ao buscar o perfil`);
    const p = await res.json();
    return { name: p?.name || null, username: p?.username || null };
  };
}

// ---------------------------------------------------------------------------
// WhatsApp Cloud API
// ---------------------------------------------------------------------------

function waErrorDetail(s) {
  const e = Array.isArray(s?.errors) ? s.errors[0] : null;
  if (!e) return 'falha de entrega (sem detalhes)';
  const parts = [e.code != null ? `#${e.code}` : null, e.title, e.error_data?.details || e.message].filter(Boolean);
  return parts.join(' - ') || 'falha de entrega';
}

async function handleWhatsAppStatuses(channel, statuses) {
  for (const s of statuses) {
    try {
      const status = WA_STATUS_MAP[String(s?.status || '').toLowerCase()];
      if (!s?.id || !status) continue;
      if (status === 'failed') {
        await updateMessageStatus(channel.id, s.id, status, waErrorDetail(s));
      } else {
        await updateMessageStatus(channel.id, s.id, status);
      }
    } catch (e) {
      console.error('[meta] erro ao atualizar status do WhatsApp:', e.message);
    }
  }
}

function waInteractiveText(interactive) {
  if (!interactive) return null;
  if (interactive.type === 'button_reply') return interactive.button_reply?.title || null;
  if (interactive.type === 'list_reply') return interactive.list_reply?.title || null;
  if (interactive.type === 'nfm_reply') return '[formulário respondido]';
  return null;
}

// Traduz uma mensagem do WhatsApp Cloud para o formato esperado por ingestMessage. Retorna null se for para ignorar.
function normalizeWhatsAppMessage(channel, msg, profileName) {
  if (!msg?.id || !msg.from) return null;

  const digits = String(msg.from).replace(/\D/g, '');
  if (!digits) return null;

  const seconds = Number(msg.timestamp);
  const timestamp = Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date();

  const base = {
    jid: `${digits}@s.whatsapp.net`,
    phone: canonicalPhone(digits),
    pushName: profileName || null,
    fromMe: false,
    externalId: msg.id,
    timestamp,
  };

  const kind = msg.type;

  // Midias
  if (WA_MEDIA_KINDS.includes(kind) && msg[kind]) {
    const node = msg[kind];
    if (!node.id) return null;
    const caption = node.caption || null;
    const fileName = node.filename || null;
    const mime = node.mime_type || null;
    return {
      ...base,
      type: kind,
      body: caption,
      preview: previewFor(kind, caption, fileName),
      caption,
      media: {
        kind,
        mediaId: node.id,
        mime,
        fileName,
        tooBig: false, // o tamanho so e conhecido ao consultar a Graph API (checado no download)
        fetch: whatsappFetcher(channel, node.id, mime, fileName),
      },
    };
  }

  // Textos: texto simples, resposta de botao de template, resposta interativa (botao/lista/flow)
  let text = null;
  if (kind === 'text') text = msg.text?.body || null;
  else if (kind === 'button') text = msg.button?.text || msg.button?.payload || null;
  else if (kind === 'interactive') text = waInteractiveText(msg.interactive);

  if (text) {
    return { ...base, type: 'text', body: text, preview: text, caption: text, media: null };
  }

  // Reacoes (emoji vazio = reacao removida)
  if (kind === 'reaction') {
    const emoji = msg.reaction?.emoji;
    if (!emoji) return null;
    const body = `[reação] ${emoji}`;
    return { ...base, type: 'reaction', body, preview: body, caption: null, media: null };
  }

  if (kind === 'location' && msg.location) {
    const { latitude, longitude, name, address } = msg.location;
    const label = [name, address].filter(Boolean).join(' - ');
    const link = latitude != null && longitude != null ? ` https://maps.google.com/?q=${latitude},${longitude}` : '';
    const body = `[localização]${label ? ` ${label}` : ''}${link}`;
    return { ...base, type: 'location', body, preview: body, caption: null, media: null };
  }

  if (kind === 'contacts' && Array.isArray(msg.contacts)) {
    const names = msg.contacts.map((c) => c?.name?.formatted_name).filter(Boolean).join(', ');
    const body = `[contato compartilhado]${names ? ` ${names}` : ''}`;
    return { ...base, type: 'contacts', body, preview: body, caption: null, media: null };
  }

  if (kind === 'system' || !kind) return null; // avisos internos do WhatsApp (ex.: troca de numero)

  const body = kind === 'unsupported' ? '[mensagem não suportada]' : `[${kind}]`;
  return { ...base, type: kind, body, preview: body, caption: null, media: null };
}

async function handleWhatsApp(body, channels) {
  for (const entry of body.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      if (!phoneNumberId) continue;

      const channel = channels.find(
        (c) => c.driver === 'meta_cloud' && String(cfg(c).phone_number_id) === String(phoneNumberId),
      );
      if (!channel) {
        console.warn(`[meta] nenhum canal meta_cloud para phone_number_id ${phoneNumberId}`);
        continue;
      }

      if (Array.isArray(value.statuses) && value.statuses.length) {
        await handleWhatsAppStatuses(channel, value.statuses);
      }

      if (Array.isArray(value.messages) && value.messages.length) {
        const names = new Map();
        for (const c of value.contacts || []) {
          if (c?.wa_id) names.set(String(c.wa_id), c.profile?.name || null);
        }

        for (const msg of value.messages) {
          try {
            const item = normalizeWhatsAppMessage(channel, msg, names.get(String(msg?.from)));
            if (item) await ingestMessage(channel, item);
          } catch (e) {
            console.error('[meta] erro ao processar mensagem do WhatsApp:', e.message);
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Instagram Messaging API
// ---------------------------------------------------------------------------

function igTimestamp(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return new Date();
  return new Date(n < 1e12 ? n * 1000 : n); // normalmente em milissegundos
}

// Traduz um evento de mensagem do Instagram em 0..N mensagens (texto + cada anexo)
function normalizeInstagramMessage(channel, ev, senderId, base) {
  const msg = ev.message;
  const mid = msg?.mid;
  if (!mid || msg.is_deleted) return [];

  const items = [];
  const nextId = () => (items.length === 0 ? mid : `${mid}:${items.length}`);
  const push = (item) => items.push({ ...base, externalId: nextId(), ...item });

  const text = typeof msg.text === 'string' && msg.text.trim() ? msg.text : null;
  const storyUrl = msg.reply_to?.story?.url || null;

  // Texto (inclui resposta a Story)
  if (text || storyUrl) {
    const body = storyUrl ? `[Resposta a um story] ${storyUrl}${text ? `\n${text}` : ''}` : text;
    push({ type: 'text', body, preview: body, caption: text, media: null });
  }

  // Anexos
  (msg.attachments || []).forEach((att) => {
    const kind = att?.type;
    const payload = att?.payload || {};
    const url = payload.url || null;

    if (IG_MEDIA_KINDS.includes(kind) && url) {
      const type = kind === 'file' ? 'document' : kind;
      push({
        type,
        body: null,
        preview: previewFor(type, null, null),
        caption: null,
        media: { kind, url, tooBig: false, fetch: instagramFetcher(url) },
      });
      return;
    }

    if (kind === 'story_mention') {
      const body = `[Mencionou você em um story]${url ? ` ${url}` : ''}`;
      push({ type: 'text', body, preview: body, caption: null, media: null });
      return;
    }

    if (kind === 'share' || kind === 'ig_reel' || kind === 'reel' || kind === 'ig_post') {
      const label = kind === 'ig_reel' || kind === 'reel' ? 'um reel' : 'uma publicação';
      const title = payload.title ? ` ${payload.title}` : '';
      const body = `[Compartilhou ${label}]${title}${url ? ` ${url}` : ''}`;
      push({ type: 'text', body, preview: body, caption: null, media: null });
      return;
    }

    if (kind === 'location') {
      const body = '[localização]';
      push({ type: 'text', body, preview: body, caption: null, media: null });
      return;
    }

    const body = `[${kind || 'anexo'}]`;
    push({ type: 'text', body, preview: body, caption: null, media: null });
  });

  if (!items.length && msg.is_unsupported) {
    const body = '[mensagem não suportada]';
    push({ type: 'text', body, preview: body, caption: null, media: null });
  }

  return items;
}

async function handleInstagramEvent(channel, entry, ev) {
  const senderId = ev?.sender?.id ? String(ev.sender.id) : null;
  if (!senderId) return;

  // Mensagens enviadas pela propria conta (echo) nao entram como recebidas
  if (senderId === String(entry.id) || ev.message?.is_echo) return;

  // Confirmacao de leitura: o cliente leu a ultima mensagem que enviamos
  if (ev.read?.mid) {
    await updateMessageStatus(channel.id, ev.read.mid, 'read');
    return;
  }

  const base = {
    jid: `${senderId}@instagram`,
    phone: null,
    instagramId: senderId,
    pushName: null,
    fromMe: false,
    timestamp: igTimestamp(ev.timestamp),
    enrichContact: instagramProfileFetcher(channel, senderId),
  };

  // Reacao a uma mensagem
  if (ev.reaction) {
    if (ev.reaction.action === 'unreact') return;
    const emoji = ev.reaction.emoji || ev.reaction.reaction;
    if (!emoji) return;
    const body = `[reação] ${emoji}`;
    await ingestMessage(channel, {
      ...base,
      externalId: `reaction:${ev.reaction.mid || 'x'}:${senderId}:${ev.timestamp || Date.now()}`,
      type: 'reaction',
      body,
      preview: body,
      caption: null,
      media: null,
    });
    return;
  }

  if (ev.message) {
    for (const item of normalizeInstagramMessage(channel, ev, senderId, base)) {
      try {
        await ingestMessage(channel, item);
      } catch (e) {
        console.error('[meta] erro ao processar mensagem do Instagram:', e.message);
      }
    }
  }
}

async function handleInstagram(body, channels) {
  for (const entry of body.entry || []) {
    if (!entry?.id) continue;

    const channel = channels.find(
      (c) => c.driver === 'instagram' && String(cfg(c).ig_business_id) === String(entry.id),
    );
    if (!channel) {
      console.warn(`[meta] nenhum canal instagram para ig_business_id ${entry.id}`);
      continue;
    }

    for (const ev of entry.messaging || []) {
      try {
        await handleInstagramEvent(channel, entry, ev);
      } catch (e) {
        console.error('[meta] erro ao processar evento do Instagram:', e.message);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Dispatcher + rotas
// ---------------------------------------------------------------------------

async function handlePayload(body, channels) {
  if (!body || typeof body !== 'object') return;
  const t0 = Date.now();

  if (body.object === 'whatsapp_business_account') await handleWhatsApp(body, channels);
  else if (body.object === 'instagram') await handleInstagram(body, channels);
  else return;

  console.log(`[meta] ${body.object} processado em ${Date.now() - t0}ms`);
}

// Verificacao da URL (a Meta chama uma vez ao cadastrar o webhook)
router.get('/', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode !== 'subscribe' || typeof token !== 'string' || challenge == null) return res.sendStatus(403);

  let channels = [];
  try {
    channels = await loadChannels();
  } catch (e) {
    console.error('[meta] falha ao carregar canais na verificacao:', e.message);
  }

  const candidates = [process.env.META_VERIFY_TOKEN, ...channels.map((c) => cfg(c).verify_token)];
  let ok = false;
  for (const candidate of candidates) {
    if (safeEqual(token, candidate)) ok = true; // sem curto-circuito
  }
  if (!ok) return res.sendStatus(403);

  res.status(200).type('text/plain').send(String(challenge));
});

// Eventos (WhatsApp Cloud e Instagram)
router.post('/', async (req, res) => {
  try {
    let channels = [];
    try {
      channels = await loadChannels();
    } catch (e) {
      console.error('[meta] falha ao carregar canais:', e.message);
    }

    const secrets = await collectAppSecrets(channels);
    if (!signatureOk(req, secrets)) return res.sendStatus(401);

    res.sendStatus(200); // responde rapido; processa em seguida
    handlePayload(req.body, channels).catch((e) => console.error('Erro no webhook da Meta:', e));
  } catch (e) {
    console.error('Erro no webhook da Meta:', e);
    if (!res.headersSent) res.sendStatus(500);
  }
});

export default router;
