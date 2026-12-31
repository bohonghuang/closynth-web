export function setAppLayout(app: HTMLElement, width = window.innerWidth, height = window.innerHeight) {
  const layout = width < 768 && width < height ? (width <= 375 ? 'compact' : 'mobile') : 'desktop';
  const canPin = width >= 1200 && height >= 560;
  const changed = app.dataset.layout !== layout || app.classList.contains('playlist-can-pin') !== canPin;
  if (!changed) return;
  app.dataset.layout = layout;
  app.classList.toggle('playlist-can-pin', canPin);
  app.dispatchEvent(new Event('layoutchange'));
}
