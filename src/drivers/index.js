import { evolutionDriver } from './evolution.js';
import { metaDriver } from './meta.js';

const DRIVERS = {
  evolution_baileys: evolutionDriver,
  meta_cloud: metaDriver,
};

// Cada canal tem um "driver" que sabe falar com o seu tipo de WhatsApp (QR Code ou API oficial).
export function driverFor(channel) {
  const d = DRIVERS[channel?.driver];
  if (!d) throw Object.assign(new Error(`canal com tipo desconhecido: ${channel?.driver}`), { status: 400 });
  return d;
}

export const DRIVER_LABELS = { evolution_baileys: evolutionDriver.label, meta_cloud: metaDriver.label };
