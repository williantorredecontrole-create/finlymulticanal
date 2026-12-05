import express, { Router } from 'express';
import { supabase } from '../db.js';
import * as messaging from '../services/messaging.js';
import { windowMsFor } from '../drivers/index.js';
import { MAX_BYTES, downloadMedia } from '../services/media.js';
import { requireAdmin, createAgent, invalidateAgent } from '../services/auth.js';
import { routeToTeam } from '../services/routing.js';
import { canonicalPhone as toBrPhone } from '../services/phone.js';

const { getOrCreateConversation, resolveJid, sendMediaMessage, sendTemplateMessage, sendTextMessage } = messaging;

// Import por namespace: se canonicalPhone nao existir em messaging.js, usa normalizePhone sem derrubar o servidor.
const canonicalPhone = toBrPhone;

// Canais em que o atendente pode iniciar a conversa
const START_DRIVERS = ['evolution_baileys', 'meta_cloud'];

// Montado dentro de /api (ja autenticado: req.agent existe).
const router = Router();

const fail = (res, e, code) =>
  res.status(code || e.status || 500).json({ error: e.message || String(e), ...(e.code && typeof e.code === 'string' ? { code: e.code } : {}) });
const bad = (res, msg) => res.status(400).json({ error: msg });

const platformOf = (channel) => {
  if (channel?.driver === 'telegram') return 'telegram';
  if (channel?.driver === 'instagram') return 'instagram';
  return 'whatsapp';
};
const withPlatform = (c) => ({ ...c, platform: platformOf(c.channel) });

// So bloqueia quando o registro do canal diz explicitamente que esta fora do ar
function isConnected(channel) {
  if (channel.active === false) return false;
  if (!channel.status) return true;
  return ['connected', 'open', 'active'].includes(String(channel.status).toLowerCase());
}

// Celular brasileiro pode estar gravado com ou sem o nono digito
function phoneVariants(phone) {
  const out = [phone];
  if (/^55\d{2}9[6-9]\d{7}$/.test(phone)) out.push(phone.slice(0, 4) + phone.slice(5));
  else if (/^55\d{2}[6-9]\d{7}$/.test(phone)) out.push(`${phone.slice(0, 4)}9${phone.slice(4)}`);
  return out;
}

const CONV_FIELDS =
  'id,status,unread_count,last_message_at,last_message_preview,assigned_to,channel_id,external_chat_id,' +
  'team_id,last_inbound_at,awaiting_reply,bot_paused,contact:contacts(name,phone,instagram_username),channel:channels(id,name,type,driver),assignee:agents(id,name),team:teams(id,name)';

router.get('/me', (req, res) => res.json({ agent: req.agent }));

// ---------- conversas ----------

async function contactIdsMatching(q, tenantId) {
  const digits = q.replace(/\D/g, '');
  const parts = [`name.ilike.%${q}%`];
  if (digits.length >= 3) parts.push(`phone.ilike.%${digits}%`);
  const handle = q.replace(/^@+/, '');
  if (handle) parts.push(`instagram_username.ilike.%${handle}%`);
  const { data, error } = await supabase.from('contacts').select('id').eq('tenant_id', tenantId).or(parts.join(',')).limit(200);
  if (error) throw error;
  return data.map((c) => c.id);
}

async function myTeamIds(agentId) {
  if (!agentId) return [];
  const { data } = await supabase.from('team_members').select('team_id').eq('agent_id', agentId);
  return (data || []).map((r) => r.team_id);
}

async function unreadConversations(tenantId) {
  const { count } = await supabase
    .from('conversations')
    .select('id', { count: 'exact', head: true })
    .eq('tenant_id', tenantId)
    .eq('status', 'open')
    .eq('awaiting_reply', false)
    .gt('unread_count', 0);
  return count || 0;
}

// filter: all (abertas) | mine | unassigned | unread | closed      q: busca por nome/telefone
router.get('/inbox/conversations', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const filter = String(req.query.filter || 'all');
    const q = String(req.query.q || '').replace(/[%,()*\\:]/g, ' ').trim().slice(0, 40);
    const unread = await unreadConversations(tenantId);

    let query = supabase
      .from('conversations')
      .select(CONV_FIELDS)
      .eq('tenant_id', tenantId)
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .limit(100);

    if (filter === 'waiting') {
      // Disparos ainda sem resposta: so o administrador consulta (ficam fora do atendimento)
      if (req.agent.role !== 'admin') return res.json({ items: [], unread_conversations: unread });
      query = query.eq('awaiting_reply', true);
    } else {
      query = (filter === 'closed' ? query.eq('status', 'closed') : query.eq('status', 'open')).eq('awaiting_reply', false);
    }
    if (filter === 'mine') {
      if (!req.agent.id) return res.json({ items: [], unread_conversations: unread });
      query = query.eq('assigned_to', req.agent.id);
    }
    if (filter === 'unassigned') query = query.is('assigned_to', null);
    if (filter === 'unread') query = query.gt('unread_count', 0);

    // team: all | mine (minhas equipes) | none (sem equipe) | id de uma equipe
    const team = String(req.query.team || 'all');
    if (team === 'none') query = query.is('team_id', null);
    else if (team === 'mine') {
      const ids = await myTeamIds(req.agent.id);
      if (!ids.length) return res.json({ items: [], unread_conversations: unread });
      query = query.in('team_id', ids);
    } else if (team !== 'all' && /^[\w-]{1,64}$/.test(team)) query = query.eq('team_id', team);

    if (q) {
      const ids = await contactIdsMatching(q, tenantId);
      if (!ids.length) return res.json({ items: [], unread_conversations: unread });
      query = query.in('contact_id', ids);
    }

    const { data, error } = await query;
    if (error) throw error;
    res.json({ items: data.map(withPlatform), unread_conversations: unread });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- iniciar conversa ativa ----------

// Dados do modal "Nova conversa": numeros de WhatsApp conectados e modelos aprovados
router.get('/inbox/start-options', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data: channels, error } = await supabase.from('channels').select('*').eq('tenant_id', tenantId).in('driver', START_DRIVERS).order('created_at');
    if (error) throw error;
    const usable = (channels || []).filter(isConnected);
    const metaIds = usable.filter((c) => c.driver === 'meta_cloud').map((c) => c.id);
    let templates = [];
    if (metaIds.length) {
      const { data, error: e2 } = await supabase
        .from('message_templates')
        .select('id,channel_id,name,language,body_text,params_count,status,supported')
        .in('channel_id', metaIds)
        .eq('tenant_id', tenantId)
        .eq('status', 'APPROVED')
        .order('name');
      if (e2) throw e2;
      templates = (data || []).filter((t) => t.supported);
    }
    // Nunca devolve o registro inteiro do canal (pode conter tokens)
    res.json({ channels: usable.map(({ id, name, driver }) => ({ id, name, driver })), templates });
  } catch (e) {
    fail(res, e);
  }
});

// { channel_id, phone, name?, text?, template_id?, template_params? }
router.post('/inbox/conversations/start', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const b = req.body || {};
    const text = String(b.text || '').trim();
    const name = String(b.name || '').trim().slice(0, 100);
    const templateId = b.template_id || null;
    if (!b.channel_id) return bad(res, 'escolha o numero de WhatsApp');
    if (text.length > 4000) return bad(res, 'mensagem muito longa (maximo 4000 caracteres)');

    const { data: channel, error: eCh } = await supabase.from('channels').select('*').eq('id', b.channel_id).eq('tenant_id', tenantId).maybeSingle();
    if (eCh) throw eCh;
    if (!channel) return res.status(404).json({ error: 'canal nao encontrado' });
    if (!START_DRIVERS.includes(channel.driver)) return bad(res, 'este canal nao permite iniciar conversa (use um numero de WhatsApp)');
    if (!isConnected(channel)) return bad(res, 'o canal escolhido nao esta conectado');

    const phone = String((await canonicalPhone(b.phone)) || '').replace(/\D/g, '');
    if (phone.length < 12 || phone.length > 15) return bad(res, 'telefone invalido (informe DDI + DDD + numero)');

    // Procura antes de criar qualquer coisa: se a validacao falhar, nada fica gravado
    const { data: matches, error: eFind } = await supabase
      .from('contacts')
      .select('*')
      .eq('tenant_id', tenantId)
      .in('phone', phoneVariants(phone));
    if (eFind) throw eFind;
    let contact = (matches || []).find((c) => c.phone === phone) || matches?.[0] || null;

    let existing = null;
    if (contact) {
      const { data, error } = await supabase
        .from('conversations')
        .select('*')
        .eq('tenant_id', tenantId)
        .eq('channel_id', channel.id)
        .eq('contact_id', contact.id)
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      existing = data;
    }

    let template = null;
    let values = [];
    let jid = `${contact?.phone || phone}@s.whatsapp.net`;

    if (channel.driver === 'meta_cloud') {
      const windowMs = windowMsFor(channel);
      const last = existing?.last_inbound_at ? new Date(existing.last_inbound_at).getTime() : 0;
      const windowOpen = !!last && !!windowMs && last + windowMs > Date.now();
      if (templateId) {
        const { data: t, error } = await supabase
          .from('message_templates')
          .select('*')
          .eq('id', templateId)
          .eq('tenant_id', tenantId)
          .eq('channel_id', channel.id)
          .maybeSingle();
        if (error) throw error;
        if (!t || t.status !== 'APPROVED' || !t.supported) return bad(res, 'modelo nao encontrado ou nao aprovado');
        values = Array.isArray(b.template_params) ? b.template_params.map((p) => String(p ?? '').trim()) : [];
        if (values.length !== t.params_count || values.some((v) => !v)) {
          return bad(res, `preencha as ${t.params_count} variavel(is) do modelo`);
        }
        template = t;
      } else if (!windowOpen) {
        return bad(res, 'no WhatsApp oficial e preciso escolher um modelo aprovado (fora da janela de 24 h)');
      } else if (!text) {
        return bad(res, 'escreva a mensagem');
      }
    } else {
      if (!text) return bad(res, 'escreva a mensagem');
      // Confirma que o numero tem WhatsApp e obtem o endereco real
      if (!existing) {
        jid = await resolveJid(channel, phone);
        if (!jid) return bad(res, 'este numero nao tem WhatsApp');
      }
    }

    if (!contact) {
      const { data, error } = await supabase
        .from('contacts')
        .insert({ tenant_id: tenantId, jid: `${phone}@s.whatsapp.net`, phone, name: name || null })
        .select('*')
        .single();
      if (error) throw error;
      contact = data;
    } else if (name && !contact.name) {
      const { error } = await supabase.from('contacts').update({ name }).eq('id', contact.id).eq('tenant_id', tenantId);
      if (error) throw error;
    }

    const conversation = existing || (await getOrCreateConversation(channel.id, jid, contact.id, tenantId));

    if (template) {
      await sendTemplateMessage({ channel, conversation, template, params: values, sentBy: req.agent.id });
    } else {
      await sendTextMessage({ channel, conversation, text, sentBy: req.agent.id, delay: 0 });
    }

    // Depois do envio: reabre e tira de "aguardando resposta". Nao toma a conversa de outro atendente.
    const patch = { status: 'open', closed_at: null, awaiting_reply: false };
    if (!conversation.assigned_to && req.agent.id) patch.assigned_to = req.agent.id;
    if (!conversation.team_id) patch.team_id = req.agent.team_id || null;
    const { error: eUp } = await supabase.from('conversations').update(patch).eq('id', conversation.id).eq('tenant_id', tenantId);
    if (eUp) throw eUp;

    res.json({ ok: true, conversation_id: conversation.id });
  } catch (e) {
    fail(res, e);
  }
});

async function getConversation(id, tenantId) {
  const { data, error } = await supabase.from('conversations').select(CONV_FIELDS).eq('id', id).eq('tenant_id', tenantId).maybeSingle();
  if (error) throw error;
  return data;
}

router.get('/inbox/conversations/:id', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const conversation = await getConversation(req.params.id, tenantId);
    if (!conversation) return res.status(404).json({ error: 'conversa nao encontrada' });

    const { data, error } = await supabase
      .from('messages')
      .select(
        'id,direction,type,body,status,error,created_at,campaign_id,media_path,media_mime,media_name,media_size,sender:agents(name)'
      )
      .eq('conversation_id', conversation.id)
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw error;

    const messages = data.reverse().map(({ media_path, ...m }) => ({ ...m, has_media: !!media_path }));
    // WhatsApp oficial e Instagram: resposta livre so ate 24 h depois da ultima mensagem do cliente
    let window = { required: false, open: true, expires_at: null };
    const windowMs = windowMsFor(conversation.channel);
    if (windowMs) {
      const last = conversation.last_inbound_at ? new Date(conversation.last_inbound_at).getTime() : 0;
      const expires = last ? last + windowMs : 0;
      window = {
        required: true,
        open: !!last && expires > Date.now(),
        expires_at: expires ? new Date(expires).toISOString() : null,
        platform: conversation.channel.driver === 'instagram' ? 'instagram' : 'whatsapp',
      };
    }
    res.json({ conversation: withPlatform(conversation), messages, window });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/inbox/conversations/:id/read', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { error } = await supabase.from('conversations').update({ unread_count: 0 }).eq('id', req.params.id).eq('tenant_id', tenantId);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/inbox/conversations/:id/reply', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const t0 = Date.now();
    const text = String(req.body?.text || '').trim();
    if (!text) return bad(res, 'escreva a mensagem');
    if (text.length > 4000) return bad(res, 'mensagem muito longa (maximo 4000 caracteres)');

    // conversa e canal em uma consulta so
    const { data: found, error } = await supabase
      .from('conversations')
      .select('*, channel:channels(*)')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw error;
    if (!found) return res.status(404).json({ error: 'conversa nao encontrada' });
    const { channel, ...conversation } = found;
    if (!channel) throw new Error('canal da conversa nao encontrado');

    // Quem responde primeiro assume a conversa (junto com o envio, sem esperar mais uma consulta)
    const claim = !conversation.assigned_to && req.agent.id;
    const message = await sendTextMessage({
      channel,
      conversation,
      text,
      sentBy: req.agent.id,
      delay: 0, // atendente ja digitou: sem "digitando..." artificial
      deferBookkeeping: true,
      afterSend: claim ? () => supabase.from('conversations').update({ assigned_to: req.agent.id }).eq('id', conversation.id).eq('tenant_id', tenantId) : null,
    });
    res.set('Server-Timing', `total;dur=${Date.now() - t0}`);
    res.json({ ok: true, message });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- midia ----------

const decode = (v) => {
  try {
    return decodeURIComponent(String(v || ''));
  } catch {
    return String(v || '');
  }
};

// Envio de arquivo: corpo = bytes do arquivo. Dados vao em cabecalhos:
// X-File-Type (tipo real), X-File-Name e X-Caption (codificados com encodeURIComponent).
const rawBody = express.raw({ type: () => true, limit: MAX_BYTES + 1024 });

router.post('/inbox/conversations/:id/media', rawBody, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const buffer = req.body;
    if (!Buffer.isBuffer(buffer) || !buffer.length) return bad(res, 'arquivo vazio');
    if (buffer.length > MAX_BYTES) return res.status(413).json({ error: 'arquivo muito grande (maximo 20 MB)' });

    const mime =
      decode(req.get('x-file-type')).split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const fileName = decode(req.get('x-file-name')).trim().slice(0, 120) || null;
    const caption = decode(req.get('x-caption')).trim().slice(0, 1000) || null;

    const { data: found, error } = await supabase
      .from('conversations')
      .select('*, channel:channels(*)')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw error;
    if (!found) return res.status(404).json({ error: 'conversa nao encontrada' });
    const { channel, ...conversation } = found;
    if (!channel) throw new Error('canal da conversa nao encontrado');

    const claim = !conversation.assigned_to && req.agent.id;
    const message = await sendMediaMessage({
      channel,
      conversation,
      buffer,
      mime,
      fileName,
      caption,
      sentBy: req.agent.id,
      afterSend: claim ? () => supabase.from('conversations').update({ assigned_to: req.agent.id }).eq('id', conversation.id).eq('tenant_id', tenantId) : null,
    });
    res.json({ ok: true, message });
  } catch (e) {
    fail(res, e);
  }
});

// Entrega o arquivo ao atendente logado. Tipos que o navegador executa viram download.
const INLINE_OK = /^(image\/(jpeg|png|gif|webp)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf)$/;

router.get('/media/:id', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data: m, error } = await supabase
      .from('messages')
      .select('media_path,media_mime,media_name')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw error;
    if (!m?.media_path) return res.status(404).json({ error: 'midia nao encontrada' });

    const buffer = await downloadMedia(m.media_path);
    const mime = m.media_mime || 'application/octet-stream';
    const inline = INLINE_OK.test(mime);
    res.set({
      'Content-Type': inline ? mime : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(m.media_name || 'arquivo')}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
    });
    res.send(buffer);
  } catch (e) {
    fail(res, e);
  }
});

// Envia um modelo aprovado (WhatsApp oficial): unica forma de falar com o cliente fora da janela de 24 h.
// { name, language, params: ["valor da variavel 1", ...] }
router.post('/inbox/conversations/:id/template', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { name, language, params } = req.body || {};
    if (!name || !language) return bad(res, 'escolha o modelo');

    const { data: found, error } = await supabase
      .from('conversations')
      .select('*, channel:channels(*)')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw error;
    if (!found) return res.status(404).json({ error: 'conversa nao encontrada' });
    const { channel, ...conversation } = found;
    if (channel?.driver !== 'meta_cloud') return bad(res, 'modelos so existem no WhatsApp oficial (Meta)');

    const { data: tpl } = await supabase
      .from('message_templates')
      .select('*')
      .eq('channel_id', channel.id)
      .eq('tenant_id', tenantId)
      .eq('name', name)
      .eq('language', language)
      .maybeSingle();
    if (!tpl || tpl.status !== 'APPROVED' || !tpl.supported) return bad(res, 'modelo nao encontrado ou nao aprovado');

    const values = Array.isArray(params) ? params.map((p) => String(p ?? '').trim()) : [];
    if (values.length !== tpl.params_count || values.some((v) => !v)) {
      return bad(res, `preencha as ${tpl.params_count} variavel(is) do modelo`);
    }

    const claim = !conversation.assigned_to && req.agent.id;
    const message = await sendTemplateMessage({
      channel,
      conversation,
      template: tpl,
      params: values,
      sentBy: req.agent.id,
      afterSend: claim ? () => supabase.from('conversations').update({ assigned_to: req.agent.id }).eq('id', conversation.id).eq('tenant_id', tenantId) : null,
    });
    res.json({ ok: true, message });
  } catch (e) {
    fail(res, e);
  }
});

// { agent_id: "uuid" } atribui; { agent_id: null } deixa sem atendente
router.post('/inbox/conversations/:id/assign', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const agentId = req.body?.agent_id || null;
    if (agentId) {
      const { data: target } = await supabase.from('agents').select('id,active').eq('id', agentId).eq('tenant_id', tenantId).maybeSingle();
      if (!target || !target.active) return bad(res, 'atendente invalido ou inativo');
    }
    const { error } = await supabase.from('conversations').update({ assigned_to: agentId }).eq('id', req.params.id).eq('tenant_id', tenantId);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// { team_id: "uuid" } envia para a equipe; { team_id: null } tira da equipe
router.post('/inbox/conversations/:id/team', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const teamId = req.body?.team_id || null;
    const { data: conv, error } = await supabase
      .from('conversations')
      .select('id,assigned_to,team_id')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw error;
    if (!conv) return res.status(404).json({ error: 'conversa nao encontrada' });

    if (!teamId) {
      const { error: e2 } = await supabase.from('conversations').update({ team_id: null }).eq('id', conv.id).eq('tenant_id', tenantId);
      if (e2) throw e2;
      return res.json({ ok: true, assigned_to: conv.assigned_to });
    }
    // A equipe de destino precisa ser do mesmo tenant
    const { data: team, error: eTeam } = await supabase.from('teams').select('id').eq('id', teamId).eq('tenant_id', tenantId).maybeSingle();
    if (eTeam) throw eTeam;
    if (!team) return bad(res, 'equipe nao encontrada');
    const r = await routeToTeam(conv, teamId);
    if (!r) return bad(res, 'equipe nao encontrada');
    res.json({ ok: true, assigned_to: r.assignedTo });
  } catch (e) {
    fail(res, e);
  }
});

// { status: "open" | "closed" }
router.post('/inbox/conversations/:id/status', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const status = req.body?.status;
    if (!['open', 'closed'].includes(status)) return bad(res, 'status invalido');
    const patch =
      status === 'closed'
        ? { status, closed_at: new Date().toISOString(), unread_count: 0 }
        : { status, closed_at: null };
    const { data, error } = await supabase.from('conversations').update(patch).eq('id', req.params.id).eq('tenant_id', tenantId).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'conversa nao encontrada' });
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- equipe ----------

router.get('/agents', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const admin = req.agent.role === 'admin';
    let q = supabase
      .from('agents')
      .select(admin ? 'id,name,email,role,active,created_at' : 'id,name,role,active')
      .eq('tenant_id', tenantId)
      .order('name');
    if (!admin) q = q.eq('active', true);
    const { data, error } = await q;
    if (error) throw error;
    res.json(data);
  } catch (e) {
    fail(res, e);
  }
});

router.post('/agents', requireAdmin, async (req, res) => {
  try {
    const agent = await createAgent({ ...(req.body || {}), tenant_id: req.agent.tenant_id });
    res.json({ ok: true, agent });
  } catch (e) {
    fail(res, e);
  }
});

// { name?, role?, active?, password? }
router.post('/agents/:id/update', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { name, role, active, password } = req.body || {};
    const { data: target, error } = await supabase
      .from('agents')
      .select('id,role,active')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw error;
    if (!target) return res.status(404).json({ error: 'atendente nao encontrado' });

    const patch = {};
    if (name !== undefined) {
      const n = String(name).trim().slice(0, 80);
      if (n.length < 2) return bad(res, 'nome muito curto');
      patch.name = n;
    }
    if (role !== undefined) {
      if (!['admin', 'agent'].includes(role)) return bad(res, 'perfil invalido');
      patch.role = role;
    }
    if (active !== undefined) patch.active = !!active;

    const losesAdmin =
      target.role === 'admin' && target.active && (patch.active === false || (patch.role && patch.role !== 'admin'));
    if (losesAdmin) {
      if (target.id === req.agent.id) return bad(res, 'voce nao pode remover o seu proprio acesso de administrador');
      const { count } = await supabase
        .from('agents')
        .select('id', { count: 'exact', head: true })
        .eq('tenant_id', tenantId)
        .eq('role', 'admin')
        .eq('active', true)
        .neq('id', target.id);
      if (!count) return bad(res, 'precisa existir pelo menos um administrador ativo');
    }

    if (password !== undefined) {
      if (String(password).length < 8) return bad(res, 'a senha precisa ter pelo menos 8 caracteres');
      const { error: e2 } = await supabase.auth.admin.updateUserById(target.id, { password: String(password) });
      if (e2) throw e2;
    }
    if (Object.keys(patch).length) {
      const { error: e3 } = await supabase.from('agents').update(patch).eq('id', target.id).eq('tenant_id', tenantId);
      if (e3) throw e3;
    }
    invalidateAgent(target.id);
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
