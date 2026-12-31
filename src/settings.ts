import { element } from './dom.ts';
import { defaults, type Settings } from './protocol.ts';
import { secondaryAction } from './secondary-action.ts';

type NumericKey = 'speedMilli' | 'sampleRate' | 'fps';
const rates = [8000, 11025, 13379, 22050, 32000, 32768, 44100, 48000, 96000];

const fields = [
  { id: 'speed', key: 'speedMilli', min: 250, max: 4000, scale: 1000, step: 250 },
  { id: 'rate', key: 'sampleRate', min: 8000, max: 96000, scale: 1, step: 0 },
  { id: 'fps', key: 'fps', min: 30, max: 240, scale: 1, step: 10 },
] as const;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const display = (key: NumericKey, value: number) => key === 'speedMilli'
  ? (value / 1000).toFixed(value % 10 === 0 ? 2 : 3) : String(value);

export class SettingsControls {
  private settings = { ...defaults };
  private readonly fieldsets = ['settings', 'settings-inline'].map(id => element<HTMLFieldSetElement>(id));
  private actualFps = 0;
  private recordingFps: number | undefined;
  private readonly fpsInput = element<HTMLInputElement>('fps');
  private readonly subtick = element<HTMLOutputElement>('subtick');
  private readonly resampler = element<HTMLSelectElement>('resampler');
  private readonly piano = element<HTMLInputElement>('piano-enabled');
  private readonly oscilloscope = element<HTMLInputElement>('oscilloscope-enabled');
  private readonly waveform = element<HTMLSelectElement>('waveform-mode');
  private readonly waveformOptions = element('waveform-options');
  private readonly inputs = fields.map(field => element<HTMLInputElement>(field.id));

  constructor(private readonly change: (settings: Settings) => void) {
    fields.forEach((field, i) => {
      const input = this.inputs[i];
      const buttons = [-1, 1].map(delta => element<HTMLButtonElement>(`${field.id}-${delta < 0 ? 'down' : 'up'}`));
      const readValue = () => {
        const text = input.value.trim();
        const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
        return Number.isFinite(numeric)
          ? clamp(Math.round(numeric * field.scale), field.min, field.max)
          : this.settings[field.key];
      };
      const commit = () => this.setNumeric(field, readValue());
      if (field.key === 'fps') {
        input.value = this.numericText('fps', false);
        input.addEventListener('focus', () => { input.value = String(this.settings.fps); });
      }
      input.addEventListener('blur', event => {
        if (!buttons.some(button => button === event.relatedTarget)) commit();
        else if (field.key === 'fps') input.value = this.numericText('fps', false);
      });
      input.addEventListener('keydown', event => { if (event.key === 'Enter') commit(); });
      buttons.forEach((button, i) => {
        const delta = i === 0 ? -1 : 1;
        if (field.key === 'fps') secondaryAction(button, () => {
          const subtick = Math.max(1, this.settings.subtick + delta);
          if (subtick !== this.settings.subtick) this.change({ ...this.settings, subtick });
        });
        button.addEventListener('click', () => {
          const current = field.key === 'fps' ? this.settings.fps : readValue();
          const next = field.step ? current + delta * field.step
            : delta < 0 ? rates.reduce<number>((lower, rate) => rate < current ? rate : lower, field.min)
              : rates.find(rate => rate > current) ?? field.max;
          this.setNumeric(field, clamp(next, field.min, field.max));
        });
      });
    });
    for (const [key, select] of [
      ['resampler', this.resampler], ['waveform', this.waveform],
    ] as const) {
      select.addEventListener('change', () => {
        const value = select.value as Settings[typeof key];
        select.value = this.settings[key];
        if (value !== this.settings[key]) this.change({ ...this.settings, [key]: value });
      });
    }
    for (const key of ['piano', 'oscilloscope'] as const) {
      const checkbox = this[key];
      checkbox.addEventListener('change', () => {
        const value = checkbox.checked;
        checkbox.checked = this.settings[key];
        this.change({ ...this.settings, [key]: value });
      });
    }
  }

  private numericText(key: NumericKey, editing: boolean) {
    if (key === 'fps') {
      if (this.recordingFps !== undefined) return `${this.recordingFps}/${this.recordingFps}`;
      if (!editing) return `${this.actualFps}/${this.settings.fps}`;
    }
    return display(key, this.settings[key]);
  }

  private setNumeric(field: typeof fields[number], value: number) {
    const input = this.inputs[fields.indexOf(field)];
    input.value = this.numericText(field.key, document.activeElement === input);
    if (value !== this.settings[field.key]) this.change({ ...this.settings, [field.key]: value });
  }

  setOptions(names: string[]) {
    this.resampler.replaceChildren(...names.map(name => new Option(name.toUpperCase(), name)));
    this.resampler.value = this.settings.resampler;
  }

  setEnabled(enabled: boolean) {
    for (const fieldset of this.fieldsets) fieldset.disabled = !enabled;
  }

  setActualFps(fps: number) {
    if (this.actualFps === fps) return;
    this.actualFps = fps;
    if (document.activeElement !== this.fpsInput) this.fpsInput.value = this.numericText('fps', false);
  }

  setRecordingFps(fps: number | undefined) {
    this.recordingFps = fps;
    this.fpsInput.value = this.numericText('fps', document.activeElement === this.fpsInput);
  }

  apply(settings: Settings, reset = false) {
    const old = this.settings;
    this.settings = settings;
    fields.forEach((field, i) => {
      const input = this.inputs[i];
      if (reset || old[field.key] !== settings[field.key] || document.activeElement !== input) {
        input.value = this.numericText(field.key, document.activeElement === input);
      }
    });
    if (old.subtick !== settings.subtick) this.subtick.value = `×${settings.subtick}`;
    this.resampler.value = settings.resampler;
    this.piano.checked = settings.piano;
    this.oscilloscope.checked = settings.oscilloscope;
    this.waveform.value = settings.waveform;
    this.waveform.disabled = this.waveformOptions.hidden = !settings.oscilloscope;
  }
}
