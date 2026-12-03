import type { CustomCode } from '@streamforge/shared';

/**
 * Pagina HTML di un livello di codice personalizzato (widget importato o scritto nell'editor
 * avanzato). Generata dal server e servita con:
 *   - CSP propria: niente rete se l'utente non ha concesso domini (connect-src 'none'),
 *     niente form, niente plugin; base-uri solo verso la cartella del pacchetto (F-01: il
 *     `<base>` inserito qui serve ai percorsi relativi del pacchetto), altrimenti none;
 *   - CSP "sandbox allow-scripts" + iframe sandbox senza allow-same-origin: origine opaca,
 *     nessun accesso a cookie, storage, dashboard o pagina principale.
 * Gli eventi arrivano dalla pagina dell'overlay con postMessage.
 *
 * Shim StreamElements (compat = 'streamelements'): implementazione ORIGINALE delle interfacce
 * documentate pubblicamente (eventi onWidgetLoad/onEventReceived, SE_API.store/counters/...),
 * per far funzionare i widget personalizzati esportati a mano. Nessun codice StreamElements.
 */

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/** Sostituisce {{campo}} e {campo} con i valori dei FIELDS (stile StreamElements). */
export function applyFields(text: string, fields: CustomCode['fields'], mode: 'html' | 'css' | 'js'): string {
  if (!fields) return text;
  const val = (k: string): string | null => {
    const f = fields[k];
    if (!f) return null;
    const v = f.value;
    const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (mode === 'html') return esc(s);
    if (mode === 'css') return s.replace(/[;{}<>]/g, '');
    return s.replace(/["'`\\<>\n\r]/g, '');
  };
  return text.replace(/\{\{\s*([A-Za-z_][\w-]*)\s*\}\}|\{([A-Za-z_][\w-]*)\}/g, (m, a?: string, b?: string) => {
    const k = (a ?? b)!;
    const v = val(k);
    return v === null ? m : v;
  });
}

const BRIDGE = `(()=>{
const listeners={};const fields=__FIELDS__;let state=null;
const SF={fields,state:null,on(t,f){(listeners[t]=listeners[t]||[]).push(f)},emit(t,d){(listeners[t]||[]).forEach(f=>{try{f(d)}catch(e){}})}};
window.StreamForge=SF;
addEventListener('message',ev=>{const m=ev.data;if(!m||typeof m!=='object')return;
if(m.type==='streamforge:event'){SF.emit('event',m.payload);window.__sfCompat&&window.__sfCompat.event(m.payload)}
else if(m.type==='streamforge:state'){state=m.state;SF.state=state;SF.emit('state',state);window.__sfCompat&&window.__sfCompat.state(state)}
else if(m.type==='streamforge:store'){window.__sfCompat&&window.__sfCompat.store(m.key,m.value)}
else if(m.type==='streamforge:skip'){SF.emit('skip',{});window.__sfCompat&&window.__sfCompat.skip()}
else if(m.type==='streamforge:widget-button'&&typeof m.field==='string'){SF.emit('button',m.field);window.__sfCompat&&window.__sfCompat.button(m.field)}});
})();`;

const SE_SHIM = `(()=>{
const fd=window.StreamForge.fields;const fieldData={};for(const k in fd)fieldData[k]=fd[k].value;
const store={};let loaded=false;let lastState=null;
const amount=p=>p.amount?p.amount.value:0;
const tierOf=p=>{const t=p.extra&&p.extra.tier;return t==='2000'||t===2?'2000':t==='3000'||t===3?'3000':t==='Prime'?'prime':'1000'};
const latest=(name,extra)=>Object.assign({name:name||'',amount:0,message:''},extra||{});
function session(s){const d={};if(!s)return d;
d['follower-session']={count:s.session.follows};d['follower-total']={count:s.counts.follows};
d['subscriber-session']={count:s.session.subs};d['subscriber-total']={count:s.counts.subs};
d['tip-session']={amount:s.session.donations};d['tip-total']={amount:s.counts.donations};
d['cheer-session']={amount:s.session.bits};d['cheer-total']={amount:s.counts.bits};
const f=s.recent.find(r=>r.type==='follow');const sb=s.recent.find(r=>r.type==='sub'||r.type==='resub');const t=s.recent.find(r=>r.type==='donation');const c=s.recent.find(r=>r.type==='bits');const rd=s.recent.find(r=>r.type==='raid');
d['follower-latest']=latest(f&&f.displayName);d['subscriber-latest']=latest(sb&&sb.displayName);d['tip-latest']=latest(t&&t.displayName,{amount:t&&t.amount?t.amount.value:0});d['cheer-latest']=latest(c&&c.displayName,{amount:c&&c.amount?c.amount.value:0});d['raid-latest']=latest(rd&&rd.displayName);
d['tip-session-top-donator']=s.topDonor?{name:s.topDonor.displayName,amount:s.topDonor.total}:{name:'',amount:0};
const rec=(type,map)=>s.recent.filter(r=>type.includes(r.type)).map(r=>Object.assign({name:r.displayName||'',createdAt:r.at},map?map(r):{}));
d['follower-recent']=rec(['follow']);d['subscriber-recent']=rec(['sub','resub'],()=>({tier:'1000',amount:1}));d['tip-recent']=rec(['donation'],r=>({amount:r.amount?r.amount.value:0}));d['cheer-recent']=rec(['bits'],r=>({amount:r.amount?r.amount.value:0}));d['raid-recent']=rec(['raid']);
return d}
function fire(name,detail){window.dispatchEvent(new CustomEvent(name,{detail}))}
function load(){if(loaded)return;loaded=true;fire('onWidgetLoad',{fieldData,channel:{username:'streamforge',apiToken:'',id:''},session:{data:session(lastState),settings:{}},recents:lastState?lastState.recent.map(r=>({type:r.type==='follow'?'follower':r.type==='sub'||r.type==='resub'?'subscriber':r.type==='donation'?'tip':r.type==='bits'?'cheer':r.type,name:r.displayName||'',amount:r.amount?r.amount.value:0,createdAt:r.at})):[],currency:{code:'EUR',name:'Euro',symbol:'€'},overlay:{isEditorMode:false,muted:false}})}
let counters=null;
function counterDiff(s){const now={};for(const k in (s&&s.vars)||{})if(k.indexOf('counter.')===0)now[k.slice(8)]=Number(s.vars[k])||0;
if(counters){for(const k in now)if(counters[k]!==now[k])fire('onEventReceived',{listener:'bot:counter',event:{counter:k,value:now[k]}})}counters=now}
window.__sfCompat={state(s){lastState=s;counterDiff(s);if(!loaded)load();else fire('onSessionUpdate',{session:session(s)})},
skip(){fire('onEventReceived',{listener:'event:skip',event:{}})},
button(f){if(!fd[f]||fd[f].type!=='button')return;fire('onEventReceived',{listener:'widget-button',event:{field:f,value:fd[f].value===undefined?'':fd[f].value}})},
store(k,v){store[k]=v;fire('onEventReceived',{listener:'kvstore:update',event:{data:{key:'customWidget.'+k,value:v}}})},
event(p){const n=p.displayName||'';let l=null,e=null;switch(p.type){
case 'follow':l='follower-latest';e={name:n,type:'follower'};break;
case 'sub':case 'resub':l='subscriber-latest';e={name:n,amount:Number(p.extra&&p.extra.months)||1,tier:tierOf(p),message:p.message||'',gifted:false,type:'subscriber'};break;
case 'gift_sub':l='subscriber-latest';e={name:n,sender:n,amount:Number(p.extra&&p.extra.count)||1,tier:tierOf(p),gifted:true,bulkGifted:true,isCommunityGift:true,type:'subscriber'};break;
case 'donation':l='tip-latest';e={name:n,amount:amount(p),message:p.message||'',type:'tip'};break;
case 'bits':l='cheer-latest';e={name:n,amount:amount(p),message:p.message||'',type:'cheer'};break;
case 'raid':l='raid-latest';e={name:n,amount:Number(p.extra&&p.extra.viewers)||0,type:'raid'};break;
case 'superchat':l='superchat-latest';e={name:n,amount:amount(p),message:p.message||'',type:'superchat'};break;
case 'membership':l='sponsor-latest';e={name:n,type:'sponsor'};break;
case 'chat_message':l='message';e={data:{nick:n.toLowerCase(),displayName:n,text:p.message||'',userId:'',msgId:p.eventId,badges:[],emotes:[],tags:{},displayColor:(p.extra&&p.extra.color)||'',time:Date.parse(p.occurredAt)||Date.now(),channel:'',isAction:false},renderedText:p.message||''};break;
default:l='event';e={type:p.type,name:n,amount:amount(p),message:p.message||''}}
if(p.test&&l!=='message')e.isTest=true;fire('onEventReceived',{listener:l,event:e})}};
window.SE_API={store:{set(k,v){store[k]=v;parent.postMessage({type:'streamforge:store:set',key:String(k).slice(0,64),value:v},'*');window.__sfCompat.store(k,v)},get(k){return Promise.resolve(store[k]===undefined?null:store[k])}},
counters:{get(name){const v=lastState&&lastState.vars['counter.'+name];return Promise.resolve({counter:name,value:Number(v)||0})}},
sanitize(o){return Promise.resolve({result:{message:(o&&o.message)||''},skip:false})},
cheerFilter(m){return Promise.resolve(String(m||'').replace(/\\b[a-z]+\\d+\\b/gi,'').replace(/\\s+/g,' ').trim())},
setField(k,v){fieldData[k]=v},getOverlayStatus(){return{isEditorMode:false,muted:false}},resumeQueue(){}};
setTimeout(load,800);
})();`;

export interface FrameOptions {
  code: CustomCode;
  /** Base URL per i file del pacchetto (img/src relativi), già autorizzata dal token. */
  packageBase: string | null;
  /** Domini a cui è consentito collegarsi (concessi dall'utente). */
  allowHosts: string[];
  /** Nonce degli script inline della pagina generata. */
  nonce: string;
}

/** `self` = origine assoluta del server (es. http://umbrel.local:3990): in una sandbox 'self' non è affidabile. */
export function frameCsp(o: FrameOptions, self: string): string {
  const hosts = o.allowHosts.map((h) => `https://${h}`).join(' ');
  return [
    "default-src 'none'",
    // La pagina è già isolata (sandbox, origine opaca): gli script inline dei widget sono ammessi.
    `script-src 'unsafe-inline' ${o.packageBase ? self : ''} ${hosts}`.replace(/\s+/g, ' ').trim(),
    `style-src 'unsafe-inline' ${self} ${hosts}`.trim(),
    `img-src data: blob: ${self} ${hosts}`.trim(),
    `media-src data: blob: ${self} ${hosts}`.trim(),
    `font-src data: ${self} ${hosts}`.trim(),
    `connect-src ${hosts || "'none'"}`,
    "frame-src 'none'",
    "object-src 'none'",
    // F-01: il <base> che punta alla cartella del pacchetto è ammesso; qualunque altro è bloccato.
    // Gli spazi e i ';' non possono comparire (token, id e percorso del pacchetto sono codificati).
    `base-uri ${o.packageBase && /^[^\s;,']+$/.test(o.packageBase) ? o.packageBase : "'none'"}`,
    "form-action 'none'",
    'sandbox allow-scripts',
  ].join('; ');
}

export function buildFrameHtml(o: FrameOptions): string {
  const c = o.code;
  const html = applyFields(c.html ?? '', c.fields, 'html');
  const css = applyFields(c.css ?? '', c.fields, 'css');
  const js = applyFields(c.js ?? '', c.fields, 'js');
  const fieldsJson = JSON.stringify(c.fields ?? {}).replace(/</g, '\\u003c');
  const base = o.packageBase ? `<base href="${esc(o.packageBase)}">` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">${base}<style>html,body{margin:0;background:transparent;overflow:hidden;width:100%;height:100%}${css.replace(/<\/style/gi, '<\\/style')}</style>
<script nonce="${o.nonce}">${BRIDGE.replace('__FIELDS__', fieldsJson)}</script>${c.compat === 'streamelements' ? `<script nonce="${o.nonce}">${SE_SHIM}</script>` : ''}</head><body>${html}<script nonce="${o.nonce}">try{${js.replace(/<\/script/gi, '<\\/script')}}catch(e){document.body.dataset.sfError=String(e&&e.message||e)}</script></body></html>`;
}
