import { supabase } from '../db.js';
import { isOptOut, sendTextMessage } from './messaging.js';
import { routeToTeam } from './routing.js';
// ATENCAO: ajuste o caminho se encryptSecret/decryptSecret estiverem em outro arquivo do projeto.
import { decryptSecret } from './secrets.js';

const HISTORY_LIMIT = 12;
const AI_TIMEOUT_MS = 25_000;
const MAX_INVALID_MENU_ANSWERS = 3;
const ENV_KEYS = { openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY' };

const HANDOFF_TEXT = 'Certo! Vou transferir você para um de nossos atendentes. Aguarde um instante.';
const AI_FAILURE_TEXT = 'Tive um problema para responder agora. Vou transferir você para um de nossos atendentes.';

// minusculas, sem acento e sem espacos nas pontas
const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

// ---------- IA ----------

export function resolveApiKey(bot) {
  if (bot.ai_api_key_enc) return decryptSecret(bot.ai_api_key_enc);
  return process.env[ENV_KEYS[bot.ai_provider]] || null;
}

function buildSystemPrompt(bot, extra = {}) {
  const parts = [];
  if (bot.system_prompt) parts.push(bot.system_prompt.trim());
  parts.push(
    [
      'Regras de conversa:',
      '- Você atende clientes por mensagem (WhatsApp, Instagram ou Telegram). Responda no idioma do cliente, de forma curta e objetiva.',
      '- Não use Markdown (nada de **negrito**, # títulos ou tabelas); texto simples.',
      '- Não invente preços, prazos ou informações que não estejam nas instruções acima.',
      '- Se o cliente pedir um atendente humano, se você não souber responder ou se o assunto fugir do seu escopo, escreva uma mensagem curta e inclua a tag [TRANSFERIR] no final.',
    ].join('\n')
  );
  if (extra.customerName) parts.push(`Nome do cliente: ${extra.customerName}.`);
  if (extra.hint) parts.push(extra.hint);
  return parts.join('\n\n');
}

// rows (ordem cronologica) -> turnos { role: 'user' | 'assistant', content }.
// Junta turnos seguidos do mesmo papel e garante que comece (e termine) com o cliente.
function toTurns(rows) {
  const turns = [];
  for (const r of rows) {
    const content = String(r.body || '').trim();
    if (!content) continue;
    const role = r.direction === 'in' ? 'user' : 'assistant';
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content += '\n' + content;
    else turns.push({ role, content });
  }
  while (turns.length && turns[0].role !== 'user') turns.shift();
  return turns;
}

async function callProvider({ provider, model, apiKey, system, turns }) {
  const signal = AbortSignal.timeout(AI_TIMEOUT_MS);

  let url;
  let headers = { 'Content-Type': 'application/json' };
  let body;

  if (provider === 'openai' || provider === 'groq') {
    url =
      provider === 'openai'
        ? 'https://api.openai.com/v1/chat/completions'
        : 'https://api.groq.com/openai/v1/chat/completions';
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      model,
      temperature: 0.4,
      max_tokens: 500,
      messages: [{ role: 'system', content: system }, ...turns],
    };
  } else if (provider === 'gemini') {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    headers['x-goog-api-key'] = apiKey; // mesmo efeito de ?key=, sem expor a chave na URL
    body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: turns.map((t) => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.content }] })),
      generationConfig: { temperature: 0.4, maxOutputTokens: 500 },
    };
  } else {
    throw new Error(`Provedor de IA desconhecido: ${provider}`);
  }

  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  const raw = await res.text();
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    /* resposta nao-JSON: tratada abaixo */
  }
  if (!res.ok) {
    const msg = json?.error?.message || raw.slice(0, 200);
    throw new Error(`${provider} respondeu ${res.status}: ${msg}`);
  }

  if (provider === 'gemini') {
    return (json?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  }
  return json?.choices?.[0]?.message?.content || '';
}

// Gera a resposta da IA para uma lista de turnos [{ role, content }] (a ultima deve ser do cliente).
// Devolve { text, transfer }. Usada pelo atendimento e pelo teste do painel.
export async function generateReply(bot, turns, extra = {}) {
  const apiKey = resolveApiKey(bot);
  if (!apiKey) throw new Error(`Chave de API do provedor "${bot.ai_provider}" não configurada.`);
  if (!turns.length || turns[turns.length - 1].role !== 'user') throw new Error('Sem mensagem do cliente para responder.');

  const raw = await callProvider({
    provider: bot.ai_provider,
    model: bot.ai_model,
    apiKey,
    system: buildSystemPrompt(bot, extra),
    turns,
  });
  return {
    text: raw.replace(/\[TRANSFERIR\]/gi, '').trim(),
    transfer: /\[TRANSFERIR\]/i.test(raw),
  };
}

// ---------- apoio ----------

async function findBot(channelId, tenantId) {
  let query = supabase
    .from('ai_bots')
    .select('*')
    .eq('active', true)
    .or(`channel_id.eq.${channelId},channel_id.is.null`);
  if (tenantId) query = query.eq('tenant_id', tenantId);
  const { data, error } = await query.order('created_at', { ascending: true });
  if (error) throw error;
  const list = data || [];
  return list.find((b) => b.channel_id === channelId) || list.find((b) => !b.channel_id) || null;
}

async function saveState(conversationId, state) {
  const { error } = await supabase.from('conversations').update({ bot_state: state }).eq('id', conversationId);
  if (error) throw error;
}

function matchOption(options, text) {
  const t = norm(text).replace(/[.)\-:]+$/, '').trim();
  if (!t) return null;
  const list = Array.isArray(options) ? options : [];
  return (
    list.find((o) => norm(o.key) === t) ||
    list.find((o) => t.length >= 2 && norm(o.label).startsWith(t)) ||
    null
  );
}

// Para o robo e passa a conversa para a equipe (se houver). Envia `message` antes, se informada.
async function handoff({ channel, conversation, message, teamId }) {
  if (message) {
    try {
      await sendTextMessage({ channel, conversation, text: message, delay: 800 });
    } catch (e) {
      console.error('Automation: aviso de transferencia nao enviado:', e.message);
    }
  }
  const { error } = await supabase.from('conversations').update({ bot_paused: true, bot_state: {} }).eq('id', conversation.id);
  if (error) throw error;
  if (teamId) await routeToTeam(conversation, teamId);
}

// ---------- fluxo principal ----------

async function runNow({ channel, conversation: incoming, contact, text }) {
  const clean = String(text || '').trim();
  if (!clean || isOptOut(clean)) return;
  if (incoming.awaiting_reply) return; // resposta a disparo de campanha: segue para a equipe da campanha

  // Estado mais recente (o objeto recebido pode estar desatualizado: janela de 24 h, pausa, atendente)
  const { data: conversation, error } = await supabase.from('conversations').select('*').eq('id', incoming.id).maybeSingle();
  if (error) throw error;
  if (!conversation || conversation.bot_paused || conversation.assigned_to) return;

  const bot = await findBot(channel.id, channel.tenant_id);
  if (!bot) return;

  let state = conversation.bot_state || {};

  // Palavras de transbordo
  const t = norm(clean);
  const keywords = (bot.handoff_keywords || []).map(norm).filter(Boolean);
  if (keywords.some((k) => t.includes(k))) {
    await handoff({ channel, conversation, message: HANDOFF_TEXT, teamId: bot.handoff_team_id });
    return;
  }

  let aiHint = null;

  // Menu (modos menu e hybrid)
  const usesMenu = bot.mode === 'menu' || bot.mode === 'hybrid';
  if (usesMenu && state.step !== 'ai_active') {
    if (state.step !== 'menu_sent') {
      if (!bot.welcome_message) return;
      await sendTextMessage({ channel, conversation, text: bot.welcome_message, delay: 800 });
      await saveState(conversation.id, { step: 'menu_sent' });
      return;
    }

    const opt = matchOption(bot.menu_options, clean);
    if (!opt) {
      const invalid = (state.invalid || 0) + 1;
      if (invalid >= MAX_INVALID_MENU_ANSWERS) {
        await handoff({ channel, conversation, message: HANDOFF_TEXT, teamId: bot.handoff_team_id });
        return;
      }
      await sendTextMessage({
        channel,
        conversation,
        text: `Não entendi sua resposta. Por favor, escolha uma das opções:\n\n${bot.welcome_message || ''}`.trim(),
        delay: 800,
      });
      await saveState(conversation.id, { step: 'menu_sent', invalid });
      return;
    }

    if (opt.reply) await sendTextMessage({ channel, conversation, text: opt.reply, delay: 800 });

    if (opt.use_ai === true) {
      state = { step: 'ai_active', turns: 0 };
      await saveState(conversation.id, state);
      if (opt.reply) return; // a mensagem da opcao ja conduz o cliente; a IA responde a partir da proxima
      aiHint = `O cliente acabou de escolher a opção "${opt.label}" no menu. Cumprimente e pergunte como pode ajudar.`;
    } else {
      await handoff({ channel, conversation, message: null, teamId: opt.team_id || bot.handoff_team_id });
      return;
    }
  }

  // Agente de IA
  if (!(bot.mode === 'ai' || state.step === 'ai_active')) return;

  const turnsUsed = state.turns || 0;
  if (turnsUsed >= bot.max_turns) {
    await handoff({ channel, conversation, message: HANDOFF_TEXT, teamId: bot.handoff_team_id });
    return;
  }

  const { data: rows, error: e2 } = await supabase
    .from('messages')
    .select('direction,body')
    .eq('conversation_id', conversation.id)
    .order('created_at', { ascending: false })
    .limit(HISTORY_LIMIT);
  if (e2) throw e2;
  const turns = toTurns((rows || []).reverse());

  let result;
  try {
    result = await generateReply(bot, turns, { customerName: contact?.name || null, hint: aiHint });
  } catch (e) {
    console.error('Automation: falha na IA:', e.message);
    await handoff({ channel, conversation, message: AI_FAILURE_TEXT, teamId: bot.handoff_team_id });
    return;
  }

  if (result.transfer || !result.text) {
    await handoff({ channel, conversation, message: result.text || HANDOFF_TEXT, teamId: bot.handoff_team_id });
    return;
  }

  await sendTextMessage({ channel, conversation, text: result.text, delay: 800 });
  await saveState(conversation.id, { ...state, step: 'ai_active', turns: turnsUsed + 1 });
}

// Uma execucao por vez por conversa: duas mensagens seguidas do cliente nao mandam o menu duas vezes
const locks = new Map();

export async function runAutomation(args) {
  const id = args?.conversation?.id;
  if (!id) return null;
  const prev = locks.get(id) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => runNow(args));
  locks.set(id, run);
  run
    .finally(() => {
      if (locks.get(id) === run) locks.delete(id);
    })
    .catch(() => {});
  return run;
}
