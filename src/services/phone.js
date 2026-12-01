// Telefones: formato guardado, variantes do Brasil e conversao de enderecos (JID).

// Deixa so digitos, acrescenta 55 (Brasil) se vier sem codigo do pais e guarda sempre
// o celular com o nono digito (ex.: 556192273131 -> 5561992273131).
export function normalizePhone(value) {
  let d = String(value || '').replace(/\D/g, '');
  if (d.length === 10 || d.length === 11) d = '55' + d;
  return canonicalPhone(d);
}

// Celular antigo do Brasil (8 digitos comecando em 6-9) ganhou um 9 na frente.
export function canonicalPhone(d) {
  d = String(d || '');
  if (d.startsWith('55') && d.length === 12 && /[6-9]/.test(d[4])) return d.slice(0, 4) + '9' + d.slice(4);
  return d;
}

// Muitas contas antigas estao registradas no WhatsApp SEM o nono digito: testamos as duas formas.
export function brVariants(phone) {
  if (phone.startsWith('55') && phone.length === 13 && phone[4] === '9') {
    return [phone, phone.slice(0, 4) + phone.slice(5)];
  }
  return [phone];
}

// "5561999999999@s.whatsapp.net" -> "5561999999999"
export const jidDigits = (jid) => String(jid || '').split('@')[0].replace(/\D/g, '');
