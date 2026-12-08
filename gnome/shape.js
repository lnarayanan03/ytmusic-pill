'use strict';

// The pill's outline, shared by every layer (background, edge lights, the
// video and its shaders, the ambient light) so their edges match exactly.

// Corner radius: 10 px on a normal bar, rounder as the pill grows taller
// (a tall pill with 10 px corners looks square).
export function pillRadius(h) {
    return Math.min(h / 2, Math.max(10, h * 0.24));
}

// Apple-style continuous corners: a superellipse (|x|^4 + |y|^4 = 1)
// instead of a circular arc, reaching a little further along the sides so
// the curve starts gently. cornerExt = how far it reaches; the shaders in
// video.js / strip.js use the same exponent and extent.
export const CORNER_N = 4;
export function cornerExt(R, h, w = Infinity) {
    return Math.max(0, Math.min(R * 1.9, h / 2, w / 2));
}

// the pill outline with continuous corners; r = pillRadius (not the extent)
export function squirclePath(cr, x, y, w, h, r) {
    const e = cornerExt(r, h, w);
    cr.newPath();
    if (e <= 0.5) { cr.rectangle(x, y, w, h); return; }
    const N = 14, pw = 2 / CORNER_N;
    // corner centres, clockwise from top-right, with their quadrant signs
    const cs = [[x + w - e, y + e, 1, -1, 0], [x + w - e, y + h - e, 1, 1, 1],
        [x + e, y + h - e, -1, 1, 2], [x + e, y + e, -1, -1, 3]];
    let first = true;
    for (const [cx, cy, sx, sy, q] of cs) {
        for (let i = 0; i <= N; i++) {
            // t runs from the top/bottom edge to the side (or back), clockwise
            let t = (i / N) * Math.PI / 2;
            if (q === 0 || q === 2) t = Math.PI / 2 - t;
            const px = cx + sx * e * Math.pow(Math.cos(t), pw);
            const py = cy + sy * e * Math.pow(Math.sin(t), pw);
            if (first) { cr.moveTo(px, py); first = false; } else cr.lineTo(px, py);
        }
    }
    cr.closePath();
}
