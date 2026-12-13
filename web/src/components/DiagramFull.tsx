import { FullScreen } from "./graph.tsx";

/** A rendered (sanitized) Mermaid diagram at natural size in the shared full-screen overlay; scrolls when larger than the window. */
export default function DiagramFull({ svg, onClose }: { svg: string; onClose: () => void }) {
  const probe = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
  const vb = (probe.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  const size = { width: vb[2] || 800, height: vb[3] || 600 };
  return (
    <FullScreen label="Diagram" bar={<strong className="pd-full-title">Diagram</strong>} onClose={onClose}>
      {() => ({
        size,
        render: (zoom) => <div style={{ width: size.width * zoom, flex: "none", margin: "auto" }} dangerouslySetInnerHTML={{ __html: svg }} />,
      })}
    </FullScreen>
  );
}
