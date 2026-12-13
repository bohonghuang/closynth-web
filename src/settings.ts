import { element } from './dom.ts';
import { defaults, type Settings } from './protocol.ts';

type NumericKey = 'speedMilli' | 'sampleRate' | 'fps';
const rates = [8000, 13379, 22050, 32000, 32728, 32768, 44100, 48000, 96000];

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
  private readonly fieldset = element<HTMLFieldSetElement>('settings');
  private readonly resampler = element<HTMLSelectElement>('resampler');
  private readonly visualizer = element<HTMLSelectElement>('visualizer');
  private readonly waveform = element<HTMLSelectElement>('waveform-mode');
  private readonly waveformOptions = element('waveform-options');
  private readonly inputs = fields.map(field => element<HTMLInputElement>(field.id));

  constructor(private readonly change: (settings: Settings) => void) {
    fields.forEach((field, i) => {
      const input = this.inputs[i];
      const buttons = [-1, 1].map(delta => element(`${field.id}-${delta < 0 ? 'down' : 'up'}`));
      const readValue = () => {
        const text = input.value.trim();
        const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
        return Number.isFinite(numeric)
          ? clamp(Math.round(numeric * field.scale), field.min, field.max)
          : this.settings[field.key];
      };
      const commit = () => this.setNumeric(field, readValue());
      input.addEventListener('blur', event => {
        if (!buttons.some(button => button === event.relatedTarget)) commit();
      });
      input.addEventListener('keydown', event => { if (event.key === 'Enter') commit(); });
      buttons.forEach((button, i) => {
        button.addEventListener('click', () => {
          const current = readValue();
          const delta = i === 0 ? -1 : 1;
          const next = field.step ? current + delta * field.step
            : delta < 0 ? rates.reduce<number>((lower, rate) => rate < current ? rate : lower, field.min)
              : rates.find(rate => rate > current) ?? field.max;
          this.setNumeric(field, clamp(next, field.min, field.max));
        });
      });
    });
    for (const [key, select] of [
      ['resampler', this.resampler], ['visualizer', this.visualizer], ['waveform', this.waveform],
    ] as const) {
      select.addEventListener('change', () => {
        const value = select.value as Settings[typeof key];
        select.value = this.settings[key];
        if (value !== this.settings[key]) this.change({ ...this.settings, [key]: value });
      });
    }
  }

  private setNumeric(field: typeof fields[number], value: number) {
    this.inputs[fields.indexOf(field)].value = display(field.key, this.settings[field.key]);
    if (value !== this.settings[field.key]) this.change({ ...this.settings, [field.key]: value });
  }

  setOptions(names: string[]) {
    this.resampler.replaceChildren(...names.map(name => new Option(name.toUpperCase(), name)));
    this.resampler.value = this.settings.resampler;
  }

  setEnabled(enabled: boolean) { this.fieldset.disabled = !enabled; }

  apply(settings: Settings, reset = false) {
    const old = this.settings;
    this.settings = settings;
    fields.forEach((field, i) => {
      const input = this.inputs[i];
      if (reset || old[field.key] !== settings[field.key] || document.activeElement !== input) {
        input.value = display(field.key, settings[field.key]);
      }
    });
    this.resampler.value = settings.resampler;
    this.visualizer.value = settings.visualizer;
    this.waveform.value = settings.waveform;
    this.waveform.disabled = this.waveformOptions.hidden = settings.visualizer !== 'waveform';
  }
}
