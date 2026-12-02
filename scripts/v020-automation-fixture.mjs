// Genera apps/server/test/fixtures/v020-automation-catalog.json dal tag v0.2.0 (R1).
// Il catalogo dei tipi di sub-action e di trigger della 0.2.0 pubblicata, con i parametri e l'origine
// dei trigger: i test di compatibilità lo confrontano con gli elenchi fissi di automation-compat.ts.
// Per la semantica, anche l'instradamento delle sub-action di chat nella 0.2.0, letto dal suo codice
// (apps/server/src/modules/integrations/module.ts): quelle registrate con tw(...) vanno sempre a Twitch,
// quelle che chiamano platformOf(...) seguono il parametro o la piattaforma dell'evento.
//
//   node scripts/v020-automation-fixture.mjs        (serve il tag v0.2.0 nel repository locale)

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const src = execFileSync('git', ['show', 'v0.2.0:packages/shared/src/automation.ts'], { encoding: 'utf8' });
function routing() {
  const mod = execFileSync('git', ['show', 'v0.2.0:apps/server/src/modules/integrations/module.ts'], { encoding: 'utf8' });
  const twitchOnly = [...mod.matchAll(/^\s*tw\('([a-z_.]+)'/gm)].map((m) => m[1]);
  const followsPlatform = [...mod.matchAll(/engine\.register\('([a-z_.]+)',[^\n]*\n\s*await inv\(platformOf\(/g)].map((m) => m[1]);
  if (!twitchOnly.length || !followsPlatform.length) throw new Error('instradamento 0.2.0 non riconosciuto');
  return { source: 'git show v0.2.0:apps/server/src/modules/integrations/module.ts', twitchOnly, followsPlatform };
}

const dir = mkdtempSync(join(tmpdir(), 'sf-v020-'));
try {
  const file = join(dir, 'automation.ts');
  writeFileSync(file, src);
  const cat = await import(pathToFileURL(file).href);
  const out = {
    source: 'git show v0.2.0:packages/shared/src/automation.ts',
    subactions: cat.SUBACTION_CATALOG.map((s) => ({ type: s.type, params: (s.params ?? []).map((p) => p.key) })),
    routing: routing(),
    triggers: cat.TRIGGER_CATALOG.map((t) => ({ type: t.type, source: t.source, matchPlatform: t.match?.platform ?? null, params: (t.params ?? []).map((p) => p.key) })),
  };
  writeFileSync(new URL('../apps/server/test/fixtures/v020-automation-catalog.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
  console.log(`sub-action ${out.subactions.length}, trigger ${out.triggers.length}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
