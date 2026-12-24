const svgNamespace = 'http://www.w3.org/2000/svg';

function copyLiveState(original: Element, copy: Element) {
  for (let from = original.firstElementChild, to = copy.firstElementChild; from && to;) {
    const next = to.nextElementSibling;
    if (from instanceof HTMLScriptElement || from.hasAttribute('hidden') || from.hasAttribute('data-record-overlay') ||
        (from instanceof HTMLDialogElement && !from.open) ||
        (from instanceof HTMLElement && from.popover && !from.matches(':popover-open'))) {
      to.remove();
    } else copyLiveState(from, to);
    from = from.nextElementSibling;
    to = next;
  }
  if (original instanceof HTMLCanvasElement) {
    const image = document.createElement('img');
    for (const { name, value } of copy.attributes) image.setAttribute(name, value);
    image.src = original.toDataURL();
    copy.replaceWith(image);
  } else if (original instanceof HTMLInputElement && original.type !== 'file') {
    copy.setAttribute('value', original.value);
    copy.toggleAttribute('checked', original.checked);
  } else if (original instanceof HTMLSelectElement && copy instanceof HTMLSelectElement) {
    for (let i = 0; i < original.options.length; i++) copy.options[i].toggleAttribute('selected', original.options[i].selected);
  }
  // Scroll offsets aren't serialized with the DOM. Translate only the contents of scrollers.
  if (original.scrollLeft || original.scrollTop) {
    for (const child of copy.children) {
      if (child instanceof HTMLElement || child instanceof SVGElement) {
        child.style.translate = `${-original.scrollLeft}px ${-original.scrollTop}px`;
      }
    }
  }
}

export function viewportCapture(width: number, height: number) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  const styles = document.createElementNS(svgNamespace, 'style');
  styles.textContent = Array.from(document.styleSheets, sheet =>
    Array.from(sheet.cssRules, rule => rule.cssText).join('\n')).join('\n');
  const region = document.createElementNS(svgNamespace, 'foreignObject');
  region.setAttribute('width', '100%');
  region.setAttribute('height', '100%');
  svg.append(styles, region);
  const background = getComputedStyle(document.documentElement).backgroundColor;
  const serializer = new XMLSerializer();
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const image = new Image();
  return async () => {
    const body = document.body.cloneNode(true) as HTMLElement;
    copyLiveState(document.body, body);
    body.style.width = `${width}px`;
    body.style.height = `${height}px`;
    region.replaceChildren(body);
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serializer.serializeToString(svg))}`;
    await image.decode();
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0);
    return canvas;
  };
}
