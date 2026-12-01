import { anim } from '../doc.ts';
import { F, ICONS, box, conic, doc, glow, lin, sh, svg, text, tint, widget, type Template } from './kit.ts';

// Template M5 (Creator Tools): usano i nuovi widget e le nuove animazioni. Grafica originale.
// I widget del modulo Creator mostrano "—" finché il modulo è spento: il template resta utilizzabile.

const T = (meta: Template['meta'], build: Template['build']): Template => ({ meta, build });

export const CREATOR_TEMPLATES: Template[] = [
  T({ id: 'podium-top-supporters', name: 'Podium Top Supporters', description: 'Classifica dei supporter della live (donazioni, bits, abbonamenti) con riflesso vetro. Richiede il modulo Creator.', style: 'dark-luxury', category: 'top-supporters', events: [], tags: ['supporter', 'classifica', 'creator'], aspect: '16:9' }, () =>
    doc([
      box('Pannello', { x: 1440, y: 260, w: 440, h: 460 }, { gradient: lin(160, '#1c1917', '#0c0a09'), radius: 26, borderColor: '#d6a85a66', borderWidth: 1.5, shadows: [sh(0, 24, 60, '#000a')] }, { anim: anim('blur-in', 'glass-reflection', 'fade', { loopMs: 5200, intensity: 0.8 }) }),
      svg('Corona', { x: 1632, y: 284, w: 56, h: 56 }, tint(ICONS.crown, '#e7c37a')),
      text('Titolo', { x: 1440, y: 344, w: 440, h: 40 }, 'Top supporter', { fontFamily: F.serif, fontSize: 30, fontWeight: 700, align: 'center', color: '#f5e6c8' }),
      widget('Classifica', { x: 1470, y: 400, w: 380, h: 300 }, { type: 'top-supporters', period: 'stream', max: 5 }, { fontFamily: F.display, fontSize: 24, color: '#fafaf9' }),
    ]),
  ),

  T({ id: 'link-stack-social', name: 'Link Stack', description: 'I link del profilo del creator (modulo Creator) in una colonna pulita; si aggiornano dal profilo senza modificare l’overlay.', style: 'clean-modern', category: 'social-links', events: [], tags: ['social', 'link', 'creator'], aspect: '16:9' }, () =>
    doc([
      box('Scheda', { x: 40, y: 700, w: 520, h: 340 }, { fill: '#ffffffee', radius: 24, shadows: [sh(0, 18, 44, '#0005')] }, { anim: anim('slide-right', 'none', 'slide-left') }),
      text('Nome', { x: 72, y: 720, w: 460, h: 50 }, '{{var.creator.name}}', { fontFamily: F.display, fontSize: 30, fontWeight: 800, color: '#0f172a' }),
      widget('Link', { x: 72, y: 780, w: 460, h: 240 }, { type: 'social-links', max: 5 }, { fontSize: 22, color: '#1e293b' }),
    ]),
  ),

  T({ id: 'vinyl-now-playing', name: 'Vinyl Now Playing', description: 'Now Playing con copertina, artista e barra di avanzamento (modulo Creator), oppure la variabile nowPlaying senza modulo.', style: 'synthwave', category: 'now-playing', events: [], tags: ['musica', 'now playing', 'creator'], aspect: '16:9' }, () =>
    doc([
      box('Base', { x: 40, y: 930, w: 700, h: 120 }, { gradient: lin(90, '#2e1065', '#831843'), radius: 20, shadows: glow('#f472b6', 18) }, { anim: anim('slide-up', 'light-sweep', 'slide-down', { loopMs: 4800, intensity: 0.6 }) }),
      box('Vinile', { x: 600, y: 935, w: 110, h: 110 }, { gradient: conic(0, '#0f0f0f', '#3f3f46', '#0f0f0f', '#3f3f46', '#0f0f0f'), radius: 999, borderColor: '#f9a8d4', borderWidth: 2 }, { anim: anim('none', 'spin', 'none', { loopMs: 2600 }) }),
      widget('Brano', { x: 56, y: 944, w: 530, h: 92 }, { type: 'now-playing', label: 'Now playing' }, { fontFamily: F.display, fontSize: 26, fontWeight: 700, color: '#fdf2f8', radius: 12 }),
    ]),
  ),

  T({ id: 'kinetic-brb', name: 'Kinetic BRB', description: 'Scena “Torno subito” con forme che si muovono su una timeline di fotogrammi chiave (in loop).', style: 'abstract-motion', category: 'scene', events: [], tags: ['brb', 'timeline', 'fotogrammi'], aspect: '16:9' }, () =>
    doc(
      [
        box('Sfondo', { x: 0, y: 0, w: 1920, h: 1080 }, { gradient: lin(135, '#0f172a', '#1e1b4b') }),
        box('Cerchio', { x: 300, y: 260, w: 260, h: 260 }, { gradient: lin(45, '#22d3ee', '#6366f1'), radius: 999, blur: 2 }, {
          keyframes: [{ at: 0, x: 0, y: 0, scale: 1 }, { at: 2000, x: 420, y: 120, scale: 1.3, easing: 'ease-in-out' }, { at: 4000, x: 0, y: 0, scale: 1, easing: 'ease-in-out' }],
          keyframesLoop: true,
        }),
        box('Quadrato', { x: 1360, y: 560, w: 200, h: 200 }, { gradient: lin(45, '#f472b6', '#f59e0b'), radius: 36 }, {
          keyframes: [{ at: 0, rotation: 0, y: 0 }, { at: 3000, rotation: 180, y: -160, easing: 'cubic-bezier(.45,0,.2,1)' }, { at: 6000, rotation: 360, y: 0, easing: 'cubic-bezier(.45,0,.2,1)' }],
          keyframesLoop: true,
        }),
        text('Titolo', { x: 0, y: 440, w: 1920, h: 140 }, '{{var.title}}', { fontFamily: F.display, fontSize: 110, fontWeight: 800, align: 'center', color: '#f8fafc', letterSpacing: 4 }, { anim: anim('reveal-cinematic', 'none', 'fade', { enterMs: 1200 }) }),
        text('Sotto', { x: 0, y: 590, w: 1920, h: 60 }, '{{var.subtitle}}', { fontSize: 32, fontWeight: 500, align: 'center', color: '#c7d2fe' }, {
          keyframes: [{ at: 0, opacity: 0.35 }, { at: 1500, opacity: 1, easing: 'ease-out' }, { at: 3000, opacity: 0.35, easing: 'ease-in' }],
          keyframesLoop: true,
        }),
      ],
      { variables: [
        { key: 'title', label: 'Titolo', type: 'text', value: 'Torno subito' },
        { key: 'subtitle', label: 'Sottotitolo', type: 'text', value: 'Pausa breve: resta qui' },
      ] },
    ),
  ),
];
