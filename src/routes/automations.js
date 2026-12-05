import { Router } from 'express';
import { supabase } from '../db.js';
import { requireAdmin } from '../services/auth.js';
import { encryptSecret } from '../services/secrets.js';
import { generateReply } from '../services/automation.js';

const router = Router();

const PROVIDERS = ['openai', 'gemini', 'groq'];
const MODES = ['menu', 'ai', 'hybrid'];
const DEFAULT_MODELS = { openai: 'gpt-4o-mini', gemini: 'gemini-2.0-flash', groq: 'llama-3.3-70b-versatile' };

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const fail = (res, e) => res.status(e.status || 500).json({ error: e.message || String(e) });

function publicBot(row) {
  const { ai_api_key_enc, ...rest } = row;
  return { ...rest, api_key_set: !!ai_api_key_enc };
}

function cleanMenu(value) {
  if (!Array.isArray(value)) throw bad('menu_options deve ser uma lista');
  return value.map((o, i) => {
    const key = String(o?.key ?? i + 1).trim();
    const label = String(o?.label ?? '').trim();
    if (!key || !label) throw bad(`menu_options[${i}]: informe key e label`);
    const out = { key, label };
    if (o.team_id) out.team_id = String(o.team_id);
    if (o.reply) out.reply = String(o.reply);
    if (o.use_ai === true) out.use_ai = true;
    return out;
  });
}

function buildFields(body, { creating }) {
  const b = body || {};
  const f = {};

  if (b.name !== undefined) {
    const name = String(b.name).trim();
    if (!name) throw bad('informe o nome');
    f.name = name;
  } else if (creating) {
    throw bad('informe o nome');
  }

  if (b.active !== undefined) f.active = !!b.active;
  if (b.channel_id !== undefined) f.channel_id = b.channel_id || null;
  if (b.mode !== undefined) {
    if (!MODES.includes(b.mode)) throw bad(`mode deve ser: ${MODES.join(', ')}`);
    f.mode = b.mode;
  }
  if (b.welcome_message !== undefined) f.welcome_message = b.welcome_message ? String(b.welcome_message) : null;
  if (b.menu_options !== undefined) f.menu_options = cleanMenu(b.menu_options);

  if (b.ai_provider !== undefined) {
    if (!PROVIDERS.includes(b.ai_provider)) throw bad(`ai_provider deve ser: ${PROVIDERS.join(', ')}`);
    f.ai_provider = b.ai_provider;
  }
  if (b.ai_model !== undefined && String(b.ai_model).trim()) f.ai_model = String(b.ai_model).trim();
  if (creating && f.ai_provider && !f.ai_model) f.ai_model = DEFAULT_MODELS[f.ai_provider];

  if (b.system_prompt !== undefined) f.system_prompt = b.system_prompt ? String(b.system_prompt) : null;
  if (b.handoff_keywords !== undefined) {
    if (!Array.isArray(b.handoff_keywords)) throw bad('handoff_keywords deve ser uma lista');
    f.handoff_keywords = b.handoff_keywords.map((k) => String(k).trim()).filter(Boolean);
  }
  if (b.handoff_team_id !== undefined) f.handoff_team_id = b.handoff_team_id || null;
  if (b.max_turns !== undefined) {
    const n = Number(b.max_turns);
    if (!Number.isInteger(n) || n < 1 || n > 100) throw bad('max_turns deve ser um inteiro entre 1 e 100');
    f.max_turns = n;
  }

  if (typeof b.ai_api_key === 'string' && b.ai_api_key.trim()) f.ai_api_key_enc = encryptSecret(b.ai_api_key.trim());
  else if (b.clear_api_key === true) f.ai_api_key_enc = null;

  return f;
}

// Garante que canal e equipes referenciados (inclusive os das opcoes do menu) sao da mesma empresa
async function assertOwnership(fields, tenantId) {
  const check = async (table, id, message) => {
    const { data, error } = await supabase.from(table).select('id').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw error;
    if (!data) throw bad(message);
  };
  if (fields.channel_id) await check('channels', fields.channel_id, 'channel_id inválido');
  if (fields.handoff_team_id) await check('teams', fields.handoff_team_id, 'handoff_team_id inválido');
  const menuTeams = new Set((fields.menu_options || []).map((o) => o.team_id).filter(Boolean));
  for (const id of menuTeams) await check('teams', id, 'menu_options: team_id inválido');
}

router.get('/automations', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data, error } = await supabase.from('ai_bots').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
    if (error) throw error;
    res.json((data || []).map(publicBot));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/automations', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const fields = buildFields(req.body, { creating: true });
    await assertOwnership(fields, tenantId);
    const { data, error } = await supabase.from('ai_bots').insert({ ...fields, tenant_id: tenantId }).select().single();
    if (error) throw error;
    res.json({ ok: true, bot: publicBot(data) });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/automations/:id/update', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const fields = buildFields(req.body, { creating: false });
    if (!Object.keys(fields).length) throw bad('nada para atualizar');
    await assertOwnership(fields, tenantId);
    const { data, error } = await supabase
      .from('ai_bots')
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .select()
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'automação não encontrada' });
    res.json({ ok: true, bot: publicBot(data) });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/automations/:id/delete', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { error } = await supabase.from('ai_bots').delete().eq('id', req.params.id).eq('tenant_id', tenantId);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/automations/:id/test', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const message = String(req.body?.message || '').trim();
    if (!message) throw bad('informe message');

    const { data: bot, error } = await supabase.from('ai_bots').select('*').eq('id', req.params.id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw error;
    if (!bot) return res.status(404).json({ error: 'automação não encontrada' });

    const history = Array.isArray(req.body?.history)
      ? req.body.history
          .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && String(t.content || '').trim())
          .slice(-12)
          .map((t) => ({ role: t.role, content: String(t.content) }))
      : [];
    const turns = [...history, { role: 'user', content: message }];

    const { text, transfer } = await generateReply(bot, turns);
    res.json({ ok: true, reply: text, transfer });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/inbox/conversations/:id/bot', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    if (typeof req.body?.paused !== 'boolean') throw bad('informe paused (true ou false)');
    const paused = req.body.paused;
    const patch = paused
      ? { bot_paused: true }
      : { bot_paused: false, bot_state: {}, ...(req.body.unassign === false ? {} : { assigned_to: null }) };

    const { data, error } = await supabase
      .from('conversations')
      .update(patch)
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .select('id,bot_paused,assigned_to')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'conversa não encontrada' });
    res.json({ ok: true, ...data });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
