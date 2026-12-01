/**
 * Pagina della soundboard web per gli spettatori (M4, D-42). Statica e minima: nessun dato della
 * dashboard, nessun cookie. Il token sta nel frammento dell'URL (#...), che il browser non invia
 * mai al server: viaggia solo nell'intestazione Authorization verso /api/sb/v1/.
 */

export const REMOTE_HTML = `<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Soundboard</title>
<link rel="stylesheet" href="app.css">
</head>
<body>
<header><h1 id="title">Soundboard</h1><p id="status" role="status" aria-live="polite"></p></header>
<main id="list" aria-label="Suoni"></main>
<script src="app.js"></script>
</body>
</html>
`;

export const REMOTE_CSS = `:root{color-scheme:dark light;font-family:system-ui,sans-serif}
body{margin:0;padding:16px;background:#111318;color:#eee}
header{margin-bottom:12px}h1{font-size:1.3rem;margin:0 0 4px}#status{min-height:1.2em;margin:0;color:#9ab}
main{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:10px}
button{padding:14px 10px;border-radius:10px;border:1px solid #334;background:#1d2130;color:inherit;font-size:1rem;cursor:pointer;min-height:56px}
button:hover{background:#262b3d}button:disabled{opacity:.5;cursor:default}
button small{display:block;color:#9ab;font-size:.75rem;margin-top:4px}
@media (prefers-color-scheme:light){body{background:#f6f7fb;color:#111}button{background:#fff;border-color:#ccd}button:hover{background:#eef}}
`;

export const REMOTE_JS = `(function(){
'use strict';
var token = location.hash.slice(1);
var statusEl = document.getElementById('status');
var list = document.getElementById('list');
function say(t){ statusEl.textContent = t; }
if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) { say('Link non valido.'); return; }
// Il token non resta nella cronologia visibile né nei referrer.
history.replaceState(null, '', location.pathname);
function api(path, body){
  return fetch('/api/sb/v1/' + path, { method: body ? 'POST' : 'GET', headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
    .then(function(r){ return r.json().then(function(j){ if (!r.ok) throw new Error(j.message || 'Errore'); return j; }); });
}
function render(d){
  document.getElementById('title').textContent = d.label || 'Soundboard';
  list.textContent = '';
  if (d.killed) say('La soundboard è in pausa.');
  else if (!d.sounds.length) say('Nessun suono disponibile.');
  else say(d.playsLeft === null ? '' : 'Riproduzioni rimaste: ' + d.playsLeft);
  d.sounds.forEach(function(s){
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = s.name;
    if (s.cost) { var c = document.createElement('small'); c.textContent = s.cost + ' punti'; b.appendChild(c); }
    b.addEventListener('click', function(){
      b.disabled = true;
      api('play', { sound: s.id }).then(function(r){ say('In coda: ' + r.sound); }).catch(function(e){ say(e.message); }).finally(function(){ setTimeout(function(){ b.disabled = false; }, 1500); });
    });
    list.appendChild(b);
  });
}
api('sounds').then(render).catch(function(e){ say(e.message); });
})();
`;
