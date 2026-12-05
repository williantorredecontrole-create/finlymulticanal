import { supabase } from '../db.js';
import { getOrCreateContact, getOrCreateConversation, isOptOut, saveMessage, sendTextMessage } from './messaging.js';
import { fetchInboundMedia } from './media.js';
import { routeCampaignReply } from './routing.js';
import { runAutomation } from './automation.js';
import { prettyName } from './names.js';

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
  let contact = await getOrCreateContact({ phone: m.phone, instagramId: m.instagramId, name: m.fromMe ? null : m.pushName });
  if (contact && m.enrichContact && !m.fromMe && !contact.instagram_username) {
    contact = await enrichInstagramContact(contact, m.enrichContact);
  }
  const conversation = await getOrCreateConversation(channel.id, m.jid, contact?.id || null);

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

  // Chatbot de triagem / agente de IA: em segundo plano, sem travar o webhook.
  // So texto do cliente (midia sem legenda nao aciona o robo).
  const text = m.media ? '' : String(m.caption || m.body || '').trim();
  if (!m.fromMe && !optOut && text) {
    runAutomation({ channel, conversation, contact, text }).catch((e) => console.error('Automation:', e.message));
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
