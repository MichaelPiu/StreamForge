import { anim } from '../doc.ts';
import { ALERT, F, ICONS, alertGroup, box, conic, doc, glow, lin, particles, rad, sh, svg, text, tint, type Template } from './kit.ts';

// Template di alert. Ogni composizione è originale e diversa dalle altre (forma, tipografia,
// animazioni): non sono varianti di colore dello stesso layout.

const T = (meta: Template['meta'], build: Template['build']): Template => ({ meta, build });

export const ALERT_TEMPLATES: Template[] = [
  T({ id: 'liquid-glass-follow', name: 'Liquid Glass Follow', description: 'Capsula di vetro liquido con riflesso che scorre e bolle che si fondono.', style: 'liquid-glass', category: 'follower-alert', events: ['follow'], tags: ['vetro', 'morbido', 'luce'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['follow'], { x: 560, y: 70, w: 800, h: 200 }, [
        box('Bolla viola', { x: 40, y: 10, w: 220, h: 180 }, { gradient: rad('#a78bfaee', '#7c3aed00'), shape: 'blob', blur: 6 }, { anim: anim('liquid', 'liquid', 'fade', { loopMs: 6000 }) }),
        box('Bolla ciano', { x: 560, y: 20, w: 200, h: 170 }, { gradient: rad('#67e8f9dd', '#06b6d400'), shape: 'blob', blur: 6 }, { anim: anim('liquid', 'liquid', 'fade', { loopMs: 7000, delay: 120 }) }),
        box('Vetro', { x: 0, y: 30, w: 800, h: 140 }, { fill: '#ffffff1f', backdropBlur: 22, backdropSaturate: 180, radius: 70, borderColor: '#ffffff55', borderWidth: 1.5, shadows: [sh(0, 20, 60, '#0006'), sh(0, 1, 0, '#ffffffaa', 0, true)] }, { anim: anim('liquid', 'light-sweep', 'blur-in', { loopMs: 3200 }) }),
        svg('Cuore', { x: 44, y: 62, w: 76, h: 76 }, tint(ICONS.heart, '#fff'), { anim: anim('spring-pop', 'pulse', 'zoom', { delay: 200 }) }),
        text('Etichetta', { x: 140, y: 52, w: 620, h: 36 }, '{{label}}', { fontSize: 22, fontWeight: 600, color: '#ffffffcc', letterSpacing: 3, uppercase: true }, { anim: anim('slide-left', 'none', 'fade', { delay: 250 }) }),
        text('Nome', { x: 140, y: 86, w: 620, h: 62 }, '{{user}}', { fontSize: 46, fontWeight: 800, textShadow: '0 2px 18px #0008' }, { anim: anim('typewriter', 'none', 'fade', { delay: 350, enterMs: 900 }) }),
      ], 'liquid', 'blur-in'),
    ], { alertSound: 'synth:sparkle' }),
  ),

  T({ id: 'frost-panel-sub', name: 'Frost Panel Subscriber', description: 'Pannello glassmorphism con sfere di colore, contatore dei mesi e coriandoli.', style: 'glassmorphism', category: 'subscriber-alert', events: ['sub', 'resub'], tags: ['glass', 'confetti'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['sub', 'resub'], { x: 610, y: 60, w: 700, h: 330 }, [
        box('Sfera rosa', { x: -40, y: -20, w: 260, h: 260 }, { gradient: rad('#f472b6', '#f472b600'), radius: 999 }, { anim: anim('zoom', 'float', 'fade', { loopMs: 5000 }) }),
        box('Sfera blu', { x: 470, y: 120, w: 260, h: 260 }, { gradient: rad('#60a5fa', '#60a5fa00'), radius: 999 }, { anim: anim('zoom', 'float', 'fade', { loopMs: 6000, delay: 150 }) }),
        box('Pannello', { x: 40, y: 30, w: 620, h: 270 }, { fill: '#0f172a55', backdropBlur: 26, radius: 28, borderColor: '#ffffff40', borderWidth: 1, shadows: [sh(0, 30, 80, '#0008')] }, { anim: anim('tilt-3d', 'none', 'flip-3d') }),
        particles('Coriandoli', { x: 40, y: 0, w: 620, h: 330 }, { count: 60, color: '#f9a8d4,#93c5fd,#fde68a', shape: 'square', speed: 1, direction: 'burst', size: 8 }),
        svg('Stella', { x: 310, y: 52, w: 80, h: 80 }, tint(ICONS.star, '#fde68a'), { anim: anim('spring-pop', 'breathe', 'zoom', { delay: 150 }), style: { shadows: glow('#fde68a88', 14) } }),
        text('Nome', { x: 60, y: 140, w: 580, h: 70 }, '{{user}}', { fontFamily: F.display, fontSize: 54, fontWeight: 800, align: 'center' }, { anim: anim('slide-up', 'none', 'fade', { delay: 300 }) }),
        text('Dettaglio', { x: 60, y: 210, w: 580, h: 40 }, '{{label}} · {{months}} mesi', { fontSize: 24, fontWeight: 500, color: '#e2e8f0', align: 'center' }, { anim: anim('fade', 'none', 'fade', { delay: 450 }) }),
        text('Messaggio', { x: 80, y: 250, w: 540, h: 40 }, '{{message}}', { fontSize: 20, fontWeight: 400, italic: true, color: '#cbd5e1', align: 'center' }, { anim: anim('fade', 'none', 'fade', { delay: 600 }) }),
      ], 'zoom', 'fade'),
    ], { alertSound: 'synth:tada' }),
  ),

  T({ id: 'neon-grid-donation', name: 'Neon Grid Donation', description: 'Banner cyberpunk inclinato, griglia prospettica, scanline e ingresso glitch.', style: 'cyberpunk', category: 'donation-alert', events: ['donation', 'bits'], tags: ['cyber', 'glitch', 'giallo'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['donation', 'bits'], { x: 460, y: 80, w: 1000, h: 260 }, [
        box('Griglia', { x: 0, y: 150, w: 1000, h: 110 }, { gradient: lin(180, '#ff2bd600', '#ff2bd655'), mask: 'fade-y' }, { anim: anim('reveal-wipe', 'scanline', 'fade', { loopMs: 1800 }) }),
        box('Barra', { x: 40, y: 40, w: 920, h: 150 }, { fill: '#0b0b14', shape: 'parallelogram', borderColor: '#fcee0a', borderWidth: 3, shadows: [sh(10, 10, 0, '#ff2bd6'), ...glow('#fcee0a55', 18)] }, { anim: anim('glitch', 'glitch', 'rgb-split', { intensity: 1.2, loopMs: 4000 }) }),
        text('Etichetta', { x: 110, y: 50, w: 400, h: 40 }, '// {{label}}', { fontFamily: F.mono, fontSize: 22, color: '#fcee0a', letterSpacing: 2, uppercase: true }, { anim: anim('typewriter', 'none', 'fade', { delay: 200 }) }),
        text('Nome', { x: 110, y: 86, w: 560, h: 70 }, '{{user}}', { fontFamily: F.tech, fontSize: 50, fontWeight: 800, uppercase: true, textShadow: '3px 0 #ff2bd6, -3px 0 #00f0ff' }, { anim: anim('rgb-split', 'chromatic', 'glitch', { delay: 250 }) }),
        text('Importo', { x: 660, y: 70, w: 270, h: 90 }, '{{amount}}', { fontFamily: F.tech, fontSize: 56, fontWeight: 900, color: '#fcee0a', align: 'right', textShadow: '0 0 18px #fcee0a99' }, { anim: anim('zoom', 'neon-pulse', 'fade', { delay: 400 }) }),
        text('Messaggio', { x: 110, y: 196, w: 820, h: 46 }, '{{message}}', { fontFamily: F.mono, fontSize: 22, color: '#e5e7eb', textShadow: '0 1px 0 #000' }, { anim: anim('typewriter', 'none', 'fade', { delay: 700, enterMs: 1200 }) }),
      ], 'glitch', 'glitch'),
    ], { alertSound: 'synth:laser', alertDurationMs: 7000 }),
  ),

  T({ id: 'signal-lost-multi', name: 'Signal Lost', description: 'Alert multi-evento con distorsione digitale, RGB split e rumore.', style: 'glitch', category: 'multi-alert', events: ['follow', 'sub', 'resub', 'donation', 'bits', 'raid', 'gift_sub'], tags: ['glitch', 'rgb', 'multi'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['follow', 'sub', 'resub', 'donation', 'bits', 'raid', 'gift_sub'], { x: 560, y: 380, w: 800, h: 320 }, [
        box('Rumore', { x: 0, y: 0, w: 800, h: 320 }, { fill: '#000000cc', radius: 6 }, { anim: anim('glitch', 'scanline', 'glitch', { loopMs: 900, intensity: 1.4 }) }),
        box('Linea rossa', { x: 0, y: 60, w: 800, h: 4 }, { fill: '#ff003c' }, { anim: anim('reveal-wipe', 'glitch', 'fade', { loopMs: 1300 }) }),
        box('Linea ciano', { x: 0, y: 258, w: 800, h: 4 }, { fill: '#00f6ff' }, { anim: anim('reveal-wipe', 'glitch', 'fade', { loopMs: 1700, delay: 100 }) }),
        text('Etichetta', { x: 40, y: 8, w: 720, h: 50 }, 'SIGNAL // {{label}}', { fontFamily: F.mono, fontSize: 24, color: '#ff003c', letterSpacing: 6, uppercase: true }, { anim: anim('glitch', 'chromatic', 'glitch', { delay: 100 }) }),
        text('Nome', { x: 40, y: 80, w: 720, h: 130 }, '{{user}}', { fontFamily: F.display, fontSize: 92, fontWeight: 900, align: 'center', uppercase: true, textShadow: '4px 0 #ff003c, -4px 0 #00f6ff' }, { anim: anim('rgb-split', 'glitch', 'rgb-split', { delay: 200, intensity: 1.3, loopMs: 2600 }) }),
        text('Importo', { x: 40, y: 200, w: 720, h: 50 }, '{{amount}} {{message}}', { fontFamily: F.mono, fontSize: 24, color: '#f5f5f5', align: 'center' }, { anim: anim('typewriter', 'none', 'fade', { delay: 600 }) }),
      ], 'glitch', 'glitch'),
    ], { alertSound: 'synth:buzzer' }),
  ),

  T({ id: 'neon-sign-follow', name: 'Neon Sign', description: 'Insegna al neon su muro scuro: tubo che si accende a scatti e ronza.', style: 'neon', category: 'follower-alert', events: ['follow'], tags: ['neon', 'insegna'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['follow'], { x: 610, y: 60, w: 700, h: 280 }, [
        box('Muro', { x: 0, y: 0, w: 700, h: 280 }, { gradient: rad('#1e1b4b', '#05030f'), radius: 24, borderColor: '#312e81', borderWidth: 2, shadows: [sh(0, 20, 60, '#000a')] }, { anim: anim('fade', 'none', 'fade') }),
        box('Cornice', { x: 30, y: 30, w: 640, h: 220 }, { borderColor: '#ff4fd8', borderWidth: 4, radius: 120, shadows: glow('#ff4fd8', 16) }, { anim: anim('reveal-wipe', 'neon-pulse', 'fade', { loopMs: 2200 }) }),
        text('Sopra', { x: 60, y: 54, w: 580, h: 40 }, 'grazie per il follow', { fontFamily: F.serif, italic: true, fontSize: 30, fontWeight: 600, color: '#7df9ff', align: 'center', textShadow: '0 0 8px #7df9ff, 0 0 22px #00d5ff' }, { anim: anim('fade', 'neon-pulse', 'fade', { delay: 300, loopMs: 3100 }) }),
        text('Nome', { x: 60, y: 100, w: 580, h: 110 }, '{{user}}', { fontFamily: F.display, fontSize: 76, fontWeight: 700, color: '#ffe6fb', align: 'center', textShadow: '0 0 6px #fff, 0 0 18px #ff4fd8, 0 0 40px #ff4fd8' }, { anim: anim('glitch', 'neon-pulse', 'fade', { delay: 450, intensity: 0.6, loopMs: 1700 }) }),
      ], 'fade', 'fade'),
    ], { alertSound: 'synth:ding' }),
  ),

  T({ id: 'hairline-sub', name: 'Hairline Subscriber', description: 'Minimal premium: linee sottili che si disegnano, tipografia serif, molto spazio.', style: 'minimal-premium', category: 'subscriber-alert', events: ['sub', 'resub', 'gift_sub'], tags: ['minimal', 'elegante'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['sub', 'resub', 'gift_sub'], { x: 660, y: 90, w: 600, h: 220 }, [
        box('Linea alta', { x: 0, y: 0, w: 600, h: 1.5 }, { fill: '#f5f5f4' }, { anim: anim('reveal-wipe', 'none', 'reveal-wipe', { enterMs: 900 }) }),
        box('Linea bassa', { x: 0, y: 218, w: 600, h: 1.5 }, { fill: '#f5f5f4' }, { anim: anim('reveal-wipe', 'none', 'reveal-wipe', { enterMs: 900, delay: 150 }) }),
        text('Etichetta', { x: 0, y: 24, w: 600, h: 30 }, '{{label}}', { fontSize: 16, fontWeight: 500, letterSpacing: 8, uppercase: true, color: '#d6d3d1', align: 'center' }, { anim: anim('fade', 'none', 'fade', { delay: 400 }) }),
        text('Nome', { x: 0, y: 62, w: 600, h: 96 }, '{{user}}', { fontFamily: F.serif, fontSize: 72, fontWeight: 500, color: '#fafaf9', align: 'center', textShadow: '0 2px 30px #0009' }, { anim: anim('reveal-cinematic', 'none', 'fade', { delay: 300, enterMs: 1200 }) }),
        text('Messaggio', { x: 40, y: 160, w: 520, h: 46 }, '{{message}}', { fontSize: 18, fontWeight: 400, color: '#e7e5e4', align: 'center', italic: true }, { anim: anim('fade', 'none', 'fade', { delay: 800 }) }),
      ], 'fade', 'fade'),
    ], { alertSound: 'synth:ding', alertDurationMs: 7000 }),
  ),

  T({ id: 'warp-raid', name: 'Warp Raid', description: 'Raid futuristico: frecce a chevron che scorrono, numero di spettatori e scia di luce.', style: 'futuristic', category: 'raid-alert', events: ['raid'], tags: ['raid', 'velocità'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['raid'], { x: 0, y: 360, w: 1920, h: 300 }, [
        box('Fascia', { x: 0, y: 70, w: 1920, h: 160 }, { gradient: lin(90, '#0ea5e900', '#0ea5e9cc', '#6366f1cc', '#6366f100') }, { anim: anim('reveal-wipe', 'light-sweep', 'slide-right', { loopMs: 1600 }) }),
        ...[0, 1, 2, 3, 4].map((i) => box(`Chevron ${i + 1}`, { x: 120 + i * 70, y: 100, w: 60, h: 100 }, { fill: '#e0f2fe', shape: 'chevron', shadows: glow('#38bdf8', 10) }, { anim: anim('slide-right', 'pulse', 'slide-right', { delay: i * 80, loopMs: 900 }) })),
        text('Etichetta', { x: 520, y: 86, w: 900, h: 40 }, 'RAID IN ARRIVO', { fontFamily: F.tech, fontSize: 28, letterSpacing: 10, color: '#bae6fd' }, { anim: anim('slide-left', 'none', 'slide-right', { delay: 200 }) }),
        text('Nome', { x: 520, y: 122, w: 900, h: 80 }, '{{user}} · {{viewers}} spettatori', { fontFamily: F.tech, fontSize: 52, fontWeight: 800, textShadow: '0 0 20px #38bdf8' }, { anim: anim('slide-left', 'none', 'slide-right', { delay: 320 }) }),
        svg('Razzo', { x: 1500, y: 90, w: 120, h: 120 }, tint(ICONS.rocket, '#f0f9ff'), { anim: anim('slide-left', 'float', 'slide-right', { delay: 400, loopMs: 1200 }) }),
      ], 'reveal-wipe', 'slide-right'),
    ], { alertSound: 'synth:riser', alertDurationMs: 7000 }),
  ),

  T({ id: 'hologram-gift', name: 'Hologram Gift', description: 'Regalo olografico con riflessi iridescenti, rotazione 3D e particelle.', style: 'holographic', category: 'gift-alert', events: ['gift_sub'], tags: ['olografico', 'regalo'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['gift_sub'], { x: 660, y: 60, w: 600, h: 400 }, [
        box('Base', { x: 150, y: 330, w: 300, h: 40 }, { gradient: rad('#a5f3fcaa', '#a5f3fc00'), radius: 999 }, { anim: anim('fade', 'breathe', 'fade') }),
        box('Card', { x: 100, y: 20, w: 400, h: 310 }, { gradient: conic(0, '#f0abfc', '#a5f3fc', '#fde68a', '#c4b5fd', '#f0abfc'), radius: 30, shadows: [sh(0, 0, 40, '#a5f3fc88')] }, { anim: anim('flip-3d', 'holo', 'flip-3d', { loopMs: 3000 }), opacity: 0.85 }),
        box('Vetro', { x: 112, y: 32, w: 376, h: 286 }, { fill: '#0b1020cc', radius: 24 }, { anim: anim('fade', 'none', 'fade', { delay: 200 }) }),
        svg('Regalo', { x: 250, y: 50, w: 100, h: 100 }, tint(ICONS.gift, '#e0f2fe'), { anim: anim('spring-pop', 'wobble', 'zoom', { delay: 300 }) }),
        text('Nome', { x: 120, y: 160, w: 360, h: 60 }, '{{user}}', { fontFamily: F.display, fontSize: 44, fontWeight: 800, align: 'center', textGradient: lin(90, '#f0abfc', '#a5f3fc', '#fde68a') }, { anim: anim('slide-up', 'shimmer', 'fade', { delay: 400 }) }),
        text('Quanti', { x: 120, y: 222, w: 360, h: 70 }, 'ha regalato {{count}} abbonamenti', { fontSize: 24, fontWeight: 600, color: '#e0f2fe', align: 'center' }, { anim: anim('fade', 'none', 'fade', { delay: 550 }) }),
        particles('Scintille', { x: 0, y: 0, w: 600, h: 400 }, { count: 40, color: '#f0abfc,#a5f3fc,#fde68a', shape: 'spark', speed: 0.8, direction: 'drift', size: 5 }),
      ], 'zoom', 'fade'),
    ], { alertSound: 'synth:sparkle' }),
  ),

  T({ id: 'arcade-coin-follow', name: 'Arcade Coin', description: 'Retro arcade: moneta che rimbalza, testo pixel, "PLAYER 1 JOINED" e scanline CRT.', style: 'retro-arcade', category: 'follower-alert', events: ['follow'], tags: ['pixel', 'retro', '8bit'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['follow'], { x: 610, y: 70, w: 700, h: 240 }, [
        box('Schermo', { x: 0, y: 0, w: 700, h: 240 }, { fill: '#120d2a', borderColor: '#fef08a', borderWidth: 6, radius: 4, shadows: [sh(8, 8, 0, '#7c3aed')] }, { anim: anim('drop-bounce', 'scanline', 'slide-down', { loopMs: 2200 }) }),
        svg('Moneta', { x: 40, y: 70, w: 100, h: 100 }, tint(ICONS.coin, '#facc15'), { anim: anim('drop-bounce', 'spin', 'zoom', { delay: 200, loopMs: 1400 }) }),
        text('Riga 1', { x: 170, y: 48, w: 500, h: 40 }, 'PLAYER 1 JOINED', { fontFamily: F.pixel, fontSize: 22, color: '#fef08a', fontWeight: 400 }, { anim: anim('typewriter', 'pulse', 'fade', { delay: 300, loopMs: 900 }) }),
        text('Nome', { x: 170, y: 100, w: 500, h: 60 }, '{{user}}', { fontFamily: F.pixel, fontSize: 32, color: '#ffffff', fontWeight: 400, textShadow: '4px 4px 0 #db2777' }, { anim: anim('typewriter', 'none', 'fade', { delay: 700 }) }),
        text('Punti', { x: 170, y: 170, w: 500, h: 40 }, 'SCORE +1000', { fontFamily: F.pixel, fontSize: 16, color: '#86efac', fontWeight: 400 }, { anim: anim('fade', 'none', 'fade', { delay: 1100 }) }),
      ], 'drop-bounce', 'slide-down'),
    ], { alertSound: 'synth:coin' }),
  ),

  T({ id: 'gold-leaf-tip', name: 'Gold Leaf Tip', description: 'Dark luxury: nero profondo, foglia d’oro, corona e testo che si scrive a mano.', style: 'dark-luxury', category: 'donation-alert', events: ['donation', 'superchat', 'bits'], tags: ['oro', 'lusso'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['donation', 'superchat', 'bits'], { x: 610, y: 60, w: 700, h: 300 }, [
        box('Fondo', { x: 0, y: 0, w: 700, h: 300 }, { gradient: lin(160, '#0c0a09', '#1c1917'), radius: 4, borderColor: '#c8a24a', borderWidth: 1.5, shadows: [sh(0, 30, 70, '#000c')] }, { anim: anim('reveal-cinematic', 'none', 'fade') }),
        box('Bordo interno', { x: 14, y: 14, w: 672, h: 272 }, { borderColor: '#c8a24a66', borderWidth: 1, radius: 2 }, { anim: anim('fade', 'light-sweep', 'fade', { delay: 200, loopMs: 4200 }) }),
        svg('Corona', { x: 320, y: 30, w: 60, h: 60 }, tint(ICONS.crown, '#e7c873'), { anim: anim('zoom', 'shimmer', 'fade', { delay: 300 }) }),
        text('Nome', { x: 40, y: 96, w: 620, h: 74 }, '{{user}}', { fontFamily: F.serif, fontSize: 56, fontWeight: 600, align: 'center', textGradient: lin(90, '#b88a2f', '#f8e3a1', '#b88a2f') }, { anim: anim('typewriter', 'shimmer', 'fade', { delay: 400, enterMs: 1000 }) }),
        text('Importo', { x: 40, y: 168, w: 620, h: 46 }, '{{amount}}', { fontFamily: F.serif, fontSize: 34, fontWeight: 500, color: '#e7c873', align: 'center', letterSpacing: 4 }, { anim: anim('fade', 'none', 'fade', { delay: 900 }) }),
        text('Messaggio', { x: 60, y: 218, w: 580, h: 60 }, '{{message}}', { fontSize: 19, fontWeight: 400, italic: true, color: '#d6d3d1', align: 'center' }, { anim: anim('fade', 'none', 'fade', { delay: 1100 }) }),
        particles('Polvere d’oro', { x: 0, y: 0, w: 700, h: 300 }, { count: 30, color: '#e7c873,#f8e3a1', shape: 'dot', speed: 0.3, direction: 'up', size: 3 }),
      ], 'fade', 'fade'),
    ], { alertSound: 'synth:sparkle', alertDurationMs: 8000 }),
  ),

  T({ id: 'bloom-points', name: 'Bloom Channel Points', description: 'Organic/fluid: un fiore liquido si apre al riscatto dei punti canale.', style: 'organic', category: 'channel-points-alert', events: ['channel_points'], tags: ['punti', 'morbido', 'natura'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['channel_points'], { x: 710, y: 60, w: 500, h: 420 }, [
        box('Petalo 1', { x: 110, y: 20, w: 280, h: 260 }, { gradient: rad('#86efac', '#22c55e88'), shape: 'blob' }, { anim: anim('morph', 'liquid', 'zoom', { loopMs: 5000 }) }),
        box('Petalo 2', { x: 140, y: 50, w: 220, h: 200 }, { gradient: rad('#fef9c3', '#bef264aa'), shape: 'blob' }, { anim: anim('morph', 'liquid', 'zoom', { loopMs: 4200, delay: 150 }) }),
        svg('Icona', { x: 210, y: 110, w: 80, h: 80 }, tint(ICONS.points, '#14532d'), { anim: anim('spring-pop', 'breathe', 'zoom', { delay: 350 }) }),
        text('Nome', { x: 0, y: 290, w: 500, h: 56 }, '{{user}}', { fontFamily: F.display, fontSize: 42, fontWeight: 800, align: 'center', textShadow: '0 2px 12px #0008' }, { anim: anim('slide-up', 'none', 'fade', { delay: 400 }) }),
        text('Ricompensa', { x: 0, y: 344, w: 500, h: 40 }, 'ha riscattato «{{reward}}»', { fontSize: 24, fontWeight: 600, color: '#dcfce7', align: 'center' }, { anim: anim('fade', 'none', 'fade', { delay: 550 }) }),
        text('Messaggio', { x: 20, y: 382, w: 460, h: 36 }, '{{message}}', { fontSize: 18, fontWeight: 400, color: '#f0fdf4', align: 'center', italic: true }, { anim: anim('fade', 'none', 'fade', { delay: 700 }) }),
      ], 'liquid', 'zoom'),
    ], { alertSound: 'synth:pop' }),
  ),

  T({ id: 'sakura-pop-follow', name: 'Sakura Pop', description: 'Ispirato agli anime, con grafica originale: fumetto, linee cinetiche e petali.', style: 'anime', category: 'follower-alert', events: ['follow', 'sub'], tags: ['anime', 'kawaii', 'petali'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['follow', 'sub'], { x: 560, y: 50, w: 800, h: 340 }, [
        box('Linee cinetiche', { x: 0, y: 0, w: 800, h: 340 }, { gradient: conic(0, '#ffffff00', '#ffe4f2aa', '#ffffff00', '#ffe4f2aa', '#ffffff00', '#ffe4f2aa', '#ffffff00', '#ffe4f2aa', '#ffffff00'), mask: 'ellipse' }, { anim: anim('zoom', 'spin', 'fade', { loopMs: 12000 }), opacity: 0.6 }),
        box('Fumetto', { x: 120, y: 60, w: 560, h: 200 }, { fill: '#fff', radius: 999, borderColor: '#1f1235', borderWidth: 6, shadows: [sh(8, 8, 0, '#ff5fa2')] }, { anim: anim('spring-pop', 'wobble', 'zoom', { loopMs: 2600, intensity: 0.4 }) }),
        text('Esclamazione', { x: 140, y: 80, w: 520, h: 60 }, '{{label}}!', { fontFamily: F.display, fontSize: 40, fontWeight: 900, color: '#ff3d8b', align: 'center', textStroke: '1px #1f1235' }, { anim: anim('spring-pop', 'none', 'fade', { delay: 200 }) }),
        text('Nome', { x: 140, y: 140, w: 520, h: 90 }, '{{user}}', { fontFamily: F.display, fontSize: 60, fontWeight: 900, color: '#1f1235', align: 'center' }, { anim: anim('elastic', 'none', 'fade', { delay: 320 }) }),
        particles('Petali', { x: 0, y: 0, w: 800, h: 340 }, { count: 36, color: '#ffc6df,#ff8fc0,#fff0f7', shape: 'heart', speed: 0.7, direction: 'down', size: 14 }),
      ], 'spring-pop', 'zoom'),
    ], { alertSound: 'synth:boing' }),
  ),

  T({ id: 'cyber-superchat', name: 'Cyber Super Chat', description: 'Super Chat con colore per fascia d’importo, cornice HUD e messaggio in evidenza.', style: 'cyberpunk', category: 'superchat-alert', events: ['superchat', 'supersticker'], tags: ['youtube', 'superchat'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['superchat', 'supersticker'], { x: 560, y: 70, w: 800, h: 250 }, [
        box('Testata', { x: 0, y: 0, w: 800, h: 90 }, { gradient: lin(90, '#e11d48', '#f97316'), radius: 14, shadows: glow('#f9731655', 20) }, { anim: anim('slide-down', 'light-sweep', 'slide-up', { loopMs: 2500 }) }),
        box('Corpo', { x: 0, y: 84, w: 800, h: 150 }, { fill: '#18181bee', radius: 14, borderColor: '#f97316', borderWidth: 2 }, { anim: anim('reveal-wipe', 'none', 'fade', { delay: 150 }) }),
        text('Nome', { x: 28, y: 14, w: 500, h: 60 }, '{{user}}', { fontFamily: F.display, fontSize: 38, fontWeight: 800 }, { anim: anim('slide-left', 'none', 'fade', { delay: 200 }) }),
        text('Importo', { x: 480, y: 14, w: 290, h: 60 }, '{{amount}}', { fontFamily: F.tech, fontSize: 38, fontWeight: 900, align: 'right' }, { anim: anim('zoom', 'pulse', 'fade', { delay: 300 }) }),
        text('Messaggio', { x: 28, y: 100, w: 744, h: 120 }, '{{message}}', { fontSize: 28, fontWeight: 500, color: '#fafafa', valign: 'top', lineHeight: 1.3 }, { anim: anim('typewriter', 'none', 'fade', { delay: 500, enterMs: 1400 }) }),
      ], 'slide-down', 'slide-up'),
    ], { alertSound: 'synth:coin', alertDurationMs: 9000 }),
  ),

  T({ id: 'prism-membership', name: 'Prism Membership', description: 'Membership con prisma olografico che rifrange la luce e badge del livello.', style: 'holographic', category: 'membership-alert', events: ['membership'], tags: ['youtube', 'membri'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['membership'], { x: 660, y: 70, w: 600, h: 260 }, [
        box('Prisma', { x: 230, y: 0, w: 140, h: 140 }, { gradient: conic(45, '#67e8f9', '#c084fc', '#f472b6', '#facc15', '#67e8f9'), shape: 'diamond', shadows: glow('#c084fc88', 18) }, { anim: anim('flip-3d', 'spin', 'zoom', { loopMs: 6000 }) }),
        box('Fascio', { x: 0, y: 130, w: 600, h: 120 }, { gradient: lin(90, '#67e8f900', '#c084fc66', '#f472b666', '#facc1500'), radius: 60, backdropBlur: 10 }, { anim: anim('reveal-wipe', 'holo', 'fade', { delay: 200, loopMs: 2800 }) }),
        text('Benvenuto', { x: 0, y: 140, w: 600, h: 40 }, 'nuovo membro · {{tier}}', { fontSize: 22, fontWeight: 600, letterSpacing: 4, uppercase: true, color: '#f5f3ff', align: 'center' }, { anim: anim('fade', 'none', 'fade', { delay: 350 }) }),
        text('Nome', { x: 0, y: 176, w: 600, h: 64 }, '{{user}}', { fontFamily: F.display, fontSize: 48, fontWeight: 800, align: 'center', textShadow: '0 0 24px #c084fc' }, { anim: anim('chromatic', 'none', 'fade', { delay: 450 }) }),
      ], 'zoom', 'fade'),
    ], { alertSound: 'synth:tada' }),
  ),

  T({ id: 'harbor-host', name: 'Quiet Harbor Host', description: 'Alert di host (dove la piattaforma lo supporta): faro che illumina il nome.', style: 'glitch', category: 'host-alert', events: ['host'], tags: ['host'], aspect: '16:9' }, () =>
    doc([
      alertGroup(['host'], { x: 660, y: 80, w: 600, h: 200 }, [
        box('Fascio', { x: 0, y: 40, w: 600, h: 120 }, { gradient: lin(90, '#22d3ee00', '#22d3ee55', '#22d3ee00'), radius: 60 }, { anim: anim('reveal-wipe', 'light-sweep', 'fade', { loopMs: 2200 }) }),
        text('Etichetta', { x: 0, y: 40, w: 600, h: 40 }, 'HOST', { fontFamily: F.mono, fontSize: 22, letterSpacing: 12, color: '#67e8f9', align: 'center' }, { anim: anim('glitch', 'none', 'fade', { delay: 100 }) }),
        text('Nome', { x: 0, y: 80, w: 600, h: 70 }, '{{user}} ti ospita', { fontFamily: F.display, fontSize: 44, fontWeight: 800, align: 'center', textShadow: '2px 0 #f43f5e, -2px 0 #22d3ee' }, { anim: anim('rgb-split', 'none', 'glitch', { delay: 200 }) }),
      ], 'fade', 'glitch'),
    ]),
  ),

  T({ id: 'liquid-chat-highlight', name: 'Liquid Chat Highlight', description: 'Messaggio in evidenza dentro una goccia di vetro, per le ricompense “evidenzia messaggio”.', style: 'liquid-glass', category: 'chat-highlight', events: ['channel_points', 'chat_message'], tags: ['chat', 'evidenza'], aspect: '16:9' }, () =>
    doc([
      group('Evidenza', { x: 460, y: 720, w: 1000, h: 220 }, [
        box('Goccia', { x: 0, y: 0, w: 1000, h: 220 }, { fill: '#ffffff18', backdropBlur: 24, backdropSaturate: 180, radius: 110, borderColor: '#ffffff50', borderWidth: 1.5, shadows: [sh(0, 24, 60, '#0007'), sh(0, 1, 0, '#ffffffaa', 0, true)] }, { anim: anim('liquid', 'light-sweep', 'blur-in', { loopMs: 3500 }) }),
        svg('Fumetto', { x: 60, y: 70, w: 80, h: 80 }, tint(ICONS.chat, '#e0e7ff'), { anim: anim('spring-pop', 'float', 'zoom', { delay: 200 }) }),
        text('Nome', { x: 170, y: 36, w: 760, h: 44 }, '{{user}}', { fontSize: 26, fontWeight: 700, color: '#c7d2fe' }, { anim: anim('slide-left', 'none', 'fade', { delay: 200 }) }),
        text('Messaggio', { x: 170, y: 80, w: 780, h: 110 }, '{{message}}', { fontFamily: F.display, fontSize: 36, fontWeight: 600, valign: 'top', lineHeight: 1.25 }, { anim: anim('typewriter', 'none', 'fade', { delay: 350, enterMs: 1400 }) }),
      ], { bind: { show: 'event', events: ['channel_points'], rewardTitle: 'Evidenzia messaggio' }, anim: anim('liquid', 'none', 'blur-in') }),
    ], { alertDurationMs: 9000, alertSound: 'synth:pop' }),
  ),
];

function group(name: string, b: { x: number; y: number; w: number; h: number }, children: Parameters<typeof alertGroup>[2], o: Parameters<typeof box>[3] = {}) {
  return { ...alertGroup([], b, children), name, ...o };
}

export { ALERT };
