/** Markmap viewer for a Study Studio topic tree. Labels stay text; IDs stay ours. */

const VIEW = "https://cdn.jsdelivr.net/npm/@markmap/view@1.2.0/+esm";

let lib = null;

export async function loadMarkmap() {
  if (lib) return lib;
  lib = await import(VIEW);
  return lib;
}

export function toMarkmap(node) {
  return {
    id: node.id,
    type: "heading",
    content: [{ type: "text", value: node.label }],
    notes: [],
    data: { topic_id: node.topic_id || node.id },
    children: (node.children || []).map(toMarkmap),
  };
}

function scheme() {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function mapOptions() {
  return {
    autoFit: true,
    pan: true,
    zoom: true,
    colorScheme: scheme(),
    foldLevel: 3,
    fitPadding: 28,
    duration: 280,
  };
}

export async function drawMap(svg, tree, onNode) {
  const { Markmap } = await loadMarkmap();
  const root = toMarkmap(tree);
  const mm = Markmap.create(svg, root, mapOptions());
  const click = (event) => {
    const hit = mm.hitAt(...mm.layoutPoint(event.clientX, event.clientY));
    if (hit?.kind === "toggle") return;
    if (hit?.kind === "node") onNode(hit.nodeId);
  };
  svg.addEventListener("click", click);
  const themeWatch = new MutationObserver(() => {
    mm.setOptions({ colorScheme: scheme() });
    mm.fit();
  });
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const refit = () => mm.fit();
  requestAnimationFrame(refit);
  setTimeout(refit, 80);
  setTimeout(refit, 240);
  return {
    mm,
    destroy() {
      svg.removeEventListener("click", click);
      themeWatch.disconnect();
      mm.destroy();
    },
    setTree(next) {
      mm.setTree(toMarkmap(next), mapOptions());
      mm.foldToLevel?.(3);
      mm.fit();
    },
    fit() {
      mm.fit();
    },
    focus(id) {
      mm.focusNode(id);
    },
  };
}
