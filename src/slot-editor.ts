import type { SlotAction, SlotResult, SlotValue, Snapshot } from './protocol.ts';

type Send = (action: SlotAction) => number | undefined;

export class SlotEditor {
  private readonly popup = document.createElement('span');
  private readonly labelRange = document.createRange();
  private readonly input: HTMLInputElement;
  private readonly lock: HTMLButtonElement;
  private readonly shackle: SVGPathElement;
  private readonly steppers: HTMLElement;
  private readonly error: HTMLElement;
  private anchor?: HTMLElement;
  private send?: Send;
  private requestId?: number;
  private watchId?: number;
  private value?: SlotValue;
  private editing = false;
  private closeOnSuccess = false;

  constructor(private readonly unwatch: (watchId: number) => void) {
    this.popup.className = 'numeric-editor slot-editor';
    this.popup.popover = 'manual';
    this.popup.innerHTML = `
      <button type="button" class="icon-button slot-lock" aria-label="Lock value" aria-pressed="false">
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="5" y="10" width="14" height="11" rx="2"/><path/>
        </svg>
      </button>
      <input type="text" class="numeric-field" spellcheck="false" autocomplete="off" title="Enter to apply; Escape to cancel">
      <span class="steppers"><button type="button" aria-label="Increase value">+</button><button type="button" aria-label="Decrease value">−</button></span>
      <span class="slot-error" role="alert" hidden></span>`;
    this.input = this.popup.querySelector('input')!;
    this.lock = this.popup.querySelector('.slot-lock')!;
    this.shackle = this.lock.querySelector('path')!;
    this.error = this.popup.querySelector('.slot-error')!;
    this.steppers = this.popup.querySelector('.steppers')!;
    const [up, down] = this.steppers.querySelectorAll('button');
    up.addEventListener('click', () => this.step(1));
    down.addEventListener('click', () => this.step(-1));
    this.lock.addEventListener('click', () => {
      if (this.value) this.submit(this.value.locked ? { action: 'unlock' } : { action: 'lock', source: this.input.value });
    });
    this.popup.addEventListener('wheel', event => {
      if (!this.value?.wheel || event.deltaY === 0 || event.ctrlKey) return;
      event.preventDefault();
      this.step(event.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    this.input.addEventListener('input', () => this.setError(''));
    this.input.addEventListener('focus', () => { this.editing = true; });
    this.input.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') this.finish();
      else if (this.value?.wheel && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) this.step(event.key === 'ArrowUp' ? 1 : -1);
      else return;
      event.preventDefault();
    });
    this.popup.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      this.anchor?.focus({ preventScroll: true });
      this.dismiss();
    });
    document.addEventListener('pointerdown', event => {
      if (this.anchor && !this.popup.contains(event.target as Node)) {
        if (this.editing) this.finish(true);
        else this.dismiss();
      }
    }, true);
    // Pointer boundary events can fire on layout changes even when the mouse is still.
    document.addEventListener('pointermove', event => {
      if (!this.editing && this.anchor && event.pointerType !== 'touch' &&
          !this.popup.parentElement?.contains(event.target as Node)) this.dismiss();
    }, true);
    document.documentElement.addEventListener('pointerleave', event => {
      if (!this.editing && event.pointerType !== 'touch') this.dismiss();
    });
    const reposition = (event: Event) => {
      if (!this.anchor || (event.target instanceof Node && !event.target.contains(this.anchor))) return;
      if (this.editing) this.place();
      else this.dismiss();
    };
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
  }

  bind(anchor: HTMLElement, label: Text, name: string, send: Send): void {
    const hit = label.parentElement!;
    // Only actual mouse movement opens the editor, not pointerenter caused by closing an overlay.
    hit.addEventListener('pointermove', event => {
      if (!this.editing && this.anchor !== anchor && event.pointerType !== 'touch') this.show(anchor, label, name, send);
    });
    anchor.addEventListener('focus', () => {
      if (!this.editing && anchor.matches(':focus-visible')) this.show(anchor, label, name, send);
    });
    anchor.addEventListener('focusout', event => {
      if (this.anchor !== anchor || anchor.contains(event.relatedTarget as Node | null)) return;
      if (!this.editing) this.dismiss();
      else if (event.relatedTarget) this.finish(true);
    });
    const focusInput = () => {
      this.show(anchor, label, name, send);
      if (this.anchor === anchor) this.input.focus({ preventScroll: true });
    };
    hit.addEventListener('click', event => { if (!this.popup.contains(event.target as Node)) focusInput(); });
    anchor.addEventListener('keydown', event => {
      if (event.target !== anchor) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        focusInput();
      } else if (event.key === 'Escape') this.dismiss(anchor);
    });
  }

  refresh({ requestId, source }: NonNullable<Snapshot['watchedSlot']>): void {
    if (requestId !== this.watchId || this.editing || this.requestId !== undefined ||
        !this.value || this.value.source === source) return;
    this.value.source = source;
    this.setSource(source, this.value.integer);
  }

  dismiss(root?: HTMLElement): void {
    if (!this.anchor || (root && !root.contains(this.anchor))) return;
    this.anchor = undefined;
    this.send = undefined;
    this.requestId = undefined;
    if (this.watchId !== undefined) this.unwatch(this.watchId);
    this.watchId = undefined;
    this.value = undefined;
    this.editing = false;
    this.closeOnSuccess = false;
    this.labelRange.selectNodeContents(this.popup);
    this.popup.hidePopover();
    this.popup.remove();
  }

  resolve(requestId: number, result: SlotResult): void {
    if (this.requestId !== requestId) return;
    this.requestId = undefined;
    if ('error' in result) {
      this.closeOnSuccess = false;
      this.input.readOnly = !this.value;
      this.setError(result.error);
      return;
    }
    if (!result.value || this.closeOnSuccess) { this.dismiss(); return; }
    const { source, integer, locked } = this.value = result.value;
    this.setSource(source, integer);
    this.input.readOnly = false;
    if (this.value.wheel) this.input.setAttribute('role', 'spinbutton');
    else this.input.removeAttribute('role');
    this.lock.disabled = false;
    this.lock.setAttribute('aria-pressed', String(locked));
    this.lock.setAttribute('aria-label', locked ? 'Unlock value' : 'Lock value');
    this.lock.title = locked ? 'Unlock value' : 'Lock value';
    this.shackle.setAttribute('d', locked ? 'M8 10V7a4 4 0 0 1 8 0v3' : 'M8 10V7a4 4 0 0 1 8 0');
    this.steppers.hidden = !this.value.wheel;
    this.place();
  }

  private setSource(source: string, integer: boolean): void {
    this.input.value = source;
    const numeric = Number(source.replace(/[dDfFsSlL]/, 'e'));
    if (Number.isFinite(numeric)) this.input.setAttribute('aria-valuenow', String(numeric));
    else this.input.removeAttribute('aria-valuenow');
    if (!integer && !Number.isFinite(numeric)) this.input.setAttribute('aria-valuetext', source);
    else this.input.removeAttribute('aria-valuetext');
  }

  private show(anchor: HTMLElement, label: Text, name: string, send: Send): void {
    if (this.anchor === anchor && this.popup.matches(':popover-open')) return;
    this.dismiss();
    if (anchor.tabIndex < 0) return;
    const id = send({ action: 'read' });
    if (id === undefined) return;
    this.anchor = anchor;
    this.labelRange.selectNode(label);
    this.send = send;
    this.requestId = this.watchId = id;
    this.setError('');
    this.input.value = '';
    this.input.readOnly = true;
    this.input.setAttribute('aria-label', name);
    this.input.removeAttribute('role');
    this.input.removeAttribute('aria-valuenow');
    this.input.removeAttribute('aria-valuetext');
    this.lock.disabled = true;
    this.lock.setAttribute('aria-pressed', 'false');
    this.lock.setAttribute('aria-label', 'Lock value');
    this.lock.removeAttribute('title');
    this.shackle.setAttribute('d', 'M8 10V7a4 4 0 0 1 8 0');
    this.steppers.hidden = true;
    label.parentElement!.append(this.popup);
    this.popup.showPopover();
    this.place();
  }

  private place(): void {
    const label = this.labelRange.getBoundingClientRect();
    const popup = this.popup.getBoundingClientRect();
    const input = this.input.getBoundingClientRect();
    const left = (label.left + label.right - input.left - input.right) / 2 + popup.left;
    const top = (label.top + label.bottom - popup.height) / 2;
    this.popup.style.left = `${Math.max(0, Math.min(left, document.documentElement.clientWidth - popup.width))}px`;
    this.popup.style.top = `${Math.max(0, Math.min(top, document.documentElement.clientHeight - popup.height))}px`;
  }

  private step(delta: -1 | 1): void {
    this.submit({ action: 'step', source: this.input.value, delta });
  }

  private finish(outside = false): void {
    const source = this.input.value;
    if (!this.value || !source.trim() || source === this.value.source) {
      this.dismiss();
      return;
    }
    this.submit({ action: 'write', source });
    if (outside) this.dismiss();
    else this.closeOnSuccess = true;
  }

  private submit(action: SlotAction): void {
    if (!this.value || !this.input.value.trim() || this.requestId !== undefined) return;
    this.requestId = this.send?.(action);
    if (this.requestId !== undefined) {
      this.input.readOnly = true;
      this.setError('');
    }
  }

  private setError(message: string): void {
    this.error.textContent = message;
    this.error.hidden = !message;
    if (message) this.input.setAttribute('aria-invalid', 'true');
    else this.input.removeAttribute('aria-invalid');
  }
}
