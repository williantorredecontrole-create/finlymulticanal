import { Router } from 'express';
import { supabase } from '../db.js';
import {
  normalizePhone,
  getOrCreateContact,
  getOrCreateConversation,
  resolveJid,
  sendTextMessage,
} from '../services/messaging.js';
import campaignsRouter from './campaigns.js';
import inboxRouter from './inbox.js';
import teamsRouter from './teams.js';
import channelsRouter from './channels.js';
import automationsRoutes from './automations.js';
import settingsRoutes from './settings.js';
import crmRouter from './crm.js';
import { authenticate, requireAdmin, requireActiveSubscription } from '../services/auth.js';

const router = Router();

// Protecao: so com login (Authorization: Bearer <token da sessao>)
// authenticate preenche req.agent (com tenant_id) e req.tenant (plano, status e limites)
router.use(authenticate);

// Assinatura: com o plano vencido/cancelado, as rotas de operacao respondem 402 { error: 'subscription_expired', tenant }.
// /auth/* e /billing/* sao liberadas dentro do proprio middleware (o cliente precisa regularizar o pagamento).
// Quando criar o router de cobranca, monte-o aqui, ex.: router.use('/billing', billingRouter);
router.use(requireActiveSubscription);

// Tenant (empresa) do usuario logado: todo acesso ao banco abaixo e filtrado por ele
const tenantOf = (req) => req.agent.tenant_id;

async function pickChannel(tenantId, channelId) {
  let q = supabase.from('channels').select('*').eq('tenant_id', tenantId).eq('driver', 'evolution_baileys');
  if (channelId) q = q.eq('id', channelId);
  const { data, error } = await q.order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}

const fail = (res, e) => res.status(500).json({ error: e.message || String(e) });

router.get('/conversations', async (req, res) => {
  const { data, error } = await supabase
    .from('conversations')
    .select('*, contact:contacts(name,phone), channel:channels(name,type)')
    .eq('tenant_id', tenantOf(req))
    .order('last_message_at', { ascending: false, nullsFirst: false })
    .limit(50);
  if (error) return fail(res, error);
  res.json(data);
});

router.get('/conversations/:id/messages', async (req, res) => {
  // Confere que a conversa e desta empresa antes de listar as mensagens
  const { data: conversation, error: e1 } = await supabase
    .from('conversations')
    .select('id')
    .eq('id', req.params.id)
    .eq('tenant_id', tenantOf(req))
    .maybeSingle();
  if (e1) return fail(res, e1);
  if (!conversation) return res.status(404).json({ error: 'conversa nao encontrada' });

  const { data, error } = await supabase
    .from('messages')
    .select('id,direction,type,body,status,created_at')
    .eq('conversation_id', conversation.id)
    .order('created_at', { ascending: true })
    .limit(200);
  if (error) return fail(res, error);
  res.json(data);
});

// Enviar para um numero: { "number": "62999999999", "text": "Ola" }
router.post('/send', async (req, res) => {
  try {
    const tenantId = tenantOf(req);
    const { number, text, channel_id } = req.body || {};
    if (!number || !text) return res.status(400).json({ error: 'informe number e text' });

    const channel = await pickChannel(tenantId, channel_id);
    if (!channel) return res.status(400).json({ error: 'nenhum canal cadastrado (defina EVOLUTION_INSTANCE)' });

    const phone = normalizePhone(number);
    const jid = await resolveJid(channel, phone);
    if (!jid) return res.status(400).json({ error: 'este numero nao tem WhatsApp' });
    const contact = await getOrCreateContact({ phone, tenant_id: tenantId });
    // Trava de seguranca: nunca vincular o contato de OUTRA empresa a esta conversa
    if (contact.tenant_id && contact.tenant_id !== tenantId) {
      throw new Error('getOrCreateContact precisa filtrar/gravar por tenant_id (src/services/messaging.js)');
    }
    const conversation = await getOrCreateConversation(channel.id, jid, contact.id);
    const message = await sendTextMessage({ channel, conversation, text });
    res.json({ ok: true, message });
  } catch (e) {
    fail(res, e);
  }
});

// Responder dentro de uma conversa: { "text": "Ola" }
router.post('/conversations/:id/reply', async (req, res) => {
  try {
    const tenantId = tenantOf(req);
    const { text } = req.body || {};
    if (!text) return res.status(400).json({ error: 'informe text' });

    const { data: conversation, error } = await supabase
      .from('conversations')
      .select('*')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw error;
    if (!conversation) return res.status(404).json({ error: 'conversa nao encontrada' });

    const { data: channel, error: e2 } = await supabase
      .from('channels')
      .select('*')
      .eq('id', conversation.channel_id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (e2) throw e2;
    if (!channel) return res.status(404).json({ error: 'canal nao encontrado' });

    const message = await sendTextMessage({ channel, conversation, text });
    res.json({ ok: true, message });
  } catch (e) {
    fail(res, e);
  }
});

router.use(inboxRouter);
router.use(teamsRouter);
router.use(channelsRouter);
// Automacoes/IA: as rotas de admin se protegem sozinhas (requireAdmin por rota); a de pausar/reativar a IA serve a qualquer atendente
router.use(automationsRoutes);
// Configuracoes e consumo: requireAdmin por rota. Precisa ficar antes do router.use(requireAdmin) abaixo
router.use(settingsRoutes);
// CRM (kanban): cards para qualquer atendente; colunas com requireAdmin por rota. Antes do bloco de admin abaixo
router.use(crmRouter);
// Contatos e campanhas: somente administradores
router.use(requireAdmin, campaignsRouter);

export default router;
