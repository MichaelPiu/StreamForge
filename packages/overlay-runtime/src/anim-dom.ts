// Animazioni che agiscono direttamente sul DOM (solo nel browser).

/** Testo che si scrive lettera per lettera (rispetta la velocità; nessun HTML). */
export function typewriter(el: HTMLElement, full: string, durationMs: number, delayMs: number): () => void {
  const chars = [...full];
  el.textContent = '';
  let cancelled = false;
  const start = performance.now() + delayMs;
  const per = chars.length ? Math.max(12, durationMs / chars.length) : durationMs;
  const tick = (now: number) => {
    if (cancelled) return;
    const n = Math.max(0, Math.min(chars.length, Math.floor((now - start) / per)));
    el.textContent = chars.slice(0, n).join('');
    if (n < chars.length) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return () => {
    cancelled = true;
    el.textContent = full;
  };
}

/** Numero che conta fino al valore (contatori, obiettivi). */
export function countTo(el: HTMLElement, from: number, to: number, durationMs: number, format: (n: number) => string): void {
  const start = performance.now();
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / Math.max(1, durationMs));
    const e = 1 - (1 - t) ** 3;
    el.textContent = format(from + (to - from) * e);
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
