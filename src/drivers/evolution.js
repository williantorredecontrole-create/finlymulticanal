import * as evo from '../adapters/evolution.js';
import { brVariants } from '../services/phone.js';

// Driver "WhatsApp nao oficial" (Evolution API / Baileys, conecta lendo o QR Code).
export const evolutionDriver = {
  name: 'evolution_baileys',
  label: 'WhatsApp por QR Code (nao oficial)',

  // Sem janela de 24 h: texto livre sempre.
  canSendFreeText: () => true,

  async sendText(channel, to, text, { delay } = {}) {
    const r = await evo.sendText(channel.instance_name, to, text, { delay });
    return { externalId: r.externalId };
  },

  async sendMedia(channel, to, { kind, mime, fileName, caption, buffer }) {
    const base64 = buffer.toString('base64');
    const r =
      kind === 'audio'
        ? await evo.sendAudio(channel.instance_name, to, { mimetype: mime, base64 })
        : await evo.sendMedia(channel.instance_name, to, { mediatype: kind, mimetype: mime, fileName, caption, base64 });
    return { externalId: r.externalId };
  },

  async sendTemplate() {
    throw Object.assign(new Error('este canal nao usa modelos (templates)'), { status: 400 });
  },

  // Descobre o endereco real (JID) do numero. Devolve null se a pessoa nao tem WhatsApp.
  // Se a consulta em si falhar (Evolution fora do ar), lanca erro: nao e o mesmo que "nao tem WhatsApp".
  async resolveRecipient(channel, phone) {
    const results = await evo.checkNumbers(channel.instance_name, brVariants(phone));
    const hit = results.find((r) => r?.exists && r.jid);
    return hit ? hit.jid : null;
  },
};
