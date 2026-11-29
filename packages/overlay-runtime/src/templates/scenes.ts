import { anim } from '../doc.ts';
import { F, ICONS, box, conic, doc, glow, lin, particles, rad, sh, svg, text, tint, widget, type Template } from './kit.ts';

// Scene complete (Starting Soon, BRB, Ending, Just Chatting) e widget (goal, classifiche, feed,
// chat, now playing, cornici, banner, countdown, widget personalizzato).

const T = (meta: Template['meta'], build: Template['build']): Template => ({ meta, build });

const sunStripes = '<svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fde047"/><stop offset=".55" stop-color="#fb7185"/><stop offset="1" stop-color="#a21caf"/></linearGradient><clipPath id="c"><circle cx="100" cy="100" r="96"/></clipPath></defs><g clip-path="url(#c)"><rect width="200" height="200" fill="url(#s)"/><rect y="118" width="200" height="6" fill="#1e0533"/><rect y="138" width="200" height="9" fill="#1e0533"/><rect y="160" width="200" height="12" fill="#1e0533"/><rect y="184" width="200" height="16" fill="#1e0533"/></g></svg>';
const perspectiveGrid = '<svg viewBox="0 0 1920 420" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg"><g stroke="#f0abfc" stroke-width="2" opacity=".7">' + Array.from({ length: 21 }, (_, i) => `<line x1="${960 + (i - 10) * 40}" y1="0" x2="${960 + (i - 10) * 260}" y2="420"/>`).join('') + Array.from({ length: 9 }, (_, i) => `<line x1="0" y1="${Math.round(420 * (i / 8) ** 1.8)}" x2="1920" y2="${Math.round(420 * (i / 8) ** 1.8)}"/>`).join('') + '</g></svg>';
const filmGrain = '<svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" stitchTiles="stitch"/></filter><rect width="200" height="200" filter="url(#n)" opacity=".35"/></svg>';
const hudCorner = '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><path d="M2 40V2h38M60 2h38v38M98 60v38H60M40 98H2V60" fill="none" stroke="#5eead4" stroke-width="3"/></svg>';
const shapesSvg = '<svg viewBox="0 0 400 400" xmlns="http://www.w3.org/2000/svg"><circle cx="90" cy="110" r="60" fill="#f97316"/><rect x="220" y="60" width="120" height="120" rx="24" fill="#6366f1" transform="rotate(18 280 120)"/><path d="M120 330l70-120 70 120z" fill="#14b8a6"/><circle cx="320" cy="300" r="34" fill="none" stroke="#f43f5e" stroke-width="14"/></svg>';

export const SCENE_TEMPLATES: Template[] = [
  T({ id: 'sunset-drive-starting', name: 'Sunset Drive — Starting Soon', description: 'Synthwave: sole a strisce, griglia in prospettiva che scorre e countdown.', style: 'synthwave', category: 'scene', events: [], tags: ['starting soon', 'countdown', 'synthwave'], aspect: '16:9' }, () =>
    doc([
      box('Cielo', { x: 0, y: 0, w: 1920, h: 1080 }, { gradient: lin(180, '#12002b', '#3b0764', '#be185d') }),
      svg('Sole', { x: 710, y: 170, w: 500, h: 500 }, sunStripes, { anim: anim('fade', 'breathe', 'fade', { loopMs: 6000, intensity: 0.4 }) }),
      box('Orizzonte', { x: 0, y: 640, w: 1920, h: 440 }, { gradient: lin(180, '#1e0533', '#05010d') }),
      svg('Griglia', { x: 0, y: 660, w: 1920, h: 420 }, perspectiveGrid, { anim: anim('fade', 'scanline', 'fade', { loopMs: 1600 }), style: { shadows: glow('#f0abfc55', 8) } }),
      text('Titolo', { x: 0, y: 70, w: 1920, h: 120 }, 'STARTING SOON', { fontFamily: F.tech, fontSize: 96, fontWeight: 900, align: 'center', letterSpacing: 14, textGradient: lin(180, '#fef9c3', '#f472b6'), textShadow: '0 0 30px #f472b6' }, { anim: anim('reveal-cinematic', 'neon-pulse', 'fade', { loopMs: 3000 }) }),
      widget('Countdown', { x: 760, y: 900, w: 400, h: 100 }, { type: 'countdown', durationSec: 300, label: 'inizio tra' }, { fontFamily: F.tech, fontSize: 64, fontWeight: 800, color: '#fde68a', align: 'center', textShadow: '0 0 20px #fb7185' }),
    ]),
  ),

  T({ id: 'match-pause-brb', name: 'Match Pause — Be Right Back', description: 'Esports: pannelli diagonali, barra di caricamento e ultimi eventi.', style: 'esports', category: 'scene', events: [], tags: ['brb', 'pausa', 'esports'], aspect: '16:9' }, () =>
    doc([
      box('Fondo', { x: 0, y: 0, w: 1920, h: 1080 }, { gradient: lin(120, '#020617', '#0f172a', '#1e1b4b') }),
      box('Diagonale 1', { x: -200, y: 300, w: 1400, h: 220 }, { gradient: lin(90, '#ef4444', '#f97316'), shape: 'parallelogram' }, { rotation: -8, anim: anim('slide-right', 'none', 'slide-left') }),
      box('Diagonale 2', { x: 700, y: 520, w: 1500, h: 140 }, { fill: '#e2e8f0', shape: 'parallelogram' }, { rotation: -8, anim: anim('slide-left', 'none', 'slide-right', { delay: 150 }) }),
      text('Titolo', { x: 140, y: 330, w: 1200, h: 150 }, 'BE RIGHT BACK', { fontFamily: F.tech, fontSize: 110, fontWeight: 900, uppercase: true, italic: true, textShadow: '6px 6px 0 #7f1d1d' }, { rotation: -8, anim: anim('slide-right', 'none', 'fade', { delay: 200 }) }),
      text('Sotto', { x: 860, y: 548, w: 1200, h: 80 }, 'pausa tecnica · torniamo subito', { fontFamily: F.display, fontSize: 42, fontWeight: 800, color: '#0f172a', uppercase: true }, { rotation: -8, anim: anim('slide-left', 'none', 'fade', { delay: 300 }) }),
      box('Barra vuota', { x: 560, y: 860, w: 800, h: 14 }, { fill: '#ffffff22', radius: 7 }),
      box('Barra piena', { x: 560, y: 860, w: 800, h: 14 }, { gradient: lin(90, '#ef4444', '#f97316'), radius: 7 }, { anim: anim('reveal-wipe', 'shimmer', 'fade', { enterMs: 4000 }) }),
      widget('Ultimi', { x: 560, y: 900, w: 800, h: 60 }, { type: 'ticker', items: ['Ultimo follower: {{latestFollower}}', 'Ultimo abbonato: {{latestSub}}', 'Ultima donazione: {{latestDonation}}'], intervalMs: 4000 }, { fontSize: 26, fontWeight: 700, align: 'center', color: '#cbd5e1' }),
    ]),
  ),

  T({ id: 'final-credits-ending', name: 'Final Credits — Stream Ending', description: 'Cinematic: bande nere, grana della pellicola e ringraziamenti che scorrono.', style: 'cinematic', category: 'scene', events: [], tags: ['ending', 'credits', 'film'], aspect: '16:9' }, () =>
    doc([
      box('Fondo', { x: 0, y: 0, w: 1920, h: 1080 }, { gradient: rad('#292524', '#0c0a09') }),
      svg('Grana', { x: 0, y: 0, w: 1920, h: 1080 }, filmGrain, { opacity: 0.5, anim: anim('none', 'glitch', 'none', { intensity: 0.15, loopMs: 500 }) }),
      box('Banda alta', { x: 0, y: 0, w: 1920, h: 130 }, { fill: '#000' }, { anim: anim('slide-down', 'none', 'slide-up', { enterMs: 1400 }) }),
      box('Banda bassa', { x: 0, y: 950, w: 1920, h: 130 }, { fill: '#000' }, { anim: anim('slide-up', 'none', 'slide-down', { enterMs: 1400 }) }),
      text('Titolo', { x: 0, y: 300, w: 1920, h: 140 }, 'Grazie per la visione', { fontFamily: F.serif, fontSize: 96, fontWeight: 500, align: 'center', letterSpacing: 2, color: '#fafaf9' }, { anim: anim('reveal-cinematic', 'none', 'fade', { enterMs: 2200 }) }),
      text('Sotto', { x: 0, y: 450, w: 1920, h: 60 }, 'alla prossima live', { fontSize: 30, fontWeight: 400, align: 'center', letterSpacing: 16, uppercase: true, color: '#a8a29e' }, { anim: anim('fade', 'none', 'fade', { delay: 1400, enterMs: 1600 }) }),
      widget('Titoli di coda', { x: 560, y: 560, w: 800, h: 360 }, { type: 'recent-events', max: 8, label: 'Hanno reso speciale la live' }, { fontFamily: F.serif, fontSize: 30, align: 'center', color: '#e7e5e4' }, { anim: anim('fade', 'none', 'fade', { delay: 2000 }) }),
    ]),
  ),

  T({ id: 'shapes-talk-chatting', name: 'Shapes Talk — Just Chatting', description: 'Abstract motion: forme geometriche fluttuanti, spazio per la webcam e chat.', style: 'abstract-motion', category: 'scene', events: [], tags: ['just chatting', 'forme'], aspect: '16:9' }, () =>
    doc([
      box('Fondo', { x: 0, y: 0, w: 1920, h: 1080 }, { fill: '#fef3c7' }),
      svg('Forme A', { x: 40, y: 40, w: 420, h: 420 }, shapesSvg, { anim: anim('zoom', 'float', 'fade', { loopMs: 7000 }) }),
      svg('Forme B', { x: 1500, y: 640, w: 380, h: 380 }, shapesSvg, { rotation: 140, anim: anim('zoom', 'wobble', 'fade', { loopMs: 9000, intensity: 0.5 }) }),
      box('Webcam', { x: 520, y: 140, w: 960, h: 540 }, { fill: '#00000000', borderColor: '#1c1917', borderWidth: 10, radius: 40, shadows: [sh(18, 18, 0, '#1c1917')] }, { anim: anim('spring-pop', 'none', 'zoom') }),
      text('Titolo', { x: 520, y: 720, w: 960, h: 110 }, 'JUST CHATTING', { fontFamily: F.display, fontSize: 92, fontWeight: 900, color: '#1c1917', align: 'center' }, { anim: anim('elastic', 'none', 'fade', { delay: 200 }) }),
      widget('Chat', { x: 1500, y: 100, w: 380, h: 520 }, { type: 'chat', max: 8 }, { fontSize: 22, color: '#1c1917', fill: '#ffffffcc', radius: 24, padding: 16 }),
    ]),
  ),

  T({ id: 'hud-goal-bar', name: 'HUD Goal Bar', description: 'Sci-fi HUD: barra segmentata con angoli tecnici e percentuale animata.', style: 'scifi-hud', category: 'goal', events: ['follow', 'sub', 'donation'], tags: ['goal', 'hud'], aspect: '16:9' }, () =>
    doc([
      svg('Angoli', { x: 560, y: 40, w: 800, h: 130 }, hudCorner.replace('viewBox="0 0 100 100"', 'viewBox="0 0 100 100" preserveAspectRatio="none"'), { anim: anim('zoom', 'neon-pulse', 'fade', { loopMs: 3000 }) }),
      widget('Obiettivo', { x: 590, y: 60, w: 740, h: 90 }, { type: 'goal', metric: 'follows', target: 100, label: 'OBIETTIVO FOLLOWER' }, { fontFamily: F.tech, fontSize: 22, color: '#ccfbf1', fill: '#042f2e', gradient: lin(90, '#14b8a6', '#5eead4'), borderColor: '#5eead4', radius: 2, shadows: glow('#5eead455', 10) }),
    ]),
  ),

  T({ id: 'synth-follower-goal', name: 'Retrowave Follower Goal', description: 'Obiettivo follower con barra al neon sfumata e scintille al traguardo.', style: 'synthwave', category: 'goal', events: ['follow'], tags: ['goal', 'follower'], aspect: '16:9' }, () =>
    doc([
      box('Capsula', { x: 610, y: 950, w: 700, h: 90 }, { fill: '#1e0533dd', radius: 45, borderColor: '#f472b6', borderWidth: 2, shadows: glow('#f472b666', 14) }),
      widget('Obiettivo', { x: 640, y: 962, w: 640, h: 66 }, { type: 'goal', metric: 'follows', target: 50, label: 'Follower di oggi' }, { fontFamily: F.display, fontSize: 22, color: '#fff', fill: '#ffffff18', gradient: lin(90, '#fde047', '#f472b6', '#a855f7'), radius: 33 }),
    ]),
  ),

  T({ id: 'gold-donation-goal', name: 'Gilded Donation Goal', description: 'Obiettivo donazioni in nero e oro con importo raccolto e target.', style: 'dark-luxury', category: 'goal', events: ['donation'], tags: ['goal', 'donazioni', 'oro'], aspect: '16:9' }, () =>
    doc([
      box('Cornice', { x: 1380, y: 40, w: 500, h: 150 }, { gradient: lin(160, '#0c0a09', '#1c1917'), borderColor: '#c8a24a', borderWidth: 1.5 }),
      svg('Trofeo', { x: 1400, y: 60, w: 50, h: 50 }, tint(ICONS.trophy, '#e7c873')),
      widget('Obiettivo', { x: 1400, y: 110, w: 460, h: 64 }, { type: 'goal', metric: 'donations', target: 500, label: 'Raccolta fondi' }, { fontFamily: F.serif, fontSize: 22, color: '#f8e3a1', fill: '#ffffff10', gradient: lin(90, '#b88a2f', '#f8e3a1', '#b88a2f'), radius: 2 }),
      text('Titolo', { x: 1460, y: 58, w: 400, h: 50 }, 'Obiettivo della live', { fontFamily: F.serif, fontSize: 26, italic: true, color: '#e7c873' }),
    ]),
  ),

  T({ id: 'esports-sub-goal', name: 'Team Sub Goal', description: 'Obiettivo abbonati stile esports con blocchi inclinati.', style: 'esports', category: 'goal', events: ['sub'], tags: ['goal', 'abbonati'], aspect: '16:9' }, () =>
    doc([
      box('Etichetta', { x: 40, y: 980, w: 260, h: 70 }, { gradient: lin(90, '#ef4444', '#f97316'), shape: 'parallelogram' }),
      text('Testo', { x: 60, y: 980, w: 230, h: 70 }, 'SUB GOAL', { fontFamily: F.tech, fontSize: 30, fontWeight: 900, italic: true }),
      widget('Obiettivo', { x: 300, y: 990, w: 620, h: 50 }, { type: 'goal', metric: 'subs', target: 25 }, { fontFamily: F.tech, fontSize: 22, fill: '#0f172a', gradient: lin(90, '#f97316', '#fde047'), radius: 0, color: '#fff' }),
    ]),
  ),

  T({ id: 'mono-chat', name: 'Mono Chat', description: 'Chat monocromatica: righe nette, nomi in maiuscoletto, nessuna distrazione.', style: 'monochrome', category: 'chat', events: ['chat_message'], tags: ['chat', 'minimal'], aspect: '16:9' }, () =>
    doc([widget('Chat', { x: 1440, y: 360, w: 440, h: 680 }, { type: 'chat', max: 10 }, { fontFamily: F.mono, fontSize: 22, color: '#fafafa', fill: '#0a0a0acc', radius: 0, padding: 18, borderColor: '#fafafa', borderWidth: 1 })]),
  ),

  T({ id: 'rgb-event-feed', name: 'RGB Event Feed', description: 'Feed degli eventi con bordo RGB che scorre: follow, sub, donazioni, raid.', style: 'rgb-gaming', category: 'event-feed', events: ['follow', 'sub', 'donation', 'raid', 'bits'], tags: ['feed', 'rgb'], aspect: '16:9' }, () =>
    doc([
      box('Bordo RGB', { x: 36, y: 36, w: 428, h: 448 }, { gradient: conic(0, '#ff0040', '#ffcc00', '#00ff88', '#00c8ff', '#a000ff', '#ff0040'), radius: 20 }, { anim: anim('none', 'rgb-cycle', 'none', { loopMs: 4000 }) }),
      widget('Feed', { x: 40, y: 40, w: 420, h: 440 }, { type: 'event-feed', max: 6, events: ['follow', 'sub', 'resub', 'gift_sub', 'donation', 'bits', 'raid'] }, { fontFamily: F.display, fontSize: 22, color: '#fff', fill: '#0b0b12', radius: 18, padding: 18 }),
    ]),
  ),

  T({ id: 'hud-recent-events', name: 'Telemetry Recent Events', description: 'Ultimi eventi come telemetria HUD: icone, orari e colonne allineate.', style: 'scifi-hud', category: 'recent-events', events: ['follow', 'sub', 'donation', 'raid'], tags: ['recenti', 'hud'], aspect: '16:9' }, () =>
    doc([
      svg('Angoli', { x: 1460, y: 40, w: 420, h: 360 }, hudCorner.replace('viewBox="0 0 100 100"', 'viewBox="0 0 100 100" preserveAspectRatio="none"')),
      widget('Recenti', { x: 1480, y: 60, w: 380, h: 320 }, { type: 'recent-events', max: 6, label: 'TELEMETRIA' }, { fontFamily: F.mono, fontSize: 20, color: '#ccfbf1' }),
    ]),
  ),

  T({ id: 'clean-leaderboard', name: 'Clean Leaderboard', description: 'Classifica dei punti interni: podio con medaglie e barre proporzionali.', style: 'clean-modern', category: 'leaderboard', events: [], tags: ['classifica', 'punti'], aspect: '16:9' }, () =>
    doc([widget('Classifica', { x: 1460, y: 300, w: 420, h: 420 }, { type: 'leaderboard', max: 5, label: 'Classifica punti' }, { fontFamily: F.display, fontSize: 24, color: '#0f172a', fill: '#ffffffee', radius: 24, padding: 22, shadows: [sh(0, 20, 50, '#0004')] })]),
  ),

  T({ id: 'clean-top-donor', name: 'Top Donor Card', description: 'Scheda del miglior donatore della sessione, aggiornata in tempo reale.', style: 'clean-modern', category: 'top-donor', events: ['donation'], tags: ['donatore', 'top'], aspect: '16:9' }, () =>
    doc([
      box('Scheda', { x: 40, y: 40, w: 460, h: 130 }, { fill: '#ffffff', radius: 22, shadows: [sh(0, 16, 40, '#0005')] }),
      svg('Corona', { x: 64, y: 70, w: 70, h: 70 }, tint(ICONS.crown, '#f59e0b')),
      text('Etichetta', { x: 150, y: 58, w: 330, h: 34 }, 'Top donor della live', { fontSize: 20, fontWeight: 600, color: '#64748b' }),
      text('Nome', { x: 150, y: 90, w: 330, h: 56 }, '{{topDonor}}', { fontFamily: F.display, fontSize: 32, fontWeight: 800, color: '#0f172a' }, { anim: anim('none', 'none', 'none') }),
    ]),
  ),

  T({ id: 'glass-now-playing', name: 'Glass Now Playing', description: 'Music player in vetro con disco che gira ed equalizzatore animato (legge la variabile nowPlaying).', style: 'glassmorphism', category: 'now-playing', events: [], tags: ['musica', 'now playing'], aspect: '16:9' }, () =>
    doc([
      box('Pannello', { x: 40, y: 940, w: 620, h: 110 }, { fill: '#0f172a66', backdropBlur: 22, radius: 55, borderColor: '#ffffff40', borderWidth: 1 }),
      box('Disco', { x: 54, y: 952, w: 86, h: 86 }, { gradient: conic(0, '#1e293b', '#475569', '#1e293b', '#475569', '#1e293b'), radius: 999, borderColor: '#94a3b8', borderWidth: 2 }, { anim: anim('none', 'spin', 'none', { loopMs: 3000 }) }),
      svg('Nota', { x: 80, y: 978, w: 34, h: 34 }, tint(ICONS.music, '#e2e8f0')),
      widget('Brano', { x: 160, y: 960, w: 420, h: 70 }, { type: 'now-playing', variable: 'nowPlaying', label: 'In riproduzione' }, { fontSize: 24, fontWeight: 700, color: '#f8fafc' }),
      ...[0, 1, 2, 3].map((i) => box(`EQ ${i + 1}`, { x: 600 + i * 12, y: 970, w: 8, h: 50 }, { fill: '#a5b4fc', radius: 4 }, { anim: anim('none', 'pulse', 'none', { loopMs: 500 + i * 130, intensity: 1.6 }) })),
    ]),
  ),

  T({ id: 'neon-webcam-frame', name: 'Neon Webcam Frame', description: 'Cornice webcam al neon con angoli che pulsano e targhetta del nome.', style: 'neon', category: 'webcam-frame', events: [], tags: ['webcam', 'cornice'], aspect: '16:9' }, () =>
    doc([
      box('Cornice', { x: 1360, y: 640, w: 520, h: 360 }, { borderColor: '#22d3ee', borderWidth: 6, radius: 26, shadows: glow('#22d3ee', 14) }, { anim: anim('zoom', 'neon-pulse', 'fade', { loopMs: 2400 }) }),
      box('Targa', { x: 1400, y: 970, w: 300, h: 56 }, { fill: '#0b1220', borderColor: '#f472b6', borderWidth: 3, radius: 28, shadows: glow('#f472b6', 10) }),
      text('Nome', { x: 1400, y: 970, w: 300, h: 56 }, '{{var.streamer}}', { fontFamily: F.display, fontSize: 26, fontWeight: 800, align: 'center', color: '#fdf2f8' }),
    ], { variables: [{ key: 'streamer', label: 'Nome sulla targa', type: 'text', value: 'Il tuo nome' }] }),
  ),

  T({ id: 'minimal-social-banner', name: 'Minimal Social Banner', description: 'Banner dei social che ruota tra i tuoi profili con transizione morbida.', style: 'minimal-premium', category: 'banner', events: [], tags: ['social', 'banner'], aspect: '16:9' }, () =>
    doc([
      box('Linea', { x: 760, y: 1010, w: 400, h: 1.5 }, { fill: '#fafaf9aa' }),
      widget('Social', { x: 560, y: 950, w: 800, h: 56 }, { type: 'social-rotator', items: ['twitch.tv/tuonome', 'youtube.com/@tuonome', 'instagram.com/tuonome', 'discord.gg/tuoinvito'], intervalMs: 5000 }, { fontSize: 28, fontWeight: 500, letterSpacing: 3, align: 'center', color: '#fafaf9' }),
    ]),
  ),

  T({ id: 'futuristic-sponsor-banner', name: 'Sponsor Ticker', description: 'Banner sponsor futuristico con testo scorrevole e logo (sostituisci l’immagine).', style: 'futuristic', category: 'banner', events: [], tags: ['sponsor', 'ticker'], aspect: '16:9' }, () =>
    doc([
      box('Barra', { x: 0, y: 1020, w: 1920, h: 60 }, { gradient: lin(90, '#0c4a6e', '#312e81') }, { anim: anim('slide-up', 'light-sweep', 'slide-down', { loopMs: 4000 }) }),
      box('Logo', { x: 0, y: 1010, w: 240, h: 70 }, { fill: '#e0f2fe', shape: 'parallelogram' }),
      text('Sponsor', { x: 20, y: 1010, w: 200, h: 70 }, '{{var.sponsor}}', { fontFamily: F.tech, fontSize: 26, fontWeight: 900, color: '#0c4a6e', align: 'center' }),
      widget('Ticker', { x: 260, y: 1020, w: 1640, h: 60 }, { type: 'ticker', items: ['{{var.claim}}', 'Codice sconto: {{var.code}}'], intervalMs: 6000 }, { fontFamily: F.display, fontSize: 26, fontWeight: 600, color: '#e0f2fe' }),
    ], { variables: [
      { key: 'sponsor', label: 'Nome sponsor', type: 'text', value: 'SPONSOR' },
      { key: 'claim', label: 'Messaggio', type: 'text', value: 'Il tuo messaggio promozionale qui' },
      { key: 'code', label: 'Codice', type: 'text', value: 'STREAM10' },
    ] }),
  ),

  T({ id: 'arcade-countdown', name: 'Arcade Countdown', description: 'Countdown pixel con lampeggio “INSERT COIN” per pause e attese.', style: 'retro-arcade', category: 'countdown', events: [], tags: ['countdown', 'pixel'], aspect: '16:9' }, () =>
    doc([
      box('Schermo', { x: 660, y: 380, w: 600, h: 320 }, { fill: '#0b0820', borderColor: '#22d3ee', borderWidth: 8, shadows: [sh(10, 10, 0, '#db2777')] }, { anim: anim('none', 'scanline', 'none', { loopMs: 2000 }) }),
      widget('Countdown', { x: 680, y: 420, w: 560, h: 160 }, { type: 'countdown', durationSec: 600 }, { fontFamily: F.pixel, fontSize: 80, color: '#fef08a', align: 'center', textShadow: '6px 6px 0 #db2777' }),
      text('Coin', { x: 680, y: 600, w: 560, h: 60 }, 'INSERT COIN', { fontFamily: F.pixel, fontSize: 26, color: '#86efac', align: 'center', fontWeight: 400 }, { anim: anim('none', 'pulse', 'none', { loopMs: 900, intensity: 1.5 }) }),
    ]),
  ),

  T({ id: 'organic-clock-widget', name: 'Organic Clock (widget personalizzato)', description: 'Esempio di Custom Widget: HTML/CSS/JS modificabili, orologio con onde fluide su canvas.', style: 'organic', category: 'custom-widget', events: [], tags: ['codice', 'widget', 'orologio'], aspect: '16:9' }, () =>
    doc([
      {
        ...widgetCustom(),
      },
    ]),
  ),

  T({ id: 'synthwave-vertical-alert', name: 'Vertical Synth Alert (9:16)', description: 'Alert verticale per Shorts/TikTok: sole synthwave e nome in grande.', style: 'synthwave', category: 'multi-alert', events: ['follow', 'sub', 'donation'], tags: ['verticale', '9:16'], aspect: '9:16' }, () =>
    doc([
      {
        ...box('Alert', { x: 90, y: 300, w: 900, h: 700 }, {}, { kind: 'group', bind: { show: 'event', events: ['follow', 'sub', 'donation'] }, anim: anim('zoom', 'none', 'fade') }),
        children: [
          svg('Sole', { x: 250, y: 0, w: 400, h: 400 }, sunStripes, { anim: anim('reveal-cinematic', 'breathe', 'fade', { intensity: 0.4 }) }),
          text('Etichetta', { x: 0, y: 420, w: 900, h: 60 }, '{{label}}', { fontFamily: F.tech, fontSize: 40, letterSpacing: 8, uppercase: true, align: 'center', color: '#fde68a' }, { anim: anim('slide-up', 'none', 'fade', { delay: 200 }) }),
          text('Nome', { x: 0, y: 490, w: 900, h: 140 }, '{{user}}', { fontFamily: F.tech, fontSize: 96, fontWeight: 900, align: 'center', textGradient: lin(180, '#fef9c3', '#f472b6'), textShadow: '0 0 30px #f472b6' }, { anim: anim('spring-pop', 'neon-pulse', 'fade', { delay: 300 }) }),
          text('Importo', { x: 0, y: 630, w: 900, h: 60 }, '{{amount}}', { fontFamily: F.display, fontSize: 44, fontWeight: 800, align: 'center' }, { anim: anim('fade', 'none', 'fade', { delay: 500 }) }),
        ],
      },
      particles('Stelle', { x: 0, y: 0, w: 1080, h: 1920 }, { count: 50, color: '#fde68a,#f9a8d4', shape: 'star', speed: 0.4, direction: 'drift', size: 6 }),
    ], { width: 1080, height: 1920, alertSound: 'synth:riser' }),
  ),

  T({ id: 'square-raid-badge', name: 'Raid Badge (1:1)', description: 'Badge quadrato per layout 1:1: il nome del raider entra con un colpo di scena.', style: 'clean-modern', category: 'raid-alert', events: ['raid'], tags: ['quadrato', '1:1', 'raid'], aspect: '1:1' }, () =>
    doc([
      {
        ...box('Alert', { x: 140, y: 140, w: 800, h: 800 }, {}, { kind: 'group', bind: { show: 'event', events: ['raid'] }, anim: anim('spring-pop', 'none', 'zoom') }),
        children: [
          box('Disco', { x: 0, y: 0, w: 800, h: 800 }, { gradient: rad('#ffffff', '#e0e7ff'), radius: 999, shadows: [sh(0, 30, 80, '#0006')] }),
          svg('Razzo', { x: 300, y: 120, w: 200, h: 200 }, tint(ICONS.rocket, '#4f46e5'), { anim: anim('slide-up', 'float', 'fade', { delay: 200 }) }),
          text('Nome', { x: 60, y: 360, w: 680, h: 130 }, '{{user}}', { fontFamily: F.display, fontSize: 90, fontWeight: 900, align: 'center', color: '#1e1b4b' }, { anim: anim('elastic', 'none', 'fade', { delay: 300 }) }),
          text('Spettatori', { x: 60, y: 500, w: 680, h: 70 }, 'arriva con {{viewers}} spettatori', { fontSize: 40, fontWeight: 600, align: 'center', color: '#4338ca' }, { anim: anim('fade', 'none', 'fade', { delay: 500 }) }),
        ],
      },
    ], { width: 1080, height: 1080, alertSound: 'synth:drumroll' }),
  ),
];

function widgetCustom() {
  const html = '<div class="wrap"><canvas id="waves"></canvas><div class="time" id="time">--:--</div><div class="label">{{label}}</div></div>';
  const css = '.wrap{position:relative;width:100%;height:100%;border-radius:40px;overflow:hidden;background:linear-gradient(140deg,{{colorA}},{{colorB}});font-family:system-ui,sans-serif}canvas{position:absolute;inset:0;width:100%;height:100%}.time{position:absolute;inset:0;display:grid;place-items:center;font-size:120px;font-weight:800;color:#fff;text-shadow:0 6px 30px #0006}.label{position:absolute;left:0;right:0;bottom:28px;text-align:center;color:#ffffffcc;font-size:28px;letter-spacing:6px;text-transform:uppercase}';
  const js =
    "const c=document.getElementById('waves');const x=c.getContext('2d');function size(){c.width=c.clientWidth;c.height=c.clientHeight}size();addEventListener('resize',size);let t=0;function draw(){t+=0.012;x.clearRect(0,0,c.width,c.height);for(let k=0;k<3;k++){x.beginPath();for(let i=0;i<=c.width;i+=8){const y=c.height*(0.55+k*0.1)+Math.sin(i/120+t*(1+k*0.4))*18*(k+1);i?x.lineTo(i,y):x.moveTo(i,y)}x.lineTo(c.width,c.height);x.lineTo(0,c.height);x.fillStyle='rgba(255,255,255,'+(0.08+k*0.05)+')';x.fill()}requestAnimationFrame(draw)}draw();function tick(){const d=new Date();document.getElementById('time').textContent=String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0')}tick();setInterval(tick,1000);StreamForge.on('event',e=>{document.querySelector('.label').textContent=(e.displayName||'')+' · '+e.type;setTimeout(()=>{document.querySelector('.label').textContent=StreamForge.fields.label},5000)});";
  return box('Widget orologio', { x: 1400, y: 40, w: 480, h: 300 }, {}, {
    kind: 'custom',
    custom: {
      html,
      css,
      js,
      compat: 'none',
      allowNetwork: [],
      fields: {
        label: { type: 'text', label: 'Etichetta', value: 'ora locale' },
        colorA: { type: 'colorpicker', label: 'Colore 1', value: '#0d9488' },
        colorB: { type: 'colorpicker', label: 'Colore 2', value: '#4f46e5' },
      },
    },
  });
}


