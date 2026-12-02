import { evolutionDriver } from './evolution.js';
import { metaDriver } from './meta.js';
import { instagramDriver } from './instagram.js';

const DRIVERS = {
  evolution_baileys: evolutionDriver,
  meta_cloud: metaDriver,
  instagram: instagramDriver,
};

// Cada canal tem um "driver" que sabe falar com o seu tipo de canal (WhatsApp por QR Code, API oficial ou Instagram).
export function driverFor(channel) {
  const d = DRIVERS[channel?.driver];
  if (!d) throw Object.assign(new Error(`canal com tipo desconhecido: ${channel?.driver}`), { status: 400 });
  return d;
}

// Janela de resposta em ms (0 = canal sem janela, texto livre sempre)
export const windowMsFor = (channel) => DRIVERS[channel?.driver]?.windowMs || 0;

// "whatsapp" | "instagram"
export const platformOf = (channel) => (channel?.driver === 'instagram' ? 'instagram' : 'whatsapp');

export const DRIVER_LABELS = {
  evolution_baileys: evolutionDriver.label,
  meta_cloud: metaDriver.label,
  instagram: instagramDriver.label,
};
