import crypto from 'node:crypto';
import { S3Client, HeadBucketCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { supabase } from '../db.js';

export const BUCKET = 'media'; // bucket do Supabase Storage
export const MAX_BYTES = 20 * 1024 * 1024; // envio pelo painel
export const MAX_INBOUND_BYTES = 30 * 1024 * 1024; // recebimento

// ---------- Cloudflare R2 ----------

const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = process.env;

// So ativa o R2 com as 4 variaveis definidas; senao, tudo segue no Supabase Storage
const s3 =
  R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET_NAME
    ? new S3Client({
        region: 'auto',
        endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        forcePathStyle: true,
        credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
        // Versoes recentes do SDK enviam checksums por padrao, o que pode falhar no R2
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      })
    : null;

// Tipos de mensagem do WhatsApp que carregam arquivo
export const MEDIA_TYPES = {
  imageMessage: { type: 'image' },
  videoMessage: { type: 'video' },
  audioMessage: { type: 'audio' },
  documentMessage: { type: 'document' },
  stickerMessage: { type: 'sticker' },
};

const EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Nome seguro para o Storage (so ASCII)
export function safeName(name) {
  const s = String(name || 'arquivo')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '');
  return (s || 'arquivo').slice(-80);
}

export function defaultName(type, mime) {
  const ext = EXT[String(mime || '').split(';')[0].trim().toLowerCase()] || 'bin';
  return `${type}-${Date.now()}.${ext}`;
}

// image | video | audio | document (SVG vira documento por seguranca)
export function kindFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m === 'image/svg+xml') return 'document';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  return 'document';
}

// Texto curto para a lista de conversas
export function previewFor(type, caption, name) {
  const icon = { image: '📷', video: '🎥', audio: '🎤', document: '📄', sticker: '🏷️' }[type] || '📎';
  if (type === 'document') return `${icon} ${name || 'Documento'}`;
  const label = { image: 'Foto', video: 'Vídeo', audio: 'Áudio', sticker: 'Figurinha' }[type] || 'Arquivo';
  return caption ? `${icon} ${caption}` : `${icon} ${label}`;
}

export function mediaPath(channelId, conversationId, name) {
  return `${channelId}/${conversationId}/${crypto.randomUUID()}-${safeName(name)}`;
}

// ---------- Storage ----------

export async function ensureMediaBucket() {
  if (s3) {
    // Apenas valida; uma falha aqui nao derruba o servidor
    try {
      await s3.send(new HeadBucketCommand({ Bucket: R2_BUCKET_NAME }));
    } catch (e) {
      console.error(
        `[media] Bucket R2 "${R2_BUCKET_NAME}" inacessivel:`,
        e.name,
        e.$metadata?.httpStatusCode || e.message,
      );
    }
    return;
  }
  const { error } = await supabase.storage.createBucket(BUCKET, { public: false });
  if (error && !/exist|duplicate/i.test(error.message)) throw error;
}

export async function uploadMedia(path, buffer, mime) {
  if (s3) {
    await s3.send(new PutObjectCommand({ Bucket: R2_BUCKET_NAME, Key: path, Body: buffer, ContentType: mime }));
    return;
  }
  const { error } = await supabase.storage.from(BUCKET).upload(path, buffer, { contentType: mime, upsert: false });
  if (error) throw error;
}

// Link temporario (para canais que baixam a midia de um endereco, como o Instagram)
export async function signedMediaUrl(path, expiresInSec = 600) {
  if (s3) {
    const command = new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: path });
    return getSignedUrl(s3, command, { expiresIn: expiresInSec });
  }
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, expiresInSec);
  if (error) throw error;
  return data.signedUrl;
}

async function downloadFromSupabase(path) {
  const { data, error } = await supabase.storage.from(BUCKET).download(path);
  if (error) throw error;
  return Buffer.from(await data.arrayBuffer());
}

export async function downloadMedia(path) {
  if (s3) {
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: path }));
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (e) {
      // Bucket errado tambem da 404, mas e erro de configuracao: nao deve cair no fallback
      const notFound = e.name === 'NoSuchKey' || (e.$metadata?.httpStatusCode === 404 && e.name !== 'NoSuchBucket');
      if (!notFound) throw e;
      // midia antiga, ainda no Supabase Storage
    }
  }
  return downloadFromSupabase(path);
}

// ---------- midia recebida ----------

// Baixa a midia (com a funcao "fetcher" do canal) e guarda no Storage. Tenta 3 vezes: o canal pode demorar a ter o arquivo.
// fetcher() devolve { buffer, mime, name }.
export async function fetchInboundMedia({ channel, messageId, conversationId, type, fetcher }) {
  let lastErr;
  for (const wait of [0, 4000, 12000]) {
    if (wait) await sleep(wait);
    try {
      const { data: row } = await supabase.from('messages').select('id,media_path').eq('id', messageId).maybeSingle();
      if (!row || row.media_path) return; // sumiu, ou ja tem (ex.: enviada pelo painel)

      const got = await fetcher();
      const buffer = got.buffer;
      if (!buffer || !buffer.length) throw new Error('midia vazia');
      if (buffer.length > MAX_INBOUND_BYTES) throw new Error('midia grande demais');

      const mime = String(got.mime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const name = got.name || defaultName(type, mime);
      const path = mediaPath(channel.id, conversationId, name);
      await uploadMedia(path, buffer, mime);

      const { error } = await supabase
        .from('messages')
        .update({ media_path: path, media_mime: mime, media_name: name, media_size: buffer.length })
        .eq('id', messageId);
      if (error) throw error;
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}
