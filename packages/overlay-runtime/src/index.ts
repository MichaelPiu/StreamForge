export * from './doc.ts';
export * from './anim.ts';
export { StudioRenderer, contentBounds, type RendererOptions } from './render.ts';
export { EffectsPlayer, type PlayerOptions } from './effects-player.ts';
export { giphyProvider, tenorProvider, checkQuery, ProviderError, type GifProvider, type SearchPage } from './providers.ts';
export { playSynth, unlockAudio, audioReady } from './synth.ts';
export { builtinVisual, startParticles } from './particles.ts';
export { cssGradient } from './style-utils.ts';
export { TEMPLATES, templateList, buildTemplate } from './templates/index.ts';
