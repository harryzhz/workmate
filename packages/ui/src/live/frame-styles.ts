// Author rules, including their own layers, take precedence over these defaults.
export const FRAME_STYLES = `
  @layer wm-base {
    *, *::before, *::after { box-sizing: border-box; }
    body {
      --wm-action: color-mix(in srgb, var(--wm-accent) 60%, var(--wm-ink));
      margin: 0; display: flow-root; overflow-wrap: anywhere;
      background: var(--wm-bg); color: var(--wm-ink);
      font: clamp(14px, 13px + .3vw, 16px)/1.55 var(--wm-font);
      font-variant-numeric: tabular-nums;
    }
    h1, h2, h3, h4, h5, h6 {
      margin: 0 0 .5em; line-height: 1.3; font-weight: 650; text-wrap: balance;
    }
    h1 { font-size: clamp(1.3em, 1em + 1.2vw, 1.9em); }
    h2 { font-size: 1.2em; }
    h3, h4, h5, h6 { font-size: 1em; }
    p, figure { margin: 0 0 .75em; }
    figcaption, small, caption, dt { font-size: .875em; color: var(--wm-muted); }
    output { font-weight: 620; color: var(--wm-action); }
    code, pre, kbd { font-family: var(--wm-mono); }
    pre { overflow: auto; }
    canvas, svg, img { max-width: 100%; }
    svg:not([fill]) { fill: currentColor; }
    svg:not([font-size]) { font-size: max(12px, .875em); }
    table { border-collapse: collapse; }
    th, td { text-align: start; padding: .45em .6em; border-bottom: 1px solid var(--wm-border); }
    th { font-weight: 550; color: var(--wm-muted); }

    input, button, select, textarea {
      min-width: 0; max-width: 100%; font: inherit; font-variant-numeric: tabular-nums;
      line-height: 1.4; color: inherit; accent-color: var(--wm-accent);
    }
    button, select, textarea, input:not([type=range], [type=radio], [type=checkbox], [type=color]) {
      border: 1px solid var(--wm-border); background: var(--wm-surface);
      border-radius: .6em; padding: .5em .85em;
    }
    button { font-weight: 550; overflow-wrap: anywhere; }
    :where(button, select, input:is([type=range], [type=radio], [type=checkbox])) { cursor: pointer; }
    input[type=range] { vertical-align: middle; margin: 0; height: 36px; width: min(100%, 18rem); }
    @media (forced-colors: none) {
      @supports selector(input::-webkit-slider-thumb) {
        input[type=range] { appearance: none; background: transparent; }
        input[type=range]::-webkit-slider-runnable-track {
          height: 4px; border-radius: 4px;
          background: color-mix(in srgb, var(--wm-ink) 38%, var(--wm-bg));
        }
        input[type=range]::-webkit-slider-thumb {
          appearance: none; width: 18px; height: 18px; margin-top: -7px;
          background: var(--wm-accent); border: 2px solid var(--wm-bg); border-radius: 50%;
          box-shadow: 0 0 0 1px var(--wm-accent);
        }
      }
    }
    @media (pointer: coarse) {
      button, select, textarea, input:not([type=range], [type=radio], [type=checkbox], [type=color]) {
        padding-block: .8em;
      }
      input[type=range] { height: 44px; }
    }
    @media (hover: hover) {
      button:where(:enabled):hover { background: color-mix(in srgb, var(--wm-action) 7%, var(--wm-surface)); }
    }
    button:is([aria-pressed=true], [aria-selected=true], [aria-expanded=true]) {
      color: var(--wm-action); border-color: currentColor;
      background: color-mix(in srgb, var(--wm-action) 11%, var(--wm-bg));
    }
    button:where(:enabled):active { background: color-mix(in srgb, var(--wm-action) 19%, var(--wm-surface)); }
    :disabled, [aria-disabled=true] { opacity: .55; cursor: default; }
    :focus-visible { outline: 2px solid var(--wm-accent); outline-offset: 2px; }
    input[type=range]:focus-visible { outline-offset: -2px; }
  }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
`
