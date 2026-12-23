"use strict";

// The empty-server campfire. The flame is drawn once as pixel paths; every animation frame is that drawing
// with its rows nudged sideways and its tips stretched, so it stays on the pixel grid and loops seamlessly.
const WIDTH = 96;
const FRAMES = 12;
const FRAME_MS = 250;
const FLAME_BASE_Y = 35;
const FLAME_LAYERS = [
  ["#db4727", "M38 29v-9h3v4h2v-8h3v-5h2V7h2v6h3v6h2v4h2v-6h2v12h-2v3H40v-3z"],
  ["#ff892c", "M40 28v-4h3v2h2v-8h3v-6h2v5h2v5h2v4h2v-3h2v5h-3v3h-3v2h-9v-3h-3z"],
  ["#ffcd52", "M43 30v-4h3v-4h2v-4h2v6h2v3h2v4h-3v2h-7v-3z"],
  ["#fff49c", "M46 32v-4h2v-4h2v4h2v3h-2v2h-4z"],
];
// x, y, height, delay and sideways drift for each rising spark.
const SPARKS = [
  [41, 9, 2, 0, 2],
  [54, 8, 2, 1.3, -2],
  [47, 5, 1, 2.4, 1],
  [36, 15, 2, 3.7, -1],
  [60, 14, 1, 4.8, 2],
];

function toPolygon(path) {
  const points = [];
  let x = 0;
  let y = 0;
  for (const [, cmd, args] of path.matchAll(/([MhHvV])([-\d. ]+)/g)) {
    const n = args.trim().split(/\s+/).map(Number);
    if (cmd === "M") [x, y] = n;
    else if (cmd === "h") x += n[0];
    else if (cmd === "H") x = n[0];
    else if (cmd === "v") y += n[0];
    else y = n[0];
    points.push([x, y]);
  }
  return points;
}

// Horizontal runs of filled pixels, as [y, xStart, xEnd].
function toRuns(points) {
  const ys = points.map((p) => p[1]);
  const runs = [];
  for (let y = Math.min(...ys); y < Math.max(...ys); y += 1) {
    const cuts = [];
    points.forEach(([x1, y1], i) => {
      const [x2, y2] = points[(i + 1) % points.length];
      if (x1 === x2 && y + 0.5 > Math.min(y1, y2) && y + 0.5 < Math.max(y1, y2)) cuts.push(x1);
    });
    cuts.sort((a, b) => a - b);
    for (let i = 0; i + 1 < cuts.length; i += 2) runs.push([y, cuts[i], cuts[i + 1]]);
  }
  return runs;
}

function renderFrame(runs, frame, layer) {
  const t = (frame / FRAMES) * Math.PI * 2;
  let path = "";
  for (let y = 2; y < FLAME_BASE_Y; y += 1) {
    const height = (FLAME_BASE_Y - y) / 28;
    // Tips rise and fall by about one pixel; the base stays planted on the logs.
    const stretch = 1 + 0.035 * Math.sin(t + layer * 0.9);
    const sourceY = Math.round(FLAME_BASE_Y - (FLAME_BASE_Y - y) / stretch);
    const sway = Math.round(1.1 * height * height * Math.sin(t - y * 0.2) + 0.35 * height * Math.sin(2 * t + y * 0.32 + layer));
    for (const [rowY, x1, x2] of runs) {
      if (rowY === sourceY) path += `M${x1 + sway} ${y}h${x2 - x1}v1h${x1 - x2}z`;
    }
  }
  return path;
}

const layerRuns = FLAME_LAYERS.map(([, path]) => toRuns(toPolygon(path)));
const flameFrames = Array.from({ length: FRAMES }, (_, frame) =>
  `<g class="flame" style="animation-delay:${(frame - FRAMES) * FRAME_MS}ms">${FLAME_LAYERS.map(([color], i) =>
    `<path fill="${color}" d="${renderFrame(layerRuns[i], frame, i)}"/>`).join("")}</g>`).join("");
const sparks = SPARKS.map(([x, y, h, delay, drift]) =>
  `<rect class="spark" x="${x}" y="${y}" width="1" height="${h}" fill="#f58939" style="animation-delay:-${delay}s;--drift:${drift}px"/>`).join("");

const CAMPFIRE_SVG = `<svg class="campfire" viewBox="0 0 ${WIDTH} 44" shape-rendering="crispEdges" aria-hidden="true">
          <path fill="#10131a" d="M17 37h10v-2h42v2h11v3H66v2H29v-2H17z"/>
          <path fill="#38483c" d="M12 35h5v-2h6v2h9v2H12zm52-1h6v-2h5v2h10v2H64zM3 38h7v1H3zm84-1h5v1h-5z"/>
          <path fill="#719262" d="M17 32h2v-4h2v6h-4zm8 1v-3h2v3zm48 0v-5h2v3h2v2zm6-2h2v3h-2z"/>
          <path fill="#713e32" d="M32 29h32v6h-4v4H36v-4h-4z"/>
          <path fill="#b46538" d="M32 29h6v3h5v2h10v-2h6v-3h5v5h-6v2H38v-2h-6z"/>
          <path class="embers" fill="#ec9a52" d="M33 30h3v3h-3zm27 0h3v3h-3zM37 35h5v2h-5zm17 0h5v2h-5z"/>
          ${flameFrames}
          ${sparks}
        </svg>`;

const CAMPFIRE_CSS = `
    .campfire { display: block; width: min(185px, 100%); margin: 0 auto; overflow: visible; }
    .campfire .flame { opacity: 0; animation: flame-frame ${FRAMES * FRAME_MS}ms step-end infinite; }
    .campfire .embers { animation: ember-glow 4.6s ease-in-out infinite alternate; }
    .campfire .spark { opacity: 0; animation: spark-rise 6s steps(18) infinite; }
    .empty-state.vacant { position: relative; isolation: isolate; }
    .empty-state.vacant::before {
      content: "";
      position: absolute;
      inset: 0;
      z-index: -1;
      background: radial-gradient(ellipse 105px 65px at 50% 40%, #eb7f3130, transparent);
      animation: fire-glow 4.6s ease-in-out infinite alternate;
    }
    @keyframes flame-frame { 0% { opacity: 1; } ${(100 / FRAMES).toFixed(4)}%, 100% { opacity: 0; } }
    @keyframes ember-glow { from { opacity: 0.7; } to { opacity: 1; } }
    @keyframes fire-glow { from { opacity: 0.6; } to { opacity: 1; } }
    /* Each spark climbs in about 1.6s, one pixel at a time, then waits out the rest of its cycle unseen. */
    @keyframes spark-rise {
      0% { opacity: 0; transform: translate(0, 9px); }
      4% { opacity: 1; }
      16% { opacity: 0.85; }
      27%, 100% { opacity: 0; transform: translate(var(--drift), -9px); }
    }
    @media (prefers-reduced-motion: reduce) {
      .campfire .flame, .campfire .embers, .campfire .spark, .empty-state.vacant::before { animation: none; }
      .campfire .flame:first-of-type, .campfire .spark:nth-of-type(-n + 3) { opacity: 1; }
    }
`;

module.exports = { CAMPFIRE_SVG, CAMPFIRE_CSS };
