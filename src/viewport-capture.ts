interface MoveParent {
  moveBefore(node: Element, reference: Element | null): void;
}
interface DrawableCanvas extends HTMLCanvasElement, MoveParent {
  requestPaint(): void;
}
interface DrawableContext extends CanvasRenderingContext2D {
  drawElementImage(element: HTMLElement, x: number, y: number, width: number, height: number): void;
}

export function supportsVideoExport() {
  return typeof VideoEncoder !== 'undefined' && 'content' in HTMLCanvasElement.prototype &&
    'requestPaint' in HTMLCanvasElement.prototype && 'drawElementImage' in CanvasRenderingContext2D.prototype;
}

export function viewportCapture(app: HTMLElement, width: number, height: number, dpi: number) {
  if (!supportsVideoExport()) throw new Error('This browser does not support HTML-in-Canvas video export.');
  const canvas = document.createElement('canvas') as DrawableCanvas;
  canvas.className = 'export-canvas';
  canvas.setAttribute('content', 'drawable');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false }) as DrawableContext | null;
  if (!context) throw new Error('Cannot initialize HTML-in-Canvas.');
  const ctx = context;
  const parent = app.parentElement as HTMLElement & MoveParent;
  app.before(canvas);
  canvas.moveBefore(app, null);
  app.setAttribute('drawable', '');
  app.style.width = `${width * 96 / dpi}px`;
  app.style.height = `${height * 96 / dpi}px`;
  const children = app.getElementsByTagName('canvas');
  function drawCanvases() {
    // Chromium can omit nested canvas content from drawElementImage (crbug.com/576333009).
    // Composite the original canvas surfaces directly, respecting scrollport clipping.
    const bounds = canvas.getBoundingClientRect();
    ctx.save();
    ctx.scale(width / bounds.width, height / bounds.height);
    ctx.translate(-bounds.left, -bounds.top);
    for (const child of children) {
      const rect = child.getBoundingClientRect();
      if (!rect.width || !rect.height || !child.width || !child.height) continue;
      let left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom;
      for (let ancestor = child.parentElement; ancestor && ancestor !== app; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
        const clip = ancestor.getBoundingClientRect();
        if (style.overflowX !== 'visible') { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
        if (style.overflowY !== 'visible') { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
      }
      if (right <= left || bottom <= top) continue;
      const sx = child.width / rect.width, sy = child.height / rect.height;
      ctx.drawImage(child, (left - rect.left) * sx, (top - rect.top) * sy, (right - left) * sx, (bottom - top) * sy,
        left, top, right - left, bottom - top);
    }
    ctx.restore();
  }
  function close() {
    app.removeAttribute('drawable');
    app.style.removeProperty('width');
    app.style.removeProperty('height');
    parent.moveBefore(app, canvas);
    canvas.remove();
  }
  return {
    canvas,
    close,
    async paint(signal: AbortSignal) {
      signal.throwIfAborted();
      const done = Promise.withResolvers<void>();
      function draw() {
        try {
          ctx.drawElementImage(app, 0, 0, width, height);
          drawCanvases();
          done.resolve();
        }
        catch (error) { done.reject(error); }
      }
      const abort = () => done.reject(signal.reason);
      canvas.addEventListener('paint', draw, { once: true });
      signal.addEventListener('abort', abort, { once: true });
      try { canvas.requestPaint(); await done.promise; }
      finally {
        canvas.removeEventListener('paint', draw);
        signal.removeEventListener('abort', abort);
      }
    },
    showFinal(returnFocus: HTMLElement) {
      // The existing backing surface still contains the last encoder input. Do not repaint it
      // when switching the live transport back to pause or restoring its sample rate.
      app.inert = true;
      canvas.classList.add('is-final');
      canvas.tabIndex = 0;
      canvas.setAttribute('role', 'button');
      canvas.title = 'Final video frame — click or press Esc to return to the player';
      canvas.setAttribute('aria-label', 'Final video frame. Return to the player');
      const dismiss = () => {
        close();
        app.inert = false;
        returnFocus.focus();
      };
      canvas.addEventListener('click', dismiss, { once: true });
      canvas.addEventListener('keydown', event => {
        if (!['Escape', 'Enter', ' ', 'Tab'].includes(event.key)) return;
        event.preventDefault();
        dismiss();
      });
      canvas.focus({ focusVisible: false } as FocusOptions);
    },
  };
}
