#!/usr/bin/env node
/**
 * svg-clip-baker.js
 *
 * Flatten simple clip-path groups into real geometry, preserve visual style,
 * bake transforms (optional), keep z‑order, and export a clean SVG suitable
 * for Blender. Written for Node + Paper.js + jsdom.
 *
 * Features
 * - Flattens groups with `clip-path`, **including arbitrarily nested clips** (leaf‑first multi‑pass).
 * - Unions multiple shapes inside a single <clipPath>.
 * - Applies global transforms to geometry (opt‑out via --apply-transforms=false).
 * - Optionally expands strokes to fills before boolean ops (--expand-stroke=true).
 * - Maintains paint (z) order within each baked group.
 * - Removes empty groups and redundant canvas-sized clipPaths.
 * - Ensures proper width/height/viewBox on output.
 * - Unwraps up to two top-level <g> wrappers (after <defs>) for Blender.
 *
 * Assumptions & unit model (nested clips supported)
 * - A “clip unit” is any <g> whose Paper.js `clipped === true`.
 * - The **clip region of a unit** is built from its **direct** clip‑mask children (we traverse inside those to collect geometry,
 *   but we do **not** use descendants from nested clipped subgroups to define the current unit’s clip).
 * - Subjects for a unit are all paintable descendants under that group **excluding**:
 *     • items flagged as clip masks, and
 *     • any **nested clipped subgroups** (those are baked in an earlier pass).
 *
 * Typical patterns
 *  1) Single level:
 *     <g id="clip-A">
 *       [base shapes outside the clipped subgroup]
 *       <clipPath id="cpA">…</clipPath>
 *       <g clip-path="url(#cpA)"> …subjects… </g>
 *     </g>
 *
 *  2) Nested levels (any depth):
 *     <g id="clip-A">
 *       <clipPath id="cpA">…</clipPath>
 *       <g clip-path="url(#cpA)">
 *         …subjects…
 *         <g id="clip-B">
 *           <clipPath id="cpB">…</clipPath>
 *           <g clip-path="url(#cpB)"> …nested subjects… </g>
 *         </g>
 *       </g>
 *     </g>
 *
 * Processing strategy
 * - Run **leaf‑first**: find clipped groups with no clipped descendants, bake them; repeat until none remain.
 * - Each unit’s <clipPath> content is assumed **userSpaceOnUse** (no objectBoundingBox support).
 * - If a <clipPath> has multiple shapes, they are **unioned** before intersection with subjects.
 *
 * CLI
 *   node bake-clips.js input.svg \
 *     --out output.svg \
 *     --apply-transforms=true \
 *     --expand-stroke=false \
 *     --simplify=0 \
 *     --verbose
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas } from "canvas";
import paper from "paper";
import { JSDOM } from "jsdom";
import formatXML from "xml-formatter";

// -----------------------------------------------------------------------------
// Environment bootstrap (Paper.js expects window/document/self/DOMParser etc.)
// -----------------------------------------------------------------------------
const { window } = new JSDOM(`<!doctype html><html><body></body></html>`, {
  contentType: "text/html",
});
globalThis.window = window;
globalThis.document = window.document;
globalThis.self = window;
globalThis.DOMParser = window.DOMParser;
globalThis.XMLSerializer = window.XMLSerializer;

// -----------------------------------------------------------------------------
// Path + CLI parsing
// -----------------------------------------------------------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) { args._.push(token); continue; }
    const [k, raw] = token.slice(2).split("=");
    let v = raw;
    if (v === undefined) {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) { v = next; i++; } else { v = true; }
    }
    if (typeof v === "string" && /^(true|false)$/i.test(v)) v = v.toLowerCase() === "true";
    args[k] = v;
  }
  return args;
}

const args = parseArgs(process.argv);
if (args._.length === 0) {
  console.error("Usage: node bake-clips.js input.svg [--out out.svg] [--apply-transforms=true] [--expand-stroke=false] [--simplify=0] [--verbose]");
  process.exit(1);
}

const inPath = args._[0];
if (!fs.existsSync(inPath)) {
  console.error("Input file not found:", inPath);
  process.exit(1);
}

const outPath          = args.out || inPath.replace(/\.svg$/i, ".baked.svg");
const APPLY_TRANSFORMS = args["apply-transforms"] !== false;
const EXPAND_STROKE    = args["expand-stroke"] === true;
const VERBOSE          = !!args["verbose"];
const SIMPLIFY         = Math.max(0, parseFloat(args.simplify ?? "0")) || 0;

const vlog = (...m) => { if (VERBOSE) console.log("[bake]", ...m); };

// -----------------------------------------------------------------------------
// Read SVG + viewBox
// -----------------------------------------------------------------------------
const svgText = fs.readFileSync(inPath, "utf8");
const parser = new window.DOMParser();
const svgDoc = parser.parseFromString(svgText, "image/svg+xml");
const svgEl = svgDoc.documentElement;

// Canvas/view fallback if no viewBox
let viewW = 1024, viewH = 768;
const vb = svgEl.getAttribute("viewBox");
if (vb) {
  const parts = vb.trim().split(/[ ,]+/).map(Number);
  if (parts.length === 4 && parts.every(Number.isFinite)) {
    viewW = Math.max(1, parts[2]);
    viewH = Math.max(1, parts[3]);
  }
}

// -----------------------------------------------------------------------------
// Paper.js setup
// -----------------------------------------------------------------------------
paper.setup(new createCanvas(viewW, viewH));         // sets a default Project + View
paper.view.viewSize = new paper.Size(viewW, viewH);  // be explicit

// Create a fresh project for our work; ensure its view matches too
const project = new paper.Project();
project.view.viewSize = new paper.Size(viewW, viewH);

// Import parsed DOM node (not raw string) → keeps defs/ids intact
const root = project.importSVG(svgEl, { expandShapes: true });

/** Helpers: type checks / conversion */
const isPathLike = it => it instanceof paper.Path || it instanceof paper.CompoundPath;
const hasToPath  = it => typeof it?.toPath === "function";

/** Create a path clone from any vector item (non-inserted). */
function toPathClone(item) {
  if (isPathLike(item)) return item.clone({ insert: false });
  if (hasToPath(item)) {
    const p = item.toPath(true); // returns new Path
    p.remove();                  // ensure not inserted
    return p;
  }
  return null;
}

/** Bake global transform into geometry (returns a new non-inserted path). */
function bakeGlobalTransform(pathLike, sourceItem) {
  if (!APPLY_TRANSFORMS) return pathLike;
  const baked = pathLike.clone({ insert: false });
  baked.transform(sourceItem.globalMatrix);
  baked.matrix.reset(); // clear residual transform
  return baked;
}

/** Expand stroke to fill if requested (best-effort for Path). */
function expandStrokeIfNeeded(item) {
  if (!EXPAND_STROKE) return null;
  if (item instanceof paper.Path && item.strokeColor && item.strokeWidth) {
    try {
      const outline = item.expand(item.strokeWidth, {
        join: item.strokeJoin,
        cap: item.strokeCap,
        miterLimit: item.miterLimit,
      });
      outline.fillColor = item.strokeColor;
      outline.strokeColor = null;
      outline.remove(); // keep non-inserted until we need it
      return outline;
    } catch { /* fall through */ }
  }
  return null;
}

/** Copy relevant visual style props one by one (avoid shared refs). */
function copyVisualStyle(from, to) {
  to.fillColor   = from.fillColor;
  to.strokeColor = from.strokeColor;
  to.strokeWidth = from.strokeWidth;
  to.strokeJoin  = from.strokeJoin;
  to.strokeCap   = from.strokeCap;
  to.miterLimit  = from.miterLimit;
  to.dashArray   = from.dashArray;
  to.dashOffset  = from.dashOffset;
  to.opacity     = from.opacity;
  to.blendMode   = from.blendMode;
  to.windingRule = from.windingRule; // evenodd / nonzero
}

/** Union an array of non-inserted paths (returns one non-inserted path). */
function unionMany(paths) {
  if (!paths.length) return null;
  return paths.slice(1).reduce(
    (acc, p) => acc.unite(p, { insert: false }),
    paths[0].clone({ insert: false })
  );
}

/** DFS collection of paintable (vector/convertible) descendants (z‑order safe). */
function collectPaintItemsDFS(node) {
  const out = [];
  (function visit(n) {
    if (n.clipMask) return;                // ignore mask shapes
    if (n !== node && n.clipped === true) return; // do not descend into nested clipped subgroups
    if (isPathLike(n) || hasToPath(n)) out.push(n);
    if (n.children?.length) n.children.forEach(visit);
  })(node);
  return out;
}

/** Build a single baked (transform‑applied) path for a subject item. */
function subjectToBakedPath(subject) {
  // Try stroke expansion first if requested
  const expanded = expandStrokeIfNeeded(subject);
  if (expanded) return bakeGlobalTransform(expanded, subject);

  const p = toPathClone(subject);
  if (!p) return null;
  return bakeGlobalTransform(p, subject);
}

// -----------------------------------------------------------------------------
// Core: bake a single clipped group
// -----------------------------------------------------------------------------
function bakeClippedGroup(group) {
  // Only the immediate clip mask children define this group's clip
  const directClipItems = (group.children || []).filter(it => it.clipMask === true);
  if (!directClipItems.length) {
    vlog("No immediate clipMask items; removing clip:", group.name);
    group.clipped = false;
    return;
  }

  // Collect all geometry pieces that constitute the clip (handles grouped masks)
  const clipPieces = [];
  for (const cm of directClipItems) {
    const stack = [cm];
    while (stack.length) {
      const it = stack.pop();
      if (isPathLike(it) || hasToPath(it)) {
        const p = toPathClone(it);
        if (p) clipPieces.push(bakeGlobalTransform(p, it));
      } else if (it.children?.length) {
        stack.push(...it.children);
      }
    }
  }

  const clipRegion = unionMany(clipPieces.filter(Boolean));
  if (!clipRegion) {
    vlog("Clip region empty; removing clip.");
    group.clipped = false;
    directClipItems.forEach(it => it.remove());
    return;
  }

  // Subjects in paint order (excluding masks and nested clipped subgroups)
  const subjects = collectPaintItemsDFS(group);

  for (const subj of subjects) {
    const geom = subjectToBakedPath(subj);
    if (!geom) { subj.remove(); continue; }

    let cut = null;
    try {
      cut = geom.intersect(clipRegion, { insert: true });
    } catch (e) {
      vlog("Intersection failed for item:", subj.name || subj.type, e?.message || e);
      continue;
    }

    if (!cut || cut.isEmpty()) { subj.remove(); continue; }

    copyVisualStyle(subj, cut);
    cut.matrix.reset();

    try {
      subj.parent.addChild(cut);
      cut.index = subj.index + 1;
      subj.remove();
    } catch {}
  }

  // Remove mask shapes and clear flag
  directClipItems.forEach(it => it.remove());
  group.clipped = false;
}

// -----------------------------------------------------------------------------
// Process all clipped groups (deepest-first scheduler)
// -----------------------------------------------------------------------------
function processAllClippedGroups(rootNode, maxPasses = 64) {
  let pass = 0;
  while (pass++ < maxPasses) {
    const all = rootNode.getItems({
      recursive: true,
      match: it => it instanceof paper.Group && it.clipped === true,
    });

    if (!all.length) break;

    // Select only "leaf" clipped groups (no descendant clipped groups)
    const leafs = all.filter(g => !g.getItems({
      recursive: true,
      match: it => it instanceof paper.Group && it !== g && it.clipped === true,
    }).length);

    if (!leafs.length) {
      // Fallback: process all deepest-first if leaf detection fails for some structure
      all.reverse().forEach(bakeClippedGroup);
      break;
    }

    leafs.forEach(bakeClippedGroup);
  }
}

processAllClippedGroups(root);

// -----------------------------------------------------------------------------
// Cleanup: prune empty groups (post-order)
// -----------------------------------------------------------------------------
function pruneEmptyGroups(node) {
  if (!node?.children) return;
  node.children.slice().forEach(pruneEmptyGroups);
  if (node instanceof paper.Group && node.children.length === 0) node.remove();
}
pruneEmptyGroups(root);

// -----------------------------------------------------------------------------
// Optional geometry simplify (per-path tolerance, non-inserted safe)
// -----------------------------------------------------------------------------
if (SIMPLIFY > 0) {
  const items = project.activeLayer.getItems({
    recursive: true,
    match: it => it instanceof paper.Path || it instanceof paper.CompoundPath,
  });
  for (const p of items) { try { p.simplify(SIMPLIFY); } catch {} }
}

// -----------------------------------------------------------------------------
// Export as DOM node + post-process
// -----------------------------------------------------------------------------
const bounds = project.activeLayer.bounds;
const sceneW = bounds.width;
const sceneH = bounds.height;

// Normalize 0..1 → px (common after some upstreams)
const targetW = 1080, targetH = 1920;
const isNormalized = sceneW <= 1.01 && sceneH <= 1.01;
if (isNormalized) {
  project.activeLayer.translate(new paper.Point(-bounds.x, -bounds.y));
  project.activeLayer.scale(targetW, targetH, new paper.Point(0, 0));
}

// Export SVG tree (keep groups; bounds "view" avoids accidental crop)
const outNode = project.exportSVG({ asString: false, bounds: "view" });

// ---- DOM helpers (jsdom) ----
const ELEM = 1;

function walk(node, fn) {
  if (!node) return;
  if (node.nodeType === ELEM) fn(node);
  for (const ch of Array.from(node.childNodes || [])) walk(ch, fn);
}

/** Remove clipPaths that are exact canvas guards (rect == viewport, no transform) and drop their usages. */
function removeRedundantCanvasClips(svgRoot, finalW, finalH) {
  const toRemove = new Set();
  const clipPaths = [];
  walk(svgRoot, n => { if (n.tagName?.toLowerCase() === "clippath") clipPaths.push(n); });

  for (const cp of clipPaths) {
    const id = cp.getAttribute("id"); if (!id) continue;
    const kids = Array.from(cp.childNodes || []).filter(n => n.nodeType === ELEM);
    if (kids.length !== 1 || kids[0].tagName?.toLowerCase() !== "rect") continue;

    const rect = kids[0];
    const x = parseFloat(rect.getAttribute("x") ?? "0");
    const y = parseFloat(rect.getAttribute("y") ?? "0");
    const w = parseFloat(rect.getAttribute("width")  ?? "0");
    const h = parseFloat(rect.getAttribute("height") ?? "0");
    if (!rect.hasAttribute("transform") && x === 0 && y === 0 && w === finalW && h === finalH) {
      toRemove.add(id);
      cp.parentNode?.removeChild(cp);
    }
  }

  if (!toRemove.size) return;

  walk(svgRoot, node => {
    const val = node.getAttribute?.("clip-path");
    if (!val) return;
    const m = val.match(/^url\(#([^)]+)\)$/);
    if (m && toRemove.has(m[1])) node.removeAttribute("clip-path");
  });
}

/** Ensure unique ids across the document. */
function dedupeIds(svgRoot) {
  const seen = new Map();
  walk(svgRoot, node => {
    if (!node.hasAttribute?.("id")) return;
    const id = node.getAttribute("id"); if (!id) return;

    if (!seen.has(id)) { seen.set(id, node); return; }
    let base = id.endsWith("-shape") ? id : id + "-shape";
    let i = 1, next = base;
    while (seen.has(next)) next = `${base}-${i++}`;
    node.setAttribute("id", next);
    seen.set(next, node);
  });
}

/** Unwrap up to `times` top-level <g> wrappers after optional <defs>. */
function unwrapTopGroups(svgRoot, times = 2) {
  for (let i = 0; i < times; i++) {
    let node = svgRoot.firstElementChild;
    if (node?.tagName?.toLowerCase() === "defs") node = node.nextElementSibling;
    if (!node || node.tagName?.toLowerCase() !== "g") break;

    while (node.firstChild) svgRoot.insertBefore(node.firstChild, node);
    svgRoot.removeChild(node);
  }
}

// Final size (after potential normalization)
const finalW = isNormalized ? targetW : Math.max(1, Math.round(project.activeLayer.bounds.width));
const finalH = isNormalized ? targetH : Math.max(1, Math.round(project.activeLayer.bounds.height));

// Post-process DOM tree
removeRedundantCanvasClips(outNode, finalW, finalH);
dedupeIds(outNode);
unwrapTopGroups(outNode, 2);

// Enforce viewport on <svg>
outNode.setAttribute("width",  String(finalW));
outNode.setAttribute("height", String(finalH));
outNode.setAttribute("viewBox", `0 0 ${finalW} ${finalH}`);

// Serialize + pretty print
const rawXml = new window.XMLSerializer().serializeToString(outNode);
const prettyXml = formatXML(rawXml, { indentation: "  ", collapseContent: true });

fs.writeFileSync(outPath, prettyXml, "utf8");
console.log("Baked →", outPath);

if (VERBOSE) {
  console.log("Scene:", { sceneW, sceneH, isNormalized, finalW, finalH });
  console.log("Options:", { APPLY_TRANSFORMS, EXPAND_STROKE, SIMPLIFY });
}
