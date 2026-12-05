import { createClient } from '@supabase/supabase-js';
import ws from 'ws';
import { supabase } from '../db.js';

// Login e renovacao usam um cliente SEPARADO e descartavel: assim a sessao de um
// usuario nunca "contamina" o cliente principal (service_role) usado pelo backend.
const freshClient = () =>
  createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: ws },
  });

const httpError = (status, message) => Object.assign(new Error(message), { status });

export const DEFAULT_TENANT_ID = '00000000-0000-0000-0000-000000000001';
const AGENT_FIELDS = 'id,name,email,role,active,tenant_id';
// Sem asaas_*: o objeto do tenant vai para o cliente (resposta 402, login)
const TENANT_FIELDS = 'id,name,slug,plan,status,trial_ends_at,limits';
const TRIAL_DAYS = 14;

// ---------- tenant ----------

async function loadTenant(tenantId) {
  if (!tenantId) return null;
  const { data } = await supabase.from('tenants').select(TENANT_FIELDS).eq('id', tenantId).maybeSingle();
  return data || null;
}

// Assinatura valida: ativa, ou em teste com prazo ainda nao vencido
export function isSubscriptionActive(tenant) {
  if (!tenant) return false;
  if (tenant.status === 'active') return true;
  return tenant.status === 'trialing' && !!tenant.trial_ends_at && new Date(tenant.trial_ends_at) > new Date();
}

// ---------- verificacao de token (com cache curto) ----------

const cache = new Map(); // token -> { agent, tenant, exp }

export function invalidateAgent(agentId) {
  for (const [token, v] of cache) if (v.agent.id === agentId) cache.delete(token);
}

// Chame depois de alterar plano/status de um tenant (ex.: webhook do Asaas)
export function invalidateTenant(tenantId) {
  for (const [token, v] of cache) if (v.agent.tenant_id === tenantId) cache.delete(token);
}

export async function authContextFromToken(token) {
  if (!token) return null;
  const hit = cache.get(token);
  if (hit && hit.exp > Date.now()) return hit;

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return null;

  // A fonte da verdade do tenant e a tabela agents (o claim no JWT e so informativo)
  const { data: agent } = await supabase.from('agents').select(AGENT_FIELDS).eq('id', data.user.id).maybeSingle();
  if (!agent || !agent.active) return null;

  const tenant = await loadTenant(agent.tenant_id);
  if (!tenant) return null;

  if (cache.size > 500) cache.clear();
  const entry = { agent, tenant, exp: Date.now() + 30_000 };
  cache.set(token, entry);
  return entry;
}

// Compatibilidade: quem ja usa agentFromToken continua recebendo so o atendente (agora com tenant_id)
export async function agentFromToken(token) {
  return (await authContextFromToken(token))?.agent ?? null;
}

// Exige o login do atendente: Authorization: Bearer <token da sessao>
// Preenche req.agent (com tenant_id) e req.tenant (plano, status e limites)
export async function authenticate(req, res, next) {
  try {
    const header = req.get('authorization') || '';
    if (!header.toLowerCase().startsWith('bearer ')) return res.status(401).json({ error: 'nao autorizado' });
    const ctx = await authContextFromToken(header.slice(7).trim());
    if (!ctx) return res.status(401).json({ error: 'sessao invalida ou expirada' });
    req.agent = ctx.agent;
    req.tenant = ctx.tenant;
    next();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
export const requireAuth = authenticate;

export function requireAdmin(req, res, next) {
  if (req.agent?.role !== 'admin') return res.status(403).json({ error: 'apenas administradores' });
  next();
}

// Bloqueia as rotas de operacao quando a assinatura expirou (HTTP 402).
// /auth/* e /billing/* continuam liberadas para o cliente poder entrar e regularizar o pagamento.
const SUBSCRIPTION_EXEMPT = /^(\/api)?\/(auth|billing)(\/|$)/;

export function requireActiveSubscription(req, res, next) {
  if (SUBSCRIPTION_EXEMPT.test(`${req.baseUrl || ''}${req.path}`)) return next();
  if (!req.tenant) return res.status(401).json({ error: 'nao autorizado' });
  if (isSubscriptionActive(req.tenant)) return next();
  res.status(402).json({ error: 'subscription_expired', tenant: req.tenant });
}

// ---------- login ----------

async function agentIfAllowed(userId) {
  const { data } = await supabase.from('agents').select(AGENT_FIELDS).eq('id', userId).maybeSingle();
  return data && data.active ? data : null;
}

const sessionOf = (s) => ({ access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at });

// Grava tenant_id em app_metadata para ele entrar no payload do JWT (a partir do proximo token emitido).
// Melhor esforco: nunca derruba o login.
async function syncTenantClaim(user, tenantId) {
  if (user?.app_metadata?.tenant_id === tenantId) return;
  try {
    await supabase.auth.admin.updateUserById(user.id, {
      app_metadata: { ...(user.app_metadata || {}), tenant_id: tenantId },
    });
  } catch (e) {
    console.warn('Nao foi possivel gravar tenant_id no usuario:', e.message);
  }
}

export async function login(email, password) {
  const { data, error } = await freshClient().auth.signInWithPassword({ email, password });
  if (error || !data?.session) return { error: 'e-mail ou senha incorretos', status: 401 };

  const agent = await agentIfAllowed(data.user.id);
  if (!agent) return { error: 'este usuario nao tem acesso ao Finly. Fale com um administrador.', status: 403 };

  // Assinatura vencida nao impede o login: o painel precisa abrir para o cliente regularizar
  const tenant = await loadTenant(agent.tenant_id);
  if (!tenant) return { error: 'empresa nao encontrada. Fale com o suporte.', status: 403 };

  await syncTenantClaim(data.user, agent.tenant_id);
  return { session: sessionOf(data.session), agent, tenant };
}

export async function refresh(refreshToken) {
  const { data, error } = await freshClient().auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data?.session) return { error: 'sessao expirada', status: 401 };

  const agent = await agentIfAllowed(data.user.id);
  if (!agent) return { error: 'sem acesso', status: 403 };

  const tenant = await loadTenant(agent.tenant_id);
  if (!tenant) return { error: 'sem acesso', status: 403 };

  await syncTenantClaim(data.user, agent.tenant_id);
  return { session: sessionOf(data.session), agent, tenant };
}

// ---------- atendentes ----------

export async function createAgent({ name, email, password, role = 'agent', tenant_id = DEFAULT_TENANT_ID }) {
  name = String(name || '').trim().slice(0, 80);
  email = String(email || '').trim().toLowerCase();
  if (name.length < 2) throw httpError(400, 'informe o nome');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw httpError(400, 'e-mail invalido');
  if (String(password || '').length < 8) throw httpError(400, 'a senha precisa ter pelo menos 8 caracteres');
  if (!['admin', 'agent'].includes(role)) throw httpError(400, 'perfil invalido');
  if (!tenant_id) throw httpError(400, 'tenant_id obrigatorio');

  const { data, error } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { name },
    app_metadata: { tenant_id },
  });
  if (error) {
    const exists = /already|registered|exists/i.test(error.message);
    throw httpError(400, exists ? 'ja existe um usuario com este e-mail' : error.message);
  }

  const { data: agent, error: e2 } = await supabase
    .from('agents')
    .insert({ id: data.user.id, name, email, role, tenant_id })
    .select(AGENT_FIELDS)
    .single();
  if (e2) {
    await supabase.auth.admin.deleteUser(data.user.id);
    throw e2;
  }
  return agent;
}

// ---------- cadastro de nova empresa (tenant) ----------

const slugify = (text) =>
  String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'empresa';

// Cria a empresa em periodo de teste + o primeiro administrador dela.
// Use na rota publica de cadastro (POST /auth/signup, usada pelo /cadastro).
export async function createTenantWithAdmin({ companyName, name, email, password }) {
  companyName = String(companyName || '').trim().slice(0, 120);
  if (companyName.length < 2) throw httpError(400, 'informe o nome da empresa');

  const base = slugify(companyName);
  let tenant = null;
  for (let attempt = 0; attempt < 5 && !tenant; attempt++) {
    const slug = attempt === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
    const { data, error } = await supabase
      .from('tenants')
      .insert({
        name: companyName,
        slug,
        plan: 'trial',
        status: 'trialing',
        trial_ends_at: new Date(Date.now() + TRIAL_DAYS * 86400000).toISOString(),
      })
      .select(TENANT_FIELDS)
      .single();
    if (!error) tenant = data;
    else if (error.code !== '23505') throw error; // 23505 = slug repetido: tenta outro
  }
  if (!tenant) throw httpError(500, 'nao foi possivel criar a empresa');

  try {
    const agent = await createAgent({ name, email, password, role: 'admin', tenant_id: tenant.id });
    return { tenant, agent };
  } catch (e) {
    await supabase.from('tenants').delete().eq('id', tenant.id); // nao deixa empresa orfa
    throw e;
  }
}

async function findAuthUserByEmail(email) {
  for (let page = 1; page <= 10; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) return null;
    const u = data.users.find((x) => (x.email || '').toLowerCase() === email);
    if (u) return u;
    if (data.users.length < 200) return null;
  }
  return null;
}

// Cria o primeiro administrador (tenant matriz) a partir das variaveis ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_NAME.
// Depois que funcionar, apague ADMIN_PASSWORD do Railway.
// Esqueceu a senha? Defina ADMIN_RESET=true junto com ADMIN_PASSWORD e reinicie.
export async function ensureAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  const name = (process.env.ADMIN_NAME || 'Administrador').trim();
  if (!email) {
    console.warn('ADMIN_EMAIL nao definido: nenhum administrador sera criado automaticamente.');
    return;
  }

  const { data: existing } = await supabase.from('agents').select('id').eq('email', email).maybeSingle();
  if (existing) {
    if (process.env.ADMIN_RESET === 'true' && password.length >= 8) {
      await supabase.auth.admin.updateUserById(existing.id, { password });
      console.log('Senha do administrador redefinida (lembre de remover ADMIN_RESET e ADMIN_PASSWORD).');
    } else {
      console.log(`Administrador ${email} ja cadastrado.`);
    }
    return;
  }

  if (password.length < 8) {
    console.warn('ADMIN_PASSWORD ausente ou com menos de 8 caracteres: administrador nao criado.');
    return;
  }

  try {
    await createAgent({ name, email, password, role: 'admin', tenant_id: DEFAULT_TENANT_ID });
    console.log(`Administrador criado: ${email}`);
  } catch (e) {
    if (!/ja existe/.test(e.message)) throw e;
    // O usuario ja existe no Authentication: so falta o cadastro de atendente
    const user = await findAuthUserByEmail(email);
    if (!user) throw e;
    await supabase.auth.admin.updateUserById(user.id, {
      password,
      app_metadata: { ...(user.app_metadata || {}), tenant_id: DEFAULT_TENANT_ID },
    });
    await supabase.from('agents').insert({ id: user.id, name, email, role: 'admin', tenant_id: DEFAULT_TENANT_ID });
    console.log(`Administrador vinculado: ${email}`);
  }
}
