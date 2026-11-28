// The photograph on screen: a base canvas with the picture (or a WebGL canvas when a tool renders it), and an overlay
// canvas the active tool draws on and receives pointer events from. Positions are passed around as fractions of the
// frame (u right, v down, 0..1), so tools never deal with screen pixels.
export class Viewer {
  constructor(root) {
    this.root = root;
    this.base = root.querySelector('#base'); this.gl = root.querySelector('#gl'); this.overlay = root.querySelector('#overlay');
    this.photo = null; this.painter = null; this.handlers = {}; this.width = 0; this.height = 0;
    const point = event => {
      const box = this.overlay.getBoundingClientRect();
      return { u: (event.clientX - box.left) / box.width, v: (event.clientY - box.top) / box.height, x: event.clientX - box.left, y: event.clientY - box.top, event };
    };
    let dragging = false;
    this.overlay.addEventListener('pointerdown', event => {
      if (!this.photo || event.button > 0) return;
      dragging = true; this.overlay.setPointerCapture(event.pointerId);
      this.handlers.down?.(point(event)); event.preventDefault();
    });
    this.overlay.addEventListener('pointermove', event => { if (!this.photo) return; (dragging ? this.handlers.move : this.handlers.hover)?.(point(event)); });
    const end = event => { if (!dragging) return; dragging = false; this.handlers.up?.(point(event)); };
    this.overlay.addEventListener('pointerup', end);
    this.overlay.addEventListener('pointercancel', end);
    new ResizeObserver(() => this.layout()).observe(root);
    addEventListener('resize', () => this.layout());
  }

  setPhoto(photo) {
    this.photo = photo;
    this.root.classList.toggle('empty', !photo);
    this.layout();
  }
  // Show the WebGL canvas in place of the plain picture (the aperture tool), or go back.
  useGL(on) { this.gl.hidden = !on; this.base.hidden = on; }
  setTool(painter, handlers, cursor = 'crosshair') { this.painter = painter; this.handlers = handlers || {}; this.overlay.style.cursor = cursor; this.redraw(); }

  layout() {
    if (!this.photo) return;
    const available = this.root.clientWidth, limit = Math.max(280, innerHeight - 170), aspect = this.photo.width / this.photo.height;
    let width = available, height = width / aspect;
    if (height > limit) { height = limit; width = height * aspect; }
    width = Math.round(width); height = Math.round(height);
    const dpr = Math.min(2, devicePixelRatio || 1);
    for (const canvas of [this.base, this.overlay, this.gl]) { canvas.style.width = width + 'px'; canvas.style.height = height + 'px'; }
    const changed = this.width !== width || this.height !== height || this.dpr !== dpr || this.drawn !== this.photo;
    this.width = width; this.height = height; this.dpr = dpr;
    if (changed) {
      this.base.width = this.overlay.width = Math.round(width * dpr); this.base.height = this.overlay.height = Math.round(height * dpr);
      const ctx = this.base.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.photo.bitmap, 0, 0, this.base.width, this.base.height);
      this.drawn = this.photo;
      this.onLayout?.(width, height, dpr);
    }
    this.redraw();
  }

  redraw() {
    const ctx = this.overlay.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    if (!this.photo || !this.painter) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.painter(ctx, { width: this.width, height: this.height, x: u => u * this.width, y: v => v * this.height });
  }
}

// Drawing helpers for overlays: marks that stay readable on any photograph (light stroke over a dark halo).
export function stroke(ctx, path, colour = '#f2a33a', width = 2) {
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(0, 0, 0, .65)'; ctx.lineWidth = width + 2.5; ctx.stroke(path);
  ctx.strokeStyle = colour; ctx.lineWidth = width; ctx.stroke(path);
}
export function line(ctx, x0, y0, x1, y1, colour, width) { const p = new Path2D(); p.moveTo(x0, y0); p.lineTo(x1, y1); stroke(ctx, p, colour, width); }
export function dot(ctx, x, y, colour = '#f2a33a', radius = 5) {
  const p = new Path2D(); p.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0, 0, 0, .65)'; ctx.fill(p); stroke(ctx, p, colour, 2);
}
export function label(ctx, text, x, y, colour = '#ece4d6') {
  ctx.font = '600 12.5px ui-monospace, Menlo, Consolas, monospace';
  const lines = String(text).split('\n'), width = Math.max(...lines.map(l => ctx.measureText(l).width)) + 12, height = lines.length * 16 + 6;
  const view = ctx.canvas.getBoundingClientRect();
  const left = Math.max(4, Math.min(view.width - width - 4, x + 10)), top = Math.max(4, Math.min(view.height - height - 4, y - height - 8));
  ctx.fillStyle = 'rgba(12, 10, 9, .86)';
  ctx.beginPath(); ctx.roundRect(left, top, width, height, 6); ctx.fill();
  ctx.fillStyle = colour; ctx.textBaseline = 'top';
  lines.forEach((l, i) => ctx.fillText(l, left + 6, top + 4 + i * 16));
}
