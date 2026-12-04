import crypto from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../db.js';
import { telegramDriver } from '../drivers/telegram.js';
import { ingestMessage } from '../services/ingest.js';

// Webhook do Telegram: POST /webhook/telegram/:channelId
// O Telegram envia o segredo no cabecalho X-Telegram-Bot-Api-Secret-Token (definido em setWebhook).
const router = Router();

const MAX_DOWNLOAD = 20 * 1024 * 1024; // limite do getFile para bots

const sha = (s) => crypto.createHash('sha256').update(String(s || '')).digest();
// Compara em tempo constante (hash antes, para os buffers terem sempre o mesmo tamanho)
const sameSecret = (a, b) => !!a && !!b && crypto.timingSafeEqual(sha(a), sha(b));

// Extrai a midia da mensagem.
function extractMedia(msg) {
  if (msg.photo?.length) {
    // o Telegram manda varias resolucoes: pega a maior
    const p = msg.photo.reduce((a, b) => ((b.file_size || b.width * b.height) >= (a.file_size || a.width * a.height) ? b : a));
    return { type: 'image', kind: 'image', mediaId: p.file_id, mime: 'image/jpeg', fileName: 'foto.jpg', size: p.file_size, label: '📷 Foto' };
  }
  if (msg.video) {
    const v = msg.video;
    return { type: 'video', kind: 'video', mediaId: v.file_id, mime: v.mime_type || 'video/mp4', fileName: v.file_name || 'video.mp4', size: v.file_size, label: '🎥 Vídeo' };
  }
  if (msg.video_note) {
    const v = msg.video_note;
    return { type: 'video', kind: 'video', mediaId: v.file_id, mime: 'video/mp4', fileName: 'video.mp4', size: v.file_size, label: '🎥 Vídeo' };
  }
  if (msg.voice) {
    const v = msg.voice;
    return { type: 'audio', kind: 'voice', mediaId: v.file_id, mime: v.mime_type || 'audio/ogg', fileName: 'audio.ogg', size: v.file_size, label: '🎤 Áudio' };
  }
  if (msg.audio) {
    const a = msg.audio;
    return { type: 'audio', kind: 'audio', mediaId: a.file_id, mime: a.mime_type || 'audio/mpeg', fileName: a.file_name || 'audio.mp3', size: a.file_size, label: '🎵 Áudio' };
  }
  if (msg.document) {
    const d = msg.document;
    return { type: 'document', kind: 'document', mediaId: d.file_id, mime: d.mime_type || 'application/octet-stream', fileName: d.file_name || 'arquivo', size: d.file_size, label: `📄 ${d.file_name || 'Documento'}` };
  }
  if (msg.sticker) {
    const s = msg.sticker;
    const mime = s.is_animated ? 'application/x-tgsticker' : s.is_video ? 'video/webm' : 'image/webp';
    const ext = s.is_animated ? 'tgs' : s.is_video ? 'webm' : 'webp';
    return { type: 'sticker', kind: 'sticker', mediaId: s.file_id, mime, fileName: `sticker.${ext}`, size: s.file_size, label: '🏷️ Figurinha' };
  }
  return null;
}

async function processUpdate(channel, update) {
  const msg = update.message || update.edited_message;
  if (!msg?.chat || msg.from?.is_bot) return;
  if (msg.chat.type !== 'private') return; // grupos e canais ficam de fora: atendimento e 1 a 1

  const chatId = String(msg.chat.id);
  const fullName = [msg.from?.first_name || msg.chat.first_name, msg.from?.last_name || msg.chat.last_name].filter(Boolean).join(' ').trim();
  const username = msg.from?.username || msg.chat.username || null;
  const text = msg.text || msg.caption || '';
  const m0 = extractMedia(msg);

  if (!m0 && !text) return; // tipo sem suporte (enquete, localizacao, etc.)

  // fetch() devolve { buffer, mime, name }, o formato que o ingestMessage espera
  const media = m0
    ? { tooBig: !!m0.size && m0.size > MAX_DOWNLOAD, fetch: () => telegramDriver.downloadMedia(channel, m0) }
    : null;

  await ingestMessage(channel, {
    jid: `${chatId}@telegram`,
    phone: null,
    pushName: fullName || (username ? '@' + username : null),
    username,
    fromMe: false,
    externalId: String(msg.message_id), // mensagem editada repete o id: o ingest a ignora como "ja existia"
    type: m0 ? m0.type : 'text',
    body: text || null,
    preview: text || m0.label,
    timestamp: new Date(msg.date * 1000),
    caption: text, // o ingest usa isto para detectar SAIR/PARAR (so em mensagens sem midia)
    media,
  });
}

router.post('/:channelId', async (req, res) => {
  try {
    const { data: channel, error } = await supabase
      .from('channels')
      .select('*')
      .eq('id', req.params.channelId)
      .eq('driver', 'telegram')
      .maybeSingle();
    if (error) throw error;

    const sent = req.get('X-Telegram-Bot-Api-Secret-Token');
    if (!channel || !sameSecret(sent, channel.config?.webhook_secret)) return res.sendStatus(401);

    res.sendStatus(200); // responde ja: o Telegram reenvia se demorar
    processUpdate(channel, req.body || {}).catch((e) => console.error('Telegram (webhook):', e.message));
  } catch (e) {
    console.error('Telegram (webhook):', e.message);
    if (!res.headersSent) res.sendStatus(500);
  }
});

export default router;
