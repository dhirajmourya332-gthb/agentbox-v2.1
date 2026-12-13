import { useSyncExternalStore } from "react";
import DOMPurify from "dompurify";

/**
 * Mermaid diagrams in rendered Markdown (reader, chat, share view, PDF). `mermaid` is a dynamic
 * import, fetched only when some HTML actually holds a ```mermaid block, so it stays out of the main bundle.
 * Documents are written by agents, so the source is untrusted: strict security level, plain SVG text
 * (no foreignObject) and the SVG goes through DOMPurify before it is inserted.
 */
export type DiagramTheme = "dark" | "light";

const SELECTOR = "pre > code.language-mermaid";
const cache = new Map<string, string>(); // theme + source -> sanitized SVG
let queue: Promise<unknown> = Promise.resolve(); // mermaid.render is not re-entrant
let seq = 0;

/** The portal's current theme (the switch sets data-theme; otherwise the OS decides). */
export function portalTheme(): DiagramTheme {
  const t = document.documentElement.dataset.theme;
  return t === "light" || t === "dark" ? t : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** The portal theme as state: follows the theme switch (data-theme) and the OS setting. */
export function useTheme(): DiagramTheme {
  return useSyncExternalStore(
    (cb) => {
      const mq = matchMedia("(prefers-color-scheme: light)");
      const mo = new MutationObserver(cb);
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      mq.addEventListener("change", cb);
      return () => { mo.disconnect(); mq.removeEventListener("change", cb); };
    },
    portalTheme,
  );
}

export const hasMermaid = (html: string) => html.includes("language-mermaid");

async function svgFor(src: string, theme: DiagramTheme): Promise<string> {
  const key = `${theme}\n${src}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const run = async () => {
    const { default: mermaid } = await import("mermaid");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: theme === "dark" ? "dark" : "default",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      fontFamily: "IBM Plex Sans, ui-sans-serif, system-ui, sans-serif",
    });
    const id = `mmd-${++seq}`;
    try {
      const { svg } = await mermaid.render(id, src);
      const clean = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, ADD_TAGS: ["style"] });
      if (!clean.includes("<svg")) throw new Error("empty diagram");
      cache.set(key, clean);
      if (cache.size > 100) cache.delete(cache.keys().next().value!);
      return clean;
    } finally {
      document.getElementById(id)?.remove(); // mermaid leaves its scratch/error node behind on failure
      document.getElementById(`d${id}`)?.remove();
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

function place(code: HTMLElement, svg: string | null, fit: boolean) {
  const pre = code.parentElement!;
  if (svg) {
    const box = document.createElement("div");
    box.className = "mermaid-box";
    box.innerHTML = svg;
    pre.replaceWith(box);
    const el = box.querySelector("svg");
    const w = el?.viewBox.baseVal?.width;
    if (el && w && !fit) {
      // On screen: a diagram about the box's width keeps its natural size; a larger one is fitted to the width
      // (height capped in CSS) when that stays readable (scale >= 0.5, or a tall diagram); a wide, short one keeps
      // its natural width and scrolls sideways. Expand opens any of them full size. The PDF (`fit`) is sized by its print CSS.
      const avail = box.clientWidth - 24;
      const h = el.viewBox.baseVal.height;
      if (avail > 0 && w <= avail * 1.1) { el.style.width = `${Math.round(w)}px`; el.style.maxWidth = "100%"; }
      else if (avail > 0 && avail / w < 0.5 && h <= w) { el.style.width = `${Math.round(w)}px`; el.style.maxWidth = "none"; }
      else { box.classList.add("fitted"); el.style.width = "100%"; }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn sm ghost mermaid-expand";
      btn.textContent = "Expand";
      btn.title = "Open the diagram full size";
      box.append(btn);
    }
  } else if (!pre.nextElementSibling?.classList.contains("mermaid-error")) {
    const note = document.createElement("p");
    note.className = "mermaid-error hint";
    note.textContent = "Diagram could not be rendered";
    pre.after(note);
  }
}

/** Replace the mermaid code blocks under `root` by diagrams (cached ones at once, no flash); a failing block stays as code with a note. */
export async function renderDiagrams(root: ParentNode, theme: DiagramTheme = portalTheme(), alive: () => boolean = () => true, fit = false) {
  const blocks = [...root.querySelectorAll<HTMLElement>(SELECTOR)];
  const pending: HTMLElement[] = [];
  for (const code of blocks) {
    const hit = cache.get(`${theme}\n${code.textContent ?? ""}`);
    if (hit) place(code, hit, fit);
    else pending.push(code);
  }
  for (const code of pending) {
    let svg: string | null = null;
    try { svg = await svgFor(code.textContent ?? "", theme); } catch { /* shown as code */ }
    if (!alive()) return;
    place(code, svg, fit);
  }
}

/** For the PDF: the same HTML with its diagrams rendered (light theme, readable on white). */
export async function withDiagrams(html: string): Promise<string> {
  if (!hasMermaid(html)) return html;
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  await renderDiagrams(tpl.content, "light", () => true, true);
  return tpl.innerHTML;
}
