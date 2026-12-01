// Nomes: arruma tudo-MAIUSCULO (ou tudo-minusculo) para "Maria Irislandia da Silva".
// Nomes ja bem escritos (misturando maiusculas e minusculas) nao sao mexidos.
const PARTICLES = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);

export function prettyName(raw) {
  const s = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!s || !/[a-zà-ÿ]/i.test(s)) return s;
  if (s !== s.toUpperCase() && s !== s.toLowerCase()) return s;
  return s
    .toLowerCase()
    .split(' ')
    .map((w, i) => (i > 0 && PARTICLES.has(w) ? w : w.replace(/(^|[-'])([a-zà-ÿ])/g, (_m, p, c) => p + c.toUpperCase())))
    .join(' ');
}
