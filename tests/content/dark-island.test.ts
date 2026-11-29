import {afterEach, describe, expect, it} from 'vitest';
import {compositeSrgb, contrastRatio, parseCssColor, relativeLuminance} from '../../src/color';
import {mapElementStyles, restoreElementStyles} from '../../src/content/dom-style-mapper';
import {DEFAULT_THEME} from '../../src/types';

afterEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
});

describe('authored dark-island and scrim preservation', () => {
  it('keeps an authored dark navbar dark instead of inverting it to white', () => {
    document.body.innerHTML = `
      <header id="nav" style="background-color:#131921;color:#ffffff;border:1px solid #30363d">
        <a id="link" style="color:#febd69">Prime</a>
      </header>`;
    const nav = document.querySelector<HTMLElement>('#nav')!;
    const link = document.querySelector<HTMLElement>('#link')!;

    mapElementStyles(nav, DEFAULT_THEME);
    mapElementStyles(link, DEFAULT_THEME);

    const mappedBg = parseCssColor(nav.style.getPropertyValue('--semantic-dark-background'))!;
    const mappedLink = parseCssColor(link.style.getPropertyValue('--semantic-dark-color'))!;
    const mappedBorder = parseCssColor(nav.style.getPropertyValue('--semantic-dark-border-top'))!;
    expect(relativeLuminance(mappedBg)).toBeLessThan(0.05);
    expect(mappedLink).toEqual(parseCssColor('#febd69'));
    expect(contrastRatio(mappedLink, mappedBg)).toBeGreaterThanOrEqual(4.5);
    expect(relativeLuminance(mappedBorder)).toBeLessThan(0.1);
  });

  it('preserves dark code blocks and syntax-highlight colors inside light pages', () => {
    document.body.innerHTML = `
      <pre id="code" style="background-color:#1e1e1e;color:#d4d4d4"><span id="kw" style="color:#569cd6">const</span> <span id="muted" style="color:#555555">// comment</span></pre>`;
    const pre = document.querySelector<HTMLElement>('#code')!;
    const kw = document.querySelector<HTMLElement>('#kw')!;
    const muted = document.querySelector<HTMLElement>('#muted')!;

    mapElementStyles(pre, DEFAULT_THEME);
    mapElementStyles(kw, DEFAULT_THEME);
    mapElementStyles(muted, DEFAULT_THEME);

    const preBg = parseCssColor(pre.style.getPropertyValue('--semantic-dark-background'))!;
    const kwColor = parseCssColor(kw.style.getPropertyValue('--semantic-dark-color'))!;
    const mutedColor = parseCssColor(muted.style.getPropertyValue('--semantic-dark-color'))!;
    expect(preBg).toEqual(parseCssColor('#1e1e1e'));
    expect(kwColor).toEqual(parseCssColor('#569cd6'));
    expect(contrastRatio(mutedColor, preBg)).toBeGreaterThanOrEqual(4.5);
  });

  it('preserves dark container when light text lives on direct child links', () => {
    document.body.innerHTML = `
      <nav id="bar" style="background-color:#18181b;color:#111111">
        <a style="color:#f4f4f5">Docs</a>
        <a style="color:#a1a1aa">Blog</a>
      </nav>`;
    const bar = document.querySelector<HTMLElement>('#bar')!;
    mapElementStyles(bar, DEFAULT_THEME);
    expect(parseCssColor(bar.style.getPropertyValue('--semantic-dark-background'))).toEqual(parseCssColor('#18181b'));
  });

  it('keeps a full-viewport rgba(0,0,0,0.6) overlay scrim dark instead of turning it into white fog', () => {
    document.body.innerHTML = `
      <div id="scrim" style="position:fixed;top:0;left:0;right:0;bottom:0;background-color:rgba(0, 0, 0, 0.6)"></div>`;
    const scrim = document.querySelector<HTMLElement>('#scrim')!;
    mapElementStyles(scrim, DEFAULT_THEME);
    const mapped = parseCssColor(scrim.style.getPropertyValue('--semantic-dark-background'))!;
    expect(relativeLuminance(mapped)).toBeLessThan(0.05);
    expect(mapped.a).toBeCloseTo(0.6, 2);
  });

  it('keeps low-alpha dark chips and non-overlay tints visible against their darkened parent', () => {
    document.body.innerHTML = `
      <div id="card" style="background-color:#ffffff">
        <span id="chip" style="background-color:rgba(0, 0, 0, 0.2)">Tag</span>
        <span id="hover-pill" style="background-color:rgba(0, 0, 0, 0.5)">Static pill</span>
      </div>`;
    const card = document.querySelector<HTMLElement>('#card')!;
    const chip = document.querySelector<HTMLElement>('#chip')!;
    const pill = document.querySelector<HTMLElement>('#hover-pill')!;

    mapElementStyles(card, DEFAULT_THEME);
    mapElementStyles(chip, DEFAULT_THEME);
    mapElementStyles(pill, DEFAULT_THEME);

    const mappedParent = parseCssColor(card.style.getPropertyValue('--semantic-dark-background'))!;
    const mappedChip = parseCssColor(chip.style.getPropertyValue('--semantic-dark-background'))!;
    const mappedPill = parseCssColor(pill.style.getPropertyValue('--semantic-dark-background'))!;

    const authoredContrast = contrastRatio(
      compositeSrgb(parseCssColor('rgba(0, 0, 0, 0.2)')!, parseCssColor('#ffffff')!),
      parseCssColor('#ffffff')!,
    );
    const mappedChipContrast = contrastRatio(compositeSrgb(mappedChip, mappedParent), mappedParent);
    expect(mappedChipContrast).toBeGreaterThanOrEqual(1.5);
    expect(mappedChipContrast).toBeGreaterThanOrEqual(authoredContrast);

    // Non-overlay static pill (even at alpha 0.5) must not be treated as a viewport scrim.
    const mappedPillContrast = contrastRatio(compositeSrgb(mappedPill, mappedParent), mappedParent);
    expect(mappedPillContrast).toBeGreaterThan(2.5);
  });

  it('does not treat empty dark wrappers or light/accent buttons as dark islands', () => {
    document.body.innerHTML = `
      <div id="logo-box" style="background-color:#000000;color:#000000"><img alt="logo"></div>
      <button id="red-btn" style="background-color:#c62828;color:#ffffff">Alert</button>`;
    const logoBox = document.querySelector<HTMLElement>('#logo-box')!;
    const redBtn = document.querySelector<HTMLElement>('#red-btn')!;

    mapElementStyles(logoBox, DEFAULT_THEME);
    mapElementStyles(redBtn, DEFAULT_THEME);

    const boxBg = parseCssColor(logoBox.style.getPropertyValue('--semantic-dark-background'))!;
    expect(relativeLuminance(boxBg)).toBeGreaterThan(0.8);
    const redBg = parseCssColor(redBtn.style.getPropertyValue('--semantic-dark-background'))!;
    expect(redBg).not.toEqual(parseCssColor('#c62828'));
    restoreElementStyles(logoBox);
    restoreElementStyles(redBtn);
  });
});
