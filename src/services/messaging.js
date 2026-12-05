import { supabase } from '../db.js';
import { driverFor } from '../drivers/index.js';
import { renderTemplateBody } from '../drivers/meta.js';
import { defaultName, kindFromMime, mediaPath, previewFor, signedMediaUrl, uploadMedia } from './media.js';
import { prettyName } from './names.js';
import { brVariants, canonicalPhone, jidDigits, normalizePhone } from './phone.js';

// Telefones: o codigo mora em phone.js; continua exportado daqui por compatibilidade.
export { brVariants, canonicalPhone, jidDigits, normalizePhone };

// Descobre o endereco real do numero (no WhatsApp por QR Code testa com e sem o 9; no oficial envia direto).
// Devolve null se a pessoa nao tem WhatsApp. Se a consulta em si falhar, lanca erro.
export async function resolveJid(channel, phone) {
  return driverFor(channel).resolveRecipient(channel, phone);
}

// Janela de 24 h (WhatsApp oficial e Instagram): fora dela o WhatsApp so aceita modelo aprovado e o Instagram so aceita resposta depois que o cliente escrever.
function assertFreeTextAllowed(channel, conversation) {
  const driver = driverFor(channel);
  if (!driver.canSendFreeText(channel, conversation)) {
    throw Object.assign(new Error(driver.windowClosedMessage || 'Janela de 24 h encerrada: neste canal so e possivel enviar um modelo aprovado.'), {
      status: 409,
      code: 'window_closed',
    });
  }
}

// ---------- multi-tenant ----------

const DEFAULT_TENANT_ID = '00000000-0000-0000-0000-000000000001';

// ---------- categoria da Meta (relatorio de consumo) ----------

const TEMPLATE_CATEGORIES = new Set(['MARKETING', 'UTILITY', 'AUTHENTICATION']);

// Categoria do modelo, ou null se quem chamou nao a informou
function templateCategory(template) {
  const category = String(template?.category || '').trim().toUpperCase();
  return TEMPLATE_CATEGORIES.has(category) ? category : null;
}

// ---------- canais ----------

const channelCache = new Map(); // tenant + instancia -> { channel, exp }

export async function getChannelByInstance(instanceName, tenantId = null) {
  const cacheKey = `${tenantId || '*'}:${instanceName}`; // um tenant nunca reaproveita o cache de outro
  const hit = channelCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.channel;
  const channel = await loadChannelByInstance(instanceName, tenantId);
  channelCache.set(cacheKey, { channel, exp: Date.now() + 60_000 });
  return channel;
}

async function loadChannelByInstance(instance, tenantId) {
  const lookup = () => {
    let query = supabase.from('channels').select('*').eq('driver', 'evolution_baileys').eq('instance_name', instance);
    if (tenantId) query = query.eq('tenant_id', tenantId);
    return query.limit(1).maybeSingle();
  };

  const { data, error } = await lookup();
  if (error) throw error;
  if (data) return data;

  const { data: created, error: e2 } = await supabase
    .from('channels')
    .insert({
      name: instance,
      type: 'whatsapp',
      driver: 'evolution_baileys',
      instance_name: instance,
      status: 'connected',
      tenant_id: tenantId || DEFAULT_TENANT_ID,
    })
    .select()
    .single();
  if (e2) {
    // 23505: a tela de Conexoes criou o mesmo canal ao mesmo tempo. Usa o que ja existe.
    if (e2.code === '23505') {
      const { data: again } = await lookup();
      if (again) return again;
    }
    throw e2;
  }
  return created;
}

// ---------- contatos e conversas ----------

// Contato por telefone (WhatsApp) ou, sem telefone, pelo ID do Instagram (instagramId).
export async function getOrCreateContact({ jid, phone, name, instagramId = null, instagramUsername = null, tenant_id }) {
  if (!phone && !instagramId) return null;
  const tenantId = tenant_id || DEFAULT_TENANT_ID;
  name = name ? prettyName(name) : name;

  const byPhone = !!phone;
  const lookup = () =>
    supabase
      .from('contacts')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq(byPhone ? 'phone' : 'instagram_id', byPhone ? phone : String(instagramId))
      .maybeSingle();

  const { data: found, error } = await lookup();
  if (error) throw error;

  if (found) {
    if (!found.name && name) {
      await supabase.from('contacts').update({ name }).eq('id', found.id);
      found.name = name;
    }
    return found;
  }

  const { data, error: e2 } = await supabase
    .from('contacts')
    .insert({
      ...(byPhone ? { phone } : { instagram_id: String(instagramId) }),
      name: name || null,
      tenant_id: tenantId,
    })
    .select()
    .single();
  if (e2) {
    if (e2.code === '23505') {
      // duas mensagens do mesmo contato novo ao mesmo tempo: usa o registro que a outra criou
      const { data: again } = await lookup();
      if (again) return again;
    }
    throw e2;
  }
  return data;
}

export async function getOrCreateConversation(channelId, jid, contactId, tenantId = null) {
  let tid = tenantId;
  if (!tid) {
    const { data: ch, error: e0 } = await supabase.from('channels').select('tenant_id').eq('id', channelId).maybeSingle();
    if (e0) throw e0;
    tid = ch?.tenant_id || DEFAULT_TENANT_ID;
  }

  const { data: found, error } = await supabase
    .from('conversations')
    .select('*')
    .eq('tenant_id', tid)
    .eq('channel_id', channelId)
    .eq('external_chat_id', jid)
    .maybeSingle();
  if (error) throw error;

  if (found) {
    if (!found.contact_id && contactId) {
      await supabase.from('conversations').update({ contact_id: contactId }).eq('id', found.id);
      found.contact_id = contactId;
    }
    return found;
  }

  const { data, error: e2 } = await supabase
    .from('conversations')
    .insert({ channel_id: channelId, external_chat_id: jid, contact_id: contactId || null, tenant_id: tid })
    .select()
    .single();
  if (e2) throw e2;
  return data;
}

// Conversa criada/reaberta por um disparo fica OCULTA (awaiting_reply) ate o cliente responder.
// Continua visivel se o cliente falou ha pouco tempo ou se ja ha um atendente cuidando dela.
const KEEP_VISIBLE_MS = 7 * 86400000;
function campaignTouch(campaignId, conversation) {
  if (!campaignId) return {};
  if (conversation.awaiting_reply) return { awaiting_reply: true };
  const lastIn = conversation.last_inbound_at ? new Date(conversation.last_inbound_at).getTime() : 0;
  const recentlyActive = lastIn && Date.now() - lastIn <= KEEP_VISIBLE_MS;
  const inService = conversation.status === 'open' && !!conversation.assigned_to;
  return recentlyActive || inService ? {} : { awaiting_reply: true };
}

async function touchConversation(conversationId, preview, inbound, at = new Date(), extra = {}, keepUnread = false) {
  let unread = 0;
  if (inbound) {
    // mensagem recebida: soma 1 ao contador de nao lidas (enviar zera, sem precisar consultar)
    const { data: conv } = await supabase.from('conversations').select('unread_count').eq('id', conversationId).single();
    unread = (conv?.unread_count || 0) + 1;
  }
  await supabase
    .from('conversations')
    .update({
      last_message_at: at.toISOString(),
      last_message_preview: (preview || '').slice(0, 120),
      ...(keepUnread ? {} : { unread_count: unread }),
      status: 'open',
      ...(inbound ? { last_inbound_at: at.toISOString() } : {}), // inicio da janela de 24 h
      ...extra,
    })
    .eq('id', conversationId);
}

// Atendente humano respondeu pelo painel: o robo/IA para imediatamente nesta conversa.
// Dispara sem esperar, para nao atrasar a resposta de quem atende.
function pauseBotForHuman(conversationId) {
  supabase
    .from('conversations')
    .update({ bot_paused: true })
    .eq('id', conversationId)
    .then(({ error }) => {
      if (error) console.error('Nao foi possivel pausar o bot:', error.message);
    });
}

// ---------- mensagens recebidas (via webhook) ----------

// Salva uma mensagem vinda do webhook. Retorna null se ja existia (duplicada).
export async function saveMessage({ channel, conversation, direction, type, body, preview, externalId, timestamp }) {
  const { data, error } = await supabase
    .from('messages')
    .upsert(
      {
        tenant_id: channel.tenant_id || conversation.tenant_id || DEFAULT_TENANT_ID,
        conversation_id: conversation.id,
        channel_id: channel.id,
        direction,
        type,
        body,
        external_id: externalId,
        status: direction === 'in' ? 'received' : 'sent',
        sent_at: timestamp.toISOString(),
        created_at: timestamp.toISOString(),
      },
      { onConflict: 'channel_id,external_id', ignoreDuplicates: true }
    )
    .select();
  if (error) throw error;
  if (!data || data.length === 0) return null;

  await touchConversation(conversation.id, preview ?? body, direction === 'in', timestamp);
  return data[0];
}

const RANK = { queued: 0, sent: 1, delivered: 2, read: 3 };

// Atualiza entregue/lida sem nunca "voltar" de status.
export async function updateMessageStatus(channelId, externalId, status, error = null) {
  const { data: cur } = await supabase
    .from('messages')
    .select('id,status')
    .eq('channel_id', channelId)
    .eq('external_id', externalId)
    .maybeSingle();
  if (!cur) return;

  if (status !== 'failed' && (RANK[status] ?? -1) <= (RANK[cur.status] ?? 0)) return;

  await supabase
    .from('messages')
    .update({ status, ...(error ? { error: String(error).slice(0, 500) } : {}) })
    .eq('id', cur.id);
  await supabase
    .from('campaign_recipients')
    .update({ status, ...(error ? { error: String(error).slice(0, 300) } : {}) })
    .eq('message_id', cur.id);
}

// ---------- envio ----------

// Campos que so o painel conhece e que precisam sobreviver se o webhook chegar primeiro
const MERGE_FIELDS = ['campaign_id', 'sent_by', 'meta_category', 'media_path', 'media_mime', 'media_name', 'media_size'];

async function finalizeOutbound(row, externalId) {
  const { error } = await supabase
    .from('messages')
    .update({ external_id: externalId, status: 'sent', sent_at: new Date().toISOString() })
    .eq('id', row.id);

  // 23505 = o webhook ja registrou essa mesma mensagem antes de terminarmos.
  // Mantemos a do webhook, copiamos o que so nos sabemos e removemos a duplicada.
  if (error && error.code === '23505') {
    const { data: existing } = await supabase
      .from('messages')
      .select('id,body')
      .eq('channel_id', row.channel_id)
      .eq('external_id', externalId)
      .maybeSingle();
    if (existing) {
      const patch = {};
      for (const f of MERGE_FIELDS) if (row[f] != null) patch[f] = row[f];
      if (row.body && !existing.body) patch.body = row.body;
      if (Object.keys(patch).length) await supabase.from('messages').update(patch).eq('id', existing.id);
      await supabase.from('messages').delete().eq('id', row.id);
      return existing.id;
    }
  } else if (error) {
    throw error;
  }
  return row.id;
}

// Grava a mensagem e envia AO MESMO TEMPO, e termina o resto em paralelo, para quem envia nao esperar
// varias idas e voltas ao banco.
async function sendAndRecord({ channel, conversation, base, preview, send, afterSend, deferBookkeeping, label, keepUnread = false }) {
  const t0 = Date.now();
  const insertP = supabase.from('messages').insert({ ...base, status: 'queued' }).select().single();
  const sendP = (async () => {
    const s = Date.now();
    const r = await send();
    r.ms = Date.now() - s;
    return r;
  })();
  const [ins, snd] = await Promise.allSettled([insertP, sendP]);

  const insertError = ins.status === 'rejected' ? ins.reason : ins.value.error;
  let row = insertError ? null : ins.value.data;

  if (snd.status === 'rejected') {
    if (row) {
      await supabase
        .from('messages')
        .update({ status: 'failed', error: String(snd.reason.message).slice(0, 500) })
        .eq('id', row.id);
    }
    throw snd.reason;
  }

  const { externalId, ms: sendMs } = snd.value;

  // Enviou, mas nao conseguiu gravar antes: grava agora (a mensagem ja foi para o cliente)
  if (!row) {
    console.error('Mensagem enviada, mas o registro falhou; tentando de novo:', insertError?.message);
    const { data, error } = await supabase
      .from('messages')
      .insert({ ...base, status: 'sent', external_id: externalId, sent_at: new Date().toISOString() })
      .select()
      .single();
    if (error) console.error('Nao foi possivel registrar a mensagem enviada:', error.message);
    row = data || null;
  }

  const finish = () =>
    Promise.all([
      row && externalId ? finalizeOutbound(row, externalId) : row?.id ?? null,
      touchConversation(conversation.id, preview, false, new Date(), campaignTouch(base.campaign_id, conversation), keepUnread),
      afterSend ? Promise.resolve().then(afterSend).catch((e) => console.error('Pos-envio:', e.message)) : null,
    ]);

  // Respostas de atendentes: a mensagem ja saiu, entao responde agora e fecha o registro logo em seguida
  if (deferBookkeeping) {
    finish().catch((e) => console.error('Fechamento do registro:', e.message));
    console.log(`[envio] ${label} total=${Date.now() - t0}ms canal=${sendMs}ms (registro fecha em seguida)`);
    return { id: row?.id ?? null, external_id: externalId, status: 'sent' };
  }

  const [messageId] = await finish();
  console.log(`[envio] ${label} total=${Date.now() - t0}ms canal=${sendMs}ms`);
  return { id: messageId, external_id: externalId, status: 'sent' };
}

// Envia texto e registra no banco.
//  afterSend: tarefa extra (ex.: assumir a conversa) que roda junto com o fechamento do registro.
//  keepUnread: resposta automatica nao zera o contador de nao lidas.
//  delay: tempo de "digitando..." no WhatsApp por QR Code (use 0 em respostas de atendentes).
export async function sendTextMessage({ channel, conversation, text, campaignId = null, sentBy = null, delay, afterSend = null, deferBookkeeping = false, keepUnread = false }) {
  assertFreeTextAllowed(channel, conversation);
  if (sentBy) pauseBotForHuman(conversation.id);
  return sendAndRecord({
    channel,
    conversation,
    base: {
      tenant_id: channel.tenant_id || conversation.tenant_id || DEFAULT_TENANT_ID,
      conversation_id: conversation.id,
      channel_id: channel.id,
      direction: 'out',
      type: 'text',
      body: text,
      meta_category: 'SERVICE', // texto livre: dentro da janela de 24 h
      campaign_id: campaignId,
      ...(sentBy ? { sent_by: sentBy } : {}), // atendente que enviou (so quando houver)
    },
    preview: text,
    send: () => driverFor(channel).sendText(channel, conversation.external_chat_id, text, { delay }),
    afterSend,
    deferBookkeeping,
    label: 'texto',
    keepUnread,
  });
}

// Envia um modelo (template) aprovado: unica forma de iniciar conversa ou responder fora da janela de 24 h
// no WhatsApp oficial. template = { name, language, body_text }, params = valores das variaveis {{1}}, {{2}}...
export async function sendTemplateMessage({ channel, conversation, template, params = [], campaignId = null, sentBy = null, afterSend = null }) {
  const text = renderTemplateBody(template.body_text, params);
  const category = templateCategory(template);
  if (!category) console.warn(`Modelo ${template.name} sem categoria: o envio ficara sem classificacao no consumo.`);
  return sendAndRecord({
    channel,
    conversation,
    base: {
      tenant_id: channel.tenant_id || conversation.tenant_id || DEFAULT_TENANT_ID,
      conversation_id: conversation.id,
      channel_id: channel.id,
      direction: 'out',
      type: 'template',
      body: text,
      ...(category ? { meta_category: category } : {}),
      ...(campaignId ? { campaign_id: campaignId } : {}),
      ...(sentBy ? { sent_by: sentBy } : {}),
    },
    preview: text,
    send: () =>
      driverFor(channel).sendTemplate(channel, conversation.external_chat_id, {
        name: template.name,
        language: template.language,
        params,
      }),
    afterSend,
    deferBookkeeping: false,
    label: `modelo ${template.name}`,
  });
}

// Envia imagem, video, audio ou documento: guarda no Storage, envia pela Evolution e registra.
// Guardar o arquivo, gravar o registro e enviar acontecem ao mesmo tempo.
export async function sendMediaMessage({
  channel,
  conversation,
  buffer,
  mime,
  fileName,
  caption = null,
  sentBy = null,
  campaignId = null,
  existingPath = null, // campanhas: o arquivo ja esta no Storage, nao guarda uma copia por contato
  afterSend = null,
}) {
  assertFreeTextAllowed(channel, conversation);
  if (sentBy) pauseBotForHuman(conversation.id);
  const t0 = Date.now();
  const kind = kindFromMime(mime);
  const name = fileName || defaultName(kind, mime);
  const path = existingPath || mediaPath(channel.id, conversation.id, name);
  const text = kind === 'audio' ? null : caption || null; // audio nao tem legenda

  const base = {
    tenant_id: channel.tenant_id || conversation.tenant_id || DEFAULT_TENANT_ID,
    conversation_id: conversation.id,
    channel_id: channel.id,
    direction: 'out',
    type: kind,
    body: text,
    meta_category: 'SERVICE', // midia livre: dentro da janela de 24 h
    media_path: path,
    media_mime: mime,
    media_name: name,
    media_size: buffer.length,
    ...(campaignId ? { campaign_id: campaignId } : {}),
    ...(sentBy ? { sent_by: sentBy } : {}),
  };

  const insertP = supabase.from('messages').insert({ ...base, status: 'queued' }).select().single();
  const driver = driverFor(channel);
  const uploadP = existingPath ? Promise.resolve() : uploadMedia(path, buffer, mime);
  const sendP = (async () => {
    // Instagram: a Meta baixa o arquivo de um link, entao ele precisa estar no Storage antes do envio
    let mediaUrl = null;
    if (driver.needsMediaUrl) {
      await uploadP;
      mediaUrl = await signedMediaUrl(path, 600);
    }
    const s = Date.now();
    const r = await driver.sendMedia(channel, conversation.external_chat_id, {
      kind,
      mime,
      fileName: name,
      caption: text,
      buffer,
      mediaUrl,
    });
    r.ms = Date.now() - s;
    return r;
  })();
  const [ins, upl, snd] = await Promise.allSettled([insertP, uploadP, sendP]);

  const insertError = ins.status === 'rejected' ? ins.reason : ins.value.error;
  let row = insertError ? null : ins.value.data;
  const uploadFailed = upl.status === 'rejected';

  if (snd.status === 'rejected') {
    if (row) {
      await supabase
        .from('messages')
        .update({ status: 'failed', error: String(snd.reason.message).slice(0, 500) })
        .eq('id', row.id);
    }
    throw snd.reason;
  }

  const { externalId, ms: evolutionMs } = snd.value;

  if (uploadFailed) console.error('Midia enviada, mas nao foi guardada no Storage:', upl.reason?.message);
  if (!row) {
    console.error('Midia enviada, mas o registro falhou; tentando de novo:', insertError?.message);
    const { data, error } = await supabase
      .from('messages')
      .insert({
        ...base,
        ...(uploadFailed ? { media_path: null } : {}),
        status: 'sent',
        external_id: externalId,
        sent_at: new Date().toISOString(),
      })
      .select()
      .single();
    if (error) console.error('Nao foi possivel registrar a midia enviada:', error.message);
    row = data || null;
  } else if (uploadFailed) {
    await supabase.from('messages').update({ media_path: null }).eq('id', row.id);
    row.media_path = null;
  }

  const [messageId] = await Promise.all([
    row && externalId ? finalizeOutbound(row, externalId) : row?.id ?? null,
    touchConversation(conversation.id, previewFor(kind, text, name), false, new Date(), campaignTouch(campaignId, conversation)),
    afterSend ? Promise.resolve().then(afterSend).catch((e) => console.error('Pos-envio:', e.message)) : null,
  ]);
  console.log(`[envio] midia(${kind}) total=${Date.now() - t0}ms canal=${evolutionMs}ms`);
  return { id: messageId, external_id: externalId, status: 'sent' };
}

// ---------- descadastro ----------

const OPT_OUT_WORDS = ['sair', 'parar', 'stop', 'cancelar', 'descadastrar', 'remover', 'nao quero receber'];

// True se a mensagem inteira for um pedido de saida (ex: "SAIR", "Parar!", "não quero receber")
export function isOptOut(text) {
  const t = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z ]/g, '')
    .trim();
  return OPT_OUT_WORDS.includes(t);
}
