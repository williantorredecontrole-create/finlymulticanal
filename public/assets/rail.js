// WConecta - barra lateral (Redesign v4) + logo/favicon + biblioteca de icones SVG (estilo Lucide) + tema claro/escuro.
//
// COMO USAR (nas paginas com #app):
//   <aside id="rail"></aside>                       <- vazio: o rail.js monta tudo
//   <script src="/assets/rail.js"></script>         <- sem "defer", logo antes do script da pagina
//   ...depois do login:  WConectaRail.setUser(agent);  <- nome, perfil, avatar e itens de administrador
//   (FinlyRail continua disponivel como alias de WConectaRail, para as paginas que ainda o usam)
//
// LOGO: qualquer elemento com [data-logo] recebe o icone da marca (data-logo="40" define o tamanho; padrao 30).
//
// IDs preservados para a logica das paginas: #rail, #who, #meAvatar, #logout, #navBadge.
// Em paginas antigas (menu ja escrito no HTML) o rail.js so adiciona o botao de ocultar menu e o tema.
(function () {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';
  var THEME_KEY = 'finly_theme';
  var MENU_KEY = 'finly_menu_hidden';
  var root = document.documentElement;

  // ---------- modo embed (?embed=1): tela aberta dentro de uma aba do Hub /configuracoes ----------
  // Esconde o menu (#rail e #railSheet) e deixa so o conteudo da tela, sem duplicar menus.
  var EMBED = /[?&]embed=1(&|#|$)/.test(location.search);
  if (EMBED) {
    root.classList.add('wc-embed');
    var embedStyle = document.createElement('style');
    embedStyle.id = 'wc-embed-css';
    embedStyle.textContent = [
      '#rail,#railSheet{display:none!important}',
      'html.wc-embed #app{grid-template-columns:minmax(0,1fr)!important;padding-left:0!important;margin-left:0!important}',
      'html.wc-embed #app #views{padding-bottom:0!important;margin-left:0!important;max-width:none!important}'
    ].join('\n');
    (document.head || root).appendChild(embedStyle);
  }

  // ---------- armazenamento seguro ----------
  function store(k, v) {
    try {
      if (v === undefined) return localStorage.getItem(k);
      if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
    } catch (_) { /* navegador sem armazenamento */ }
    return null;
  }

  // ---------- tema (claro / escuro) ----------
  function savedTheme() { var t = store(THEME_KEY); return t === 'light' || t === 'dark' ? t : null; }
  function effectiveTheme() { return savedTheme() || 'light'; }   // claro e o padrao; escuro so por escolha
  function applyTheme(t) { if (t) root.setAttribute('data-theme', t); else root.removeAttribute('data-theme'); }
  applyTheme(savedTheme());

  // ---------- icones (traco fino, estilo Lucide) ----------
  var ICONS = {
    message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    contact: '<path d="M16 2v2"/><path d="M8 2v2"/><rect width="18" height="18" x="3" y="4" rx="2"/><circle cx="12" cy="11" r="3"/><path d="M7 19a5 5 0 0 1 10 0"/>',
    instagram: '<rect width="20" height="20" x="2" y="2" rx="5" ry="5"/><path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"/><line x1="17.5" x2="17.51" y1="6.5" y2="6.5"/>',
    megaphone: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    'user-plus': '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" x2="19" y1="8" y2="14"/><line x1="22" x2="16" y1="11" y2="11"/>',
    plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
    'log-out': '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
    'panel-close': '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m16 15-3-3 3-3"/>',
    'panel-open': '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m14 9 3 3-3 3"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    'qr-code': '<rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/><path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>',
    'shield-check': '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
    power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
    restart: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    key: '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>',
    'file-text': '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
    'file-plus': '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M9 15h6"/><path d="M12 18v-6"/>',
    list: '<path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    'check-circle': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    mail: '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
    'eye-off': '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
    zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
    smartphone: '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
    sparkles: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>',
    wifi: '<path d="M12 20h.01"/><path d="M2 8.82a15 15 0 0 1 20 0"/><path d="M5 12.859a10 10 0 0 1 14 0"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/>',
    radio: '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/>',
    send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
    crown: '<path d="M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.734H5.81a1 1 0 0 1-.957-.734L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z"/><path d="M5.5 21h13"/>',
    'arrow-right': '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
    loader: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    paperclip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
    'arrow-left': '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
    'check-check': '<path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/>',
    image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
    'chevron-down': '<path d="m6 9 6 6 6-6"/>',
    'chevron-right': '<path d="m9 18 6-6-6-6"/>',
    pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
    timer: '<line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15" y1="14" y2="11"/><circle cx="12" cy="14" r="8"/>',
    'x-circle': '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
    tag: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>',
    'user-check': '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="16 11 18 13 22 9"/>',
    calendar: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>',
    'rotate-cw': '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
    undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>',
    building: '<rect width="16" height="20" x="4" y="2" rx="2" ry="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01"/><path d="M16 6h.01"/><path d="M12 6h.01"/><path d="M12 10h.01"/><path d="M12 14h.01"/><path d="M16 10h.01"/><path d="M16 14h.01"/><path d="M8 10h.01"/><path d="M8 14h.01"/>',
    inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    kanban: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M8 7v7"/><path d="M12 7v4"/><path d="M16 7v9"/>',
    banknote: '<rect width="20" height="12" x="2" y="6" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/>',
    layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>'
  };

  function svgMarkup(name, cls) {
    return '<svg class="ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
  }
  // Elemento SVG (usa o sprite #fi-<nome>) para montar telas via DOM
  function iconEl(name, cls) {
    var s = document.createElementNS(NS, 'svg');
    s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true');
    var u = document.createElementNS(NS, 'use');
    u.setAttribute('href', '#fi-' + name);
    s.appendChild(u);
    return s;
  }
  function injectSprite() {
    if (document.getElementById('finly-sprite')) return;
    var html = '<svg id="finly-sprite" width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">';
    Object.keys(ICONS).forEach(function (k) {
      html += '<symbol id="fi-' + k + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' + ICONS[k] + '</symbol>';
    });
    html += '</svg>';
    var d = document.createElement('div');
    d.innerHTML = html;
    document.body.insertBefore(d.firstChild, document.body.firstChild);
  }

  // ---------- logo do WConecta: W geometrico de nos conectados, com o no central em laranja ----------
  function logo(size) {
    var s = size || 30;
    return '<svg xmlns="' + NS + '" viewBox="0 0 32 32" width="' + s + '" height="' + s + '" aria-hidden="true" focusable="false">' +
      '<rect width="32" height="32" rx="9" fill="#356AE6"/>' +
      '<path d="M6.5 10.5 11 22l5-8.5 5 8.5 4.5-11.5" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<g fill="#fff"><circle cx="6.5" cy="10.5" r="2.1"/><circle cx="11" cy="22" r="2.1"/><circle cx="21" cy="22" r="2.1"/><circle cx="25.5" cy="10.5" r="2.1"/></g>' +
      '<circle cx="16" cy="13.2" r="2.7" fill="#E89543"/></svg>';
  }
  // preenche os [data-logo] das paginas (so o icone: o texto "WConecta" continua no HTML)
  function paintLogos() {
    var nodes = document.querySelectorAll('[data-logo]');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.getAttribute('data-logo-ok')) continue;
      var size = parseInt(n.getAttribute('data-logo'), 10) || parseInt(n.getAttribute('width'), 10) || 30;
      if (n.namespaceURI === NS) {            // o proprio [data-logo] e um <svg>: troca o desenho e mantem os atributos
        var tmp = document.createElement('div');
        tmp.innerHTML = logo(size);
        n.setAttribute('viewBox', '0 0 32 32');
        n.innerHTML = tmp.firstChild.innerHTML;
      } else {
        n.innerHTML = logo(size);
      }
      n.setAttribute('data-logo-ok', '1');
    }
  }
  function setFavicon() {
    var head = document.head || root;
    var old = head.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"]');
    for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
    var l = document.createElement('link');
    l.rel = 'icon';
    l.type = 'image/svg+xml';
    l.href = 'data:image/svg+xml,' + encodeURIComponent(logo(32));
    head.appendChild(l);
  }
  setFavicon();

  // ---------- avatares ----------
  function hash(str) { var h = 0; str = String(str || ''); for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0; return h; }
  function initials(name) {
    var p = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!p.length) return '?';
    return (p[0].charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase();
  }
  function paintAvatar(node, name) {
    node.textContent = initials(name);
    node.style.setProperty('--av', String(hash(name) % 360));
  }

  // ---------- itens do menu ----------
  // 6 itens: Conversas, Contatos, CRM, Campanhas, Automação e Configurações. Todos aparecem na barra inferior do celular; a gaveta "Mais" guarda so tema e sair.
  var NAV = [
    { id: 'inbox', href: '/inbox', label: 'Conversas', icon: 'message', badge: true, main: true },
    { id: 'contatos', href: '/contatos', label: 'Contatos', icon: 'contact', admin: true, main: true },
    { id: 'crm', href: '/crm', label: 'CRM', icon: 'kanban', main: true },
    { id: 'campanhas', href: '/campanhas', label: 'Campanhas', icon: 'megaphone', admin: true, main: true },
    { id: 'automacao', href: '/automacao', label: 'Automação &amp; IA', short: 'Automação', icon: 'sparkles', admin: true, main: true },
    { id: 'configuracoes', href: '/configuracoes', label: 'Configurações', short: 'Config.', icon: 'settings', admin: true, main: true }
  ];
  // Telas que agora vivem dentro do Hub: mantem "Configurações" aceso quando abertas direto pela URL.
  var ALSO = { configuracoes: ['/modelos', '/equipes', '/conexoes'] };

  function activeId() {
    var forced = document.getElementById('rail') && document.getElementById('rail').getAttribute('data-active');
    if (forced) return forced;
    var p = location.pathname.replace(/\/+$/, '') || '/';
    for (var i = 0; i < NAV.length; i++) {
      if (!NAV[i].href) continue;
      var hs = [NAV[i].href].concat(ALSO[NAV[i].id] || []);
      for (var j = 0; j < hs.length; j++) if (p === hs[j] || p.indexOf(hs[j] + '/') === 0) return NAV[i].id;
    }
    return '';
  }

  function labelHtml(it) {
    return it.short ? '<span class="lf">' + it.label + '</span><span class="ls">' + it.short + '</span>' : it.label;
  }

  function build(rail) {
    var cur = activeId();
    var extraOn = false;
    var html = '<div class="brand">' + logo(30) + '<span>WConecta</span></div><nav aria-label="Menu principal">';
    NAV.forEach(function (it) {
      if (it.section) { html += '<div class="rail-label nav-extra"' + (it.admin ? ' data-admin hidden' : '') + '>' + it.section + '</div>'; return; }
      if (it.id === cur && !it.main) extraOn = true;
      html += '<a class="nav' + (it.main ? '' : ' nav-extra') + (it.id === cur ? ' on' : '') + '" href="' + it.href + '" data-nav="' + it.id + '"' +
        (it.id === cur ? ' aria-current="page"' : '') + (it.admin ? ' data-admin hidden' : '') + ' title="' + it.label.replace('&amp;', '&') + '">' +
        svgMarkup(it.icon) + '<span>' + labelHtml(it) + '</span>' +
        (it.badge ? '<i class="badge" id="navBadge" hidden></i>' : '') + '</a>';
    });
    html += '<button type="button" class="nav more-btn' + (extraOn ? ' on' : '') + '" id="moreBtn" aria-haspopup="dialog" aria-expanded="false" aria-controls="railSheet">' +
      svgMarkup('more') + '<span>Mais</span></button></nav>' +
      '<div class="rail-foot"><div class="me">' +
      '<span class="avatar" id="meAvatar" aria-hidden="true">?</span>' +
      '<div class="me-info"><span id="who"></span><span class="me-role" id="meRole"></span></div>' +
      '<button type="button" id="themeBtn" class="icon-btn theme-btn" title="Alternar tema" aria-label="Alternar tema claro/escuro"></button>' +
      '<button type="button" id="logout" class="icon-btn danger" title="Sair" aria-label="Sair">' + svgMarkup('log-out') + '</button>' +
      '</div></div>';
    rail.innerHTML = html;
  }

  // ---------- CSS do menu responsivo ----------
  var LINE = 'color-mix(in srgb,currentColor 14%,transparent)';
  var SOFT = 'color-mix(in srgb,currentColor 6%,transparent)';
  var CSS = [
    '#rail .more-btn,#rail .ls{display:none}',
    '#railSheet{position:fixed;inset:0;z-index:1000}',
    '#railSheet[hidden]{display:none}',
    '#railSheet .rs-bd{position:absolute;inset:0;background:rgba(0,0,0,.45);opacity:0;transition:opacity .2s}',
    '#railSheet .rs-panel{position:absolute;left:0;right:0;bottom:0;max-height:86vh;overflow:auto;border-radius:20px 20px 0 0;padding:10px 16px calc(16px + env(safe-area-inset-bottom,0px));transform:translateY(100%);transition:transform .24s cubic-bezier(.2,.8,.2,1);box-shadow:0 -14px 44px rgba(0,0,0,.28);border:1px solid ' + LINE + ';border-bottom:0}',
    '#railSheet.open .rs-bd{opacity:1}',
    '#railSheet.open .rs-panel{transform:none}',
    '#railSheet .rs-grip{width:40px;height:4px;border-radius:4px;background:color-mix(in srgb,currentColor 26%,transparent);margin:0 auto 12px}',
    '#railSheet .rs-user{display:flex;align-items:center;gap:12px;padding:2px 2px 14px}',
    '#railSheet .rs-user b{display:block;font-size:15px;font-weight:600}',
    '#railSheet .rs-user small{opacity:.62;font-size:12.5px}',
    '#railSheet .rs-title{font-size:11px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;opacity:.55;margin:2px 2px 8px}',
    '#railSheet .rs-title[hidden],#railSheet .rs-grid[hidden]{display:none}',
    '#railSheet .rs-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-bottom:14px}',
    '#railSheet .rs-grid a{display:flex;flex-direction:column;align-items:center;gap:7px;padding:14px 6px;border-radius:14px;text-decoration:none;color:inherit;font-size:12.5px;font-weight:600;border:1px solid ' + LINE + ';background:' + SOFT + '}',
    '#railSheet .rs-grid a[hidden]{display:none}',
    '#railSheet .rs-grid a.on{border-color:#356AE6;color:#fff;background:#356AE6}',
    '#railSheet .rs-act{display:flex;flex-direction:column;gap:8px}',
    '#railSheet .rs-act button{display:flex;align-items:center;gap:10px;width:100%;padding:13px 14px;border-radius:12px;font:inherit;font-weight:600;cursor:pointer;color:inherit;border:1px solid ' + LINE + ';background:' + SOFT + '}',
    '#railSheet .rs-act button.out{color:#F59A9A}',
    '#railSheet .ic{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}',
    '@media (min-width:821px){#railSheet{display:none!important}}',
    '@media (max-width:820px){',
    ' #app,#app.menu-hidden{grid-template-columns:minmax(0,1fr)!important}',
    ' #app #rail{position:fixed!important;left:0;right:0;bottom:0;top:auto!important;width:auto!important;height:auto!important;min-height:0!important;flex-direction:row!important;align-items:stretch!important;padding:6px 8px calc(6px + env(safe-area-inset-bottom,0px))!important;z-index:60;border-radius:0!important;border-right:0!important;border-top:1px solid ' + LINE + '}',
    ' #app{grid-template-rows:minmax(0,1fr)!important}',
    ' #app #views{padding-bottom:calc(66px + env(safe-area-inset-bottom,0px))}',
    ' #app.in-chat #views{padding-bottom:0}',
    ' #rail .nav>span,#rail .more-btn>span{display:block}',
    ' #rail .brand,#rail .rail-label,#rail .rail-foot,#rail .rail-toggle{display:none!important}',
    ' #rail nav{display:flex!important;flex-direction:row!important;flex:1 1 auto;gap:2px;width:100%;margin:0!important;padding:0!important;overflow:visible}',
    ' #rail .nav,#rail .more-btn{flex:1 1 auto;letter-spacing:-.01em;min-width:0;display:flex!important;flex-direction:column;align-items:center;justify-content:center;gap:3px;padding:6px 2px!important;font:inherit;font-size:10px!important;font-weight:600;line-height:1.15;position:relative;background:none;border:0;border-radius:10px;color:inherit;cursor:pointer;text-decoration:none;text-align:center}',
    ' #rail .nav .ic,#rail .more-btn .ic{width:22px;height:22px}',
    ' #rail .nav span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}',
    ' #rail .nav .badge{position:absolute;top:2px;left:calc(50% + 6px)}',
    ' #rail .nav.on,#rail .more-btn.on,#rail .more-btn[aria-expanded="true"]{color:#fff;background:var(--rail-on,#356AE6)}',
    ' #rail .lf{display:none}',
    ' #rail .ls{display:inline}',
    ' #rail .nav-extra,#rail .nav[hidden]{display:none!important}',
    '}'
  ].join('\n');
  function injectCss() {
    if (document.getElementById('wc-rail-css')) return;
    var st = document.createElement('style');
    st.id = 'wc-rail-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  // ---------- gaveta "Mais" (celular) ----------
  function buildSheet(cur) {
    if (document.getElementById('railSheet')) return;
    var links = '';
    NAV.forEach(function (it) {
      if (it.section || it.main) return;
      links += '<a href="' + it.href + '" data-admin hidden' + (it.id === cur ? ' class="on" aria-current="page"' : '') + '>' + svgMarkup(it.icon) + '<span>' + it.label + '</span></a>';
    });
    var d = document.createElement('div');
    d.id = 'railSheet';
    d.className = 'rs';
    d.hidden = true;
    d.innerHTML = '<div class="rs-bd" data-rs-close></div>' +
      '<div class="rs-panel" role="dialog" aria-modal="true" aria-label="Mais opções">' +
      '<div class="rs-grip"></div>' +
      '<div class="rs-user"><span class="avatar" id="rsAvatar" aria-hidden="true">?</span><div><b id="rsWho"></b><small id="rsRole"></small></div></div>' +
      (links ? '<div class="rs-title" data-admin hidden>Configuração</div><div class="rs-grid" data-admin hidden>' + links + '</div>' : '') +
      '<div class="rs-act"><button type="button" id="rsTheme"></button>' +
      '<button type="button" id="rsLogout" class="out">' + svgMarkup('log-out') + '<span>Sair</span></button></div></div>';
    document.body.appendChild(d);
  }
  function sheetOpen() {
    var s = document.getElementById('railSheet'), rail = document.getElementById('rail');
    if (!s) return;
    var cs = getComputedStyle(rail), bg = cs.backgroundColor;
    if (!bg || bg === 'transparent' || /rgba\(.*,\s*0\)$/.test(bg)) bg = getComputedStyle(document.body).backgroundColor;
    var panel = s.querySelector('.rs-panel');
    panel.style.background = bg; panel.style.color = cs.color;
    s.hidden = false;
    requestAnimationFrame(function () { s.classList.add('open'); });
    var mb = document.getElementById('moreBtn'); if (mb) mb.setAttribute('aria-expanded', 'true');
  }
  function sheetClose() {
    var s = document.getElementById('railSheet');
    if (!s || s.hidden) return;
    s.classList.remove('open');
    var mb = document.getElementById('moreBtn'); if (mb) mb.setAttribute('aria-expanded', 'false');
    setTimeout(function () { if (!s.classList.contains('open')) s.hidden = true; }, 230);
  }
  function setupSheet(rail) {
    var mb = rail.querySelector('#moreBtn'), s = document.getElementById('railSheet');
    if (!mb || !s) return;
    mb.addEventListener('click', function () { !s.hidden && s.classList.contains('open') ? sheetClose() : sheetOpen(); });
    s.addEventListener('click', function (e) {
      if (e.target.closest('[data-rs-close]') || e.target.closest('a')) sheetClose();
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') sheetClose(); });
    window.addEventListener('resize', function () { if (window.innerWidth > 820) { s.classList.remove('open'); s.hidden = true; } });
    document.getElementById('rsLogout').addEventListener('click', function () {
      sheetClose();
      var lo = document.getElementById('logout'); if (lo) lo.click();
    });
  }

  // ---------- botao de ocultar menu ----------
  function setupToggle(app, rail) {
    if (rail.querySelector('.rail-toggle')) return; // menu.js (versao antiga) ja colocou um
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rail-toggle';
    rail.insertBefore(btn, rail.firstChild);
    function hidden() { return store(MENU_KEY) === '1'; }
    function render() {
      var h = hidden();
      app.classList.toggle('menu-hidden', h);
      btn.innerHTML = svgMarkup(h ? 'panel-open' : 'panel-close');
      var label = h ? 'Mostrar menu' : 'Ocultar menu';
      btn.title = label; btn.setAttribute('aria-label', label); btn.setAttribute('aria-expanded', h ? 'false' : 'true');
    }
    btn.addEventListener('click', function () { store(MENU_KEY, hidden() ? '0' : '1'); render(); });
    render();
  }

  // ---------- botao de tema (menu lateral e gaveta) ----------
  function renderThemeBtns() {
    var dark = effectiveTheme() === 'dark';
    var b = document.getElementById('themeBtn');
    if (b) { b.innerHTML = svgMarkup(dark ? 'sun' : 'moon'); b.title = dark ? 'Usar tema claro' : 'Usar tema escuro'; }
    var s = document.getElementById('rsTheme');
    if (s) s.innerHTML = svgMarkup(dark ? 'sun' : 'moon') + '<span>' + (dark ? 'Usar tema claro' : 'Usar tema escuro') + '</span>';
  }
  function toggleTheme() {
    var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    store(THEME_KEY, next); applyTheme(next); renderThemeBtns();
  }
  function setupTheme(rail) {
    var b = rail.querySelector('#themeBtn');
    if (b) b.addEventListener('click', toggleTheme);
    var s = document.getElementById('rsTheme');
    if (s) s.addEventListener('click', toggleTheme);
    renderThemeBtns();
  }

  // ---------- API publica ----------
  var api = {
    icon: iconEl,
    iconSvg: svgMarkup,
    logo: logo,
    initials: initials,
    hash: hash,
    paintAvatar: paintAvatar,
    theme: { get: effectiveTheme, set: function (t) { store(THEME_KEY, t); applyTheme(t); } },
    setUser: function (agent) {
      if (!agent) return;
      var admin = agent.role === 'admin';
      var who = document.getElementById('who');
      if (who) who.textContent = agent.name || '';
      var role = document.getElementById('meRole');
      if (role) role.textContent = admin ? 'Administrador' : 'Atendente';
      var av = document.getElementById('meAvatar');
      if (av) paintAvatar(av, agent.name);
      var rsw = document.getElementById('rsWho'); if (rsw) rsw.textContent = agent.name || '';
      var rsr = document.getElementById('rsRole'); if (rsr) rsr.textContent = admin ? 'Administrador' : 'Atendente';
      var rsa = document.getElementById('rsAvatar'); if (rsa) paintAvatar(rsa, agent.name);
      var items = document.querySelectorAll('#rail [data-admin], #railSheet [data-admin]');
      for (var i = 0; i < items.length; i++) items[i].hidden = !admin;
    }
  };
  window.WConectaRail = api;
  window.FinlyRail = api; // alias de compatibilidade (paginas antigas)

  // ---------- montagem ----------
  function mount() {
    injectSprite();
    paintLogos();
    var app = document.getElementById('app');
    var rail = document.getElementById('rail');
    if (!app || !rail) return;
    var fresh = !rail.children.length;
    if (fresh) { injectCss(); build(rail); buildSheet(activeId()); }   // vazio: monta o menu novo (+ gaveta "Mais" do celular)
    setupToggle(app, rail);
    setupTheme(rail);
    if (fresh) setupSheet(rail);
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', paintLogos);  // [data-logo] abaixo do script
})();
