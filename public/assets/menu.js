// Menu lateral recolhivel (usado em /inbox, /campanhas e /conexoes).
// Botao no topo do menu oculta tudo e deixa so uma faixa fina para reabrir. A escolha fica salva neste navegador.
(function () {
  var KEY = 'finly_menu_hidden';
  var NS = 'http://www.w3.org/2000/svg';
  var app = document.getElementById('app');
  var rail = document.getElementById('rail');
  if (!app || !rail) return;

  function chevron(points) {
    var s = document.createElementNS(NS, 'svg');
    s.setAttribute('class', 'ic');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('aria-hidden', 'true');
    var p = document.createElementNS(NS, 'polyline');
    p.setAttribute('points', points);
    s.appendChild(p);
    return s;
  }

  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'rail-toggle';
  rail.insertBefore(btn, rail.firstChild);

  function hidden() {
    try { return localStorage.getItem(KEY) === '1'; } catch (_) { return false; }
  }
  function render() {
    var h = hidden();
    app.classList.toggle('menu-hidden', h);
    btn.textContent = '';
    btn.appendChild(chevron(h ? '9 18 15 12 9 6' : '15 18 9 12 15 6'));
    if (!h) { var t = document.createElement('span'); t.textContent = 'Ocultar menu'; btn.appendChild(t); }
    var label = h ? 'Mostrar menu' : 'Ocultar menu';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-expanded', h ? 'false' : 'true');
  }
  btn.addEventListener('click', function () {
    try { localStorage.setItem(KEY, hidden() ? '0' : '1'); } catch (_) { /* sem armazenamento */ }
    render();
  });
  render();
})();
