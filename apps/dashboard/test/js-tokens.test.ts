import { describe, expect, it } from 'vitest';
import { tokenize } from '../src/lib/js-tokens.ts';

// Editor di script (fase 1): l'evidenziazione non deve perdere né aggiungere caratteri, altrimenti
// il testo colorato non coincide con quello della textarea sovrapposta.
describe('evidenziazione degli script', () => {
  const samples = [
    'const a = args.n * 2; // commento\nreturn `x${a}`;',
    '/* blocco\n multiriga */ sf.setGlobal("g", { s: \'it\\\'s\' });',
    'if (x > 0x1F && y < 1e-3) throw new Error("rotto")',
    '"stringa non chiusa\nlet b = .5',
    '<script>alert(1)</script> & é 😀',
    '',
  ];
  it('la concatenazione dei token è identica al sorgente', () => {
    for (const s of samples) expect(tokenize(s).map((t) => t.s).join('')).toBe(s);
  });
  it('classi dei token principali', () => {
    const k = (s: string) => tokenize(s).filter((t) => t.t !== 'txt').map((t) => `${t.t}:${t.s}`);
    expect(k('return args.x; // c')).toEqual(['kw:return', 'api:args', 'com:// c']);
    expect(k('const s = "a\\"b"; 42')).toEqual(['kw:const', 'str:"a\\"b"', 'num:42']);
  });
});
