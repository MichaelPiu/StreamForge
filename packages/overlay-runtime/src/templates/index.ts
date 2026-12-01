import type { OverlayDoc, TemplateMeta } from '@streamforge/shared';
import { ALERT_TEMPLATES } from './alerts.ts';
import { SCENE_TEMPLATES } from './scenes.ts';
import { CREATOR_TEMPLATES } from './creator.ts';
import type { Template } from './kit.ts';

/** Libreria ufficiale dei template StreamForge (grafica e animazioni originali, licenza MIT). */
export const TEMPLATES: Template[] = [...ALERT_TEMPLATES, ...SCENE_TEMPLATES, ...CREATOR_TEMPLATES];

export function templateList(): TemplateMeta[] {
  return TEMPLATES.map((t) => t.meta);
}

export function buildTemplate(id: string): OverlayDoc | null {
  const t = TEMPLATES.find((x) => x.meta.id === id);
  return t ? t.build() : null;
}

export type { Template };
