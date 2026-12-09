/**
 * Entrypoint minimale di scaffolding del plugin Elgato Stream Deck per StreamForge (Fase 3, Step 3.1).
 *
 * Nessuna azione, client REST/WS o memorizzazione credenziali in questo step:
 * predisposto esclusivamente per validare SDK v2, target Node 24, bundling esbuild e manifest.json.
 */
import streamDeck from '@elgato/streamdeck';

streamDeck.logger.setLevel('info');

export async function startPlugin(): Promise<void> {
  streamDeck.logger.info('StreamForge Stream Deck plugin scaffolding initialized');
  await streamDeck.connect();
}

// Avvio automatico solo quando eseguito direttamente come entrypoint del processo Elgato.
const isDirectRun = process.argv[1]?.endsWith('plugin.js') || process.argv[1]?.endsWith('plugin.mjs');
if (isDirectRun) {
  void startPlugin();
}
