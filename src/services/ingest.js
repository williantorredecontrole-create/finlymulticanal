import { supabase } from '../db.js';
import { getOrCreateContact, getOrCreateConversation, isOptOut, saveMessage, sendTextMessage } from './messaging.js';
import { fetchInboundMedia } from './media.js';
import { routeCampaignReply } from './routing.js';
import { runAutomation } from './automation.js';
import { prettyName } from './names.js';

// Resposta de campanha: ate quantas horas apos o disparo vale quando a conversa ja estava visivel
const REPLY_WINDOW_H = 72;
// Com enable_bot = false, por quantas horas apos a primeira resposta o robo continua calado
const HUMAN_HOLD_H = 24;
// Intervalo minimo entre duas mensagens de ausencia na mesma conversa
const OUT_OF_HOURS_REPEAT_H = 12;
// Mensagens mais antigas que isto (sincronizacao de historico) nao recebem resposta de ausencia
const AUTO_REPLY_MAX_AGE_MIN = 10;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const toMinutes = (hhmm) => {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

// True se o instante esta dentro do expediente, no fuso da empresa.
// Configuracao ausente ou invalida conta como "dentro", para nao disparar mensagem indevida.
export function isWithinBusinessHours(settings, at = new Date()) {
  if (!settings?.business_hours) return true;
  let parts;
  try {
    parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: settings.timezone || 'America/Sao_Paulo',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(at)
        .map((p) => [p.type, p.value])
    );
  } catch (e) {
    console.error('Fuso horario invalido:', e.message);
    return true;
  }

  const day = settings.business_hours[String(WEEKDAYS.indexOf(parts.weekday))];
  if (!day) return true;
  if (!day.active) return false;

  const start = toMinutes(day.start);
  const end = toMinutes(day.end);
  if (start === null || end === null) return true;

  const now = Number(parts.hour) * 60 + Number(parts.minute);
  if (now < start || now >= end) return false;

  const lunchStart = toMinutes(day.lunch_start);
  const lunchEnd = toMinutes(day.lunch_end);
  return !(lunchStart !== null && lunchEnd !== null && now >= lunchStart && now < lunchEnd);
}

async function sendOutOfHoursReply({ channel, conversation, timestamp, jid }) {
  if (/@g\.us$|@broadcast$/.test(String(jid))) return; // grupos e status nao recebem
  if (Date.now() - timestamp.getTime() > AUTO_REPLY_MAX_AGE_MIN * 60_000) return;

  const { data: settings, error } = await supabase
    .from('company_settings')
    .select('*')
    .eq('tenant_id', channel.tenant_id || conversation.tenant_id || '00000000-0000-0000-0000-000000000001')
    .maybeSingle();
  if (error) throw error;
  if (settings?.auto_reply_enabled !== true || isWithinBusinessHours(settings, timestamp)) return;

  // Reserva o envio em uma unica operacao: duas mensagens quase juntas geram uma so resposta
  const cutoff = new Date(Date.now() - OUT_OF_HOURS_REPEAT_H * 3600_000).toISOString();
  const claimedAt = new Date().toISOString();
  const { data: claimed, error: e2 } = await supabase
    .from('conversations')
    .update({ last_out_of_hours_at: claimedAt })
    .eq('id', conversation.id)
    .or(`last_out_of_hours_at.is.null,last_out_of_hours_at.lt.${cutoff}`)
    .select('id');
  if (e2) throw e2;
  if (!claimed?.length) return;

  try {
    await sendTextMessage({
      channel,
      conversation: { ...conversation, awaiting_reply: false, last_inbound_at: timestamp.toISOString() }, // janela aberta
      text: settings.auto_reply_message,
      keepUnread: true, // a conversa continua marcada como nao lida para a equipe
    });
  } catch (e) {
    // Nao enviou: libera para tentar de novo na proxima mensagem
    await supabase
      .from('conversations')
      .update({ last_out_of_hours_at: conversation.last_out_of_hours_at || null })
      .eq('id', conversation.id)
      .eq('last_out_of_hours_at', claimedAt);
    throw e;
  }
}

// Marca replied_at no disparo mais recente do contato e diz se o robo pode responder.
async function registerCampaignReply({ channel, conversation, contact, timestamp }) {
  const waiting = !!conversation.awaiting_reply;
  if (!contact) return { botAllowed: !waiting };
  try {
    const { data: r, error } = await supabase
      .from('campaign_recipients')
      .select('id,sent_at,replied_at,campaign:campaigns!inner(enable_bot,channel_id)')
      .eq('contact_id', contact.id)
      .eq('campaign.channel_id', channel.id)
      .in('status', ['sent', 'delivered', 'read'])
      .not('sent_at', 'is', null)
      .order('sent_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    if (!r) return { botAllowed: true }; // nao veio de campanha

    const at = timestamp.getTime();
    const sentAt = Date.parse(r.sent_at);
    if (at < sentAt - 60_000) return { botAllowed: true }; // mensagem antiga (sincronizacao de historico)
    const botEnabled = r.campaign?.enable_bot === true;

    if (r.replied_at) {
      // Continuacao da conversa iniciada pela campanha
      const holding = at - Date.parse(r.replied_at) < HUMAN_HOLD_H * 3600_000;
      return { botAllowed: botEnabled || !holding };
    }
    if (!waiting && at - sentAt > REPLY_WINDOW_H * 3600_000) return { botAllowed: true };

    const { error: e2 } = await supabase
      .from('campaign_recipients')
      .update({ replied_at: timestamp.toISOString() })
      .eq('id', r.id)
      .is('replied_at', null);
    if (e2) console.error('replied_at nao gravado:', e2.message);
    return { botAllowed: botEnabled };
  } catch (e) {
    console.error('Resposta de campanha:', e.message);
    return { botAllowed: !waiting }; // na duvida, resposta de campanha vai para um humano
  }
}

// Recebe uma mensagem JA TRADUZIDA por qualquer tipo de canal (QR Code ou API oficial) e faz o resto:
// contato, conversa, gravacao, download da midia, direcionamento de resposta de campanha e descadastro.
//
// m = { jid, phone, pushName, fromMe, externalId, type, body, preview, timestamp: Date,
//       caption, media: { tooBig, fetch: async () => ({ buffer, mime, name }) } | null,
//       instagramId?: ID do cliente no Instagram (canais Instagram nao tem telefone),
//       enrichContact?: async () => ({ name, username }) | null  (busca o perfil; so roda se faltar o @username) }

// Guarda @username e nome do Instagram no contato. Falha do perfil nunca derruba o recebimento da mensagem.
async function enrichInstagramContact(contact, fetchProfile) {
  try {
    const p = await fetchProfile();
    if (!p) return contact;
    const patch = {};
    if (p.username) patch.instagram_username = p.username;
    if (p.name && !contact.name) patch.name = prettyName(p.name);
    if (!Object.keys(patch).length) return contact;
    const { error } = await supabase.from('contacts').update(patch).eq('id', contact.id);
    if (error) throw error;
    return { ...contact, ...patch };
  } catch (e) {
    console.error('Perfil do Instagram nao atualizado:', e.message);
    return contact;
  }
}

export async function ingestMessage(channel, m) {
  let contact = await getOrCreateContact({ phone: m.phone, instagramId: m.instagramId, name: m.fromMe ? null : m.pushName, tenant_id: channel.tenant_id });
  if (contact && m.enrichContact && !m.fromMe && !contact.instagram_username) {
    contact = await enrichInstagramContact(contact, m.enrichContact);
  }
  const conversation = await getOrCreateConversation(channel.id, m.jid, contact?.id || null, channel.tenant_id);

  const saved = await saveMessage({
    channel,
    conversation,
    direction: m.fromMe ? 'out' : 'in',
    type: m.type,
    body: m.body,
    preview: m.preview,
    externalId: m.externalId,
    timestamp: m.timestamp,
  });
  if (!saved) return null; // ja existia

  // Baixa a midia em segundo plano. Se fomos nos que enviamos pelo painel, espera um pouco
  // para a mensagem do painel assumir o registro antes de baixar de novo.
  if (m.media && !m.media.tooBig) {
    setTimeout(() => {
      fetchInboundMedia({
        channel,
        messageId: saved.id,
        conversationId: conversation.id,
        type: m.type,
        fetcher: m.media.fetch,
      }).catch((e) => console.error('Midia nao baixada:', e.message));
    }, m.fromMe ? 8000 : 0);
  }

  const optOut = !m.fromMe && !m.media && !!m.caption && isOptOut(m.caption);

  // Resposta a campanha: grava replied_at e respeita o enable_bot (SAIR/PARAR nao conta como interacao)
  let botAllowed = true;
  if (!m.fromMe && !optOut) {
    ({ botAllowed } = await registerCampaignReply({ channel, conversation, contact, timestamp: m.timestamp }));
  }

  // Cliente respondeu: a conversa (oculta desde o disparo) passa a aparecer no atendimento.
  // Um simples SAIR/PARAR nao revela a conversa (nao ha o que atender).
  if (!m.fromMe && !optOut && conversation.awaiting_reply) {
    const { error } = await supabase.from('conversations').update({ awaiting_reply: false }).eq('id', conversation.id);
    if (error) console.error('Nao foi possivel revelar a conversa:', error.message);
  }

  // Cliente respondeu a uma campanha: direciona para a equipe da campanha
  if (!m.fromMe && !optOut) {
    routeCampaignReply(conversation.id).catch((e) => console.error('Direcionamento:', e.message));
  }

  // Fora do expediente: mensagem de ausencia, em segundo plano
  if (!m.fromMe && !optOut) {
    sendOutOfHoursReply({ channel, conversation, timestamp: m.timestamp, jid: m.jid }).catch((e) =>
      console.error('Resposta de ausencia:', e.message)
    );
  }

  // Chatbot de triagem / agente de IA: em segundo plano, sem travar o webhook.
  // So texto do cliente (midia sem legenda nao aciona o robo).
  const text = m.media ? '' : String(m.caption || m.body || '').trim();
  // Campanha com enable_bot = false: nao aciona o robo, segue so o direcionamento para a equipe.
  if (!m.fromMe && !optOut && text && botAllowed) {
    runAutomation({ channel, conversation: { ...conversation, awaiting_reply: false }, contact, text }).catch((e) => console.error('Automation:', e.message));
  }

  // Descadastro automatico: o contato responde SAIR / PARAR
  if (optOut && contact) {
    await supabase.from('contacts').update({ opted_out: true }).eq('id', contact.id);
    try {
      await sendTextMessage({
        channel,
        conversation: { ...conversation, last_inbound_at: m.timestamp.toISOString() }, // acabou de escrever: janela aberta
        text: 'Pronto! Você não receberá mensagens nossas.',
      });
    } catch (e) {
      console.error('Falha ao confirmar descadastro:', e.message);
    }
  }
  return { saved, conversation, contact };
}
