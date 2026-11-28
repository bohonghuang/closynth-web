// Native right click on desktop; an unmoved hold on touch. Shift+Enter is the keyboard equivalent.
export function secondaryAction(button: HTMLButtonElement, action: () => void) {
  let timer: number | undefined;
  let held = false;
  let x = 0, y = 0;
  const cancel = () => { clearTimeout(timer); };
  button.addEventListener('pointerdown', event => {
    cancel();
    held = false;
    if (event.pointerType !== 'touch' || !event.isPrimary) return;
    x = event.clientX;
    y = event.clientY;
    timer = window.setTimeout(() => {
      if (button.disabled) return;
      held = true;
      action();
    }, 550);
  });
  button.addEventListener('pointermove', event => {
    if (Math.abs(event.clientX - x) > 10 || Math.abs(event.clientY - y) > 10) cancel();
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(event, cancel);
  button.addEventListener('contextmenu', event => {
    event.preventDefault();
    cancel();
    if (!held && !button.disabled) {
      held = true;
      action();
    }
  });
  button.addEventListener('click', event => {
    if (!held || event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });
  button.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || !event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat && !button.disabled) action();
  });
  button.setAttribute('aria-keyshortcuts', 'Shift+Enter');
}
