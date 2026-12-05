import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webhook from './routes/webhook.js';
import metaWebhook from './routes/meta.js';
import telegramWebhook from './routes/telegram.js';
import api from './routes/api.js';
import authRoutes from './routes/auth.js';
import { ensureAdmin } from './services/auth.js';
import { ensureMediaBucket } from './services/media.js';
import { getChannelByInstance } from './services/messaging.js';
import { startCampaignWorker } from './services/campaigns.js';

const app = express();
app.set('trust proxy', 1); // Railway: IP real do usuario (limite de tentativas de login)
// rawBody: a Meta assina o corpo exato do webhook; precisamos dele para conferir a assinatura
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      if (req.originalUrl.startsWith('/webhook/meta')) req.rawBody = buf;
    },
  })
);

const here = path.dirname(fileURLToPath(import.meta.url));

app.use('/assets', express.static(path.join(here, '..', 'public', 'assets'), { maxAge: '1h' }));

// Telas: /inbox (atendimento), /contatos e /campanhas (administrador)
// Roteamento por host: dominio comercial entrega o site; demais hosts (painel, localhost) vao para /inbox
const SITE_HOSTS = new Set(['wconecta.app.br', 'www.wconecta.app.br']);
const isSiteHost = (req) => SITE_HOSTS.has(String(req.hostname || '').toLowerCase());
const pub = (file) => path.join(here, '..', 'public', file);

app.get('/', (req, res) => (isSiteHost(req) ? res.sendFile(pub('site.html')) : res.redirect('/inbox')));
// Paginas legais (exigidas pela Meta): liberadas em qualquer host para facilitar testes
app.get('/termos', (_req, res) => res.sendFile(pub('termos.html')));
app.get('/privacidade', (_req, res) => res.sendFile(pub('privacidade.html')));
// Nome da empresa exibido na tela de entrada (opcional): variavel COMPANY_NAME
app.get('/brand', (_req, res) => res.json({ company: process.env.COMPANY_NAME || '' }));
app.get('/health', (_req, res) => res.json({ ok: true, app: 'wconecta-backend' }));
app.get('/login', (_req, res) => res.sendFile(path.join(here, '..', 'public', 'login.html')));
// Cadastro publico de nova empresa (SaaS multi-tenant): sem login
app.get('/cadastro', (_req, res) => res.sendFile(pub('cadastro.html')));
app.get('/conexoes', (_req, res) => res.sendFile(path.join(here, '..', 'public', 'conexoes.html')));
app.get('/equipes', (_req, res) => res.sendFile(path.join(here, '..', 'public', 'equipes.html')));
app.get('/campanhas', (_req, res) => res.sendFile(path.join(here, '..', 'public', 'campanhas.html')));
app.get('/contatos', (_req, res) => res.sendFile(pub('contatos.html')));
app.get('/modelos', (_req, res) => res.sendFile(pub('modelos.html')));
app.get('/automacao', (_req, res) => res.sendFile(pub('automacao.html')));
app.get('/crm', (_req, res) => res.sendFile(pub('crm.html')));
app.get('/configuracoes', (_req, res) => res.sendFile(pub('configuracoes.html')));
app.use('/webhook/meta', metaWebhook);
app.use('/webhook/telegram', telegramWebhook); // antes de /webhook, que casaria com este prefixo
app.use('/webhook', webhook);
app.use('/auth', authRoutes);
// Tela de atendimento: /inbox
app.get('/inbox', (_req, res) => res.sendFile(path.join(here, '..', 'public', 'inbox.html')));
app.use('/api', api);

// Erros previsiveis em JSON (em vez de pagina HTML de erro)
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'arquivo muito grande (maximo 20 MB)' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON invalido' });
  console.error('Erro nao tratado:', err);
  res.status(500).json({ error: 'erro interno' });
});

const port = process.env.PORT || 3000;
app.listen(port, '0.0.0.0', async () => {
  console.log(`WConecta rodando na porta ${port}`);
  startCampaignWorker();

  try {
    await ensureMediaBucket();
    console.log('Pasta de midia pronta.');
  } catch (e) {
    console.error('Nao foi possivel preparar a pasta de midia:', e.message);
  }

  try {
    await ensureAdmin();
  } catch (e) {
    console.error('Nao foi possivel preparar o administrador:', e.message);
  }

  for (const name of ['EVOLUTION_URL', 'EVOLUTION_API_KEY', 'WEBHOOK_SECRET']) {
    if (!process.env[name]) console.warn(`Atencao: variavel ${name} nao definida.`);
  }

  // Garante que o canal da instancia de teste exista no banco
  if (process.env.EVOLUTION_INSTANCE) {
    try {
      await getChannelByInstance(process.env.EVOLUTION_INSTANCE);
      console.log(`Canal "${process.env.EVOLUTION_INSTANCE}" pronto.`);
    } catch (e) {
      console.error('Nao foi possivel preparar o canal:', e.message);
    }
  }
});
