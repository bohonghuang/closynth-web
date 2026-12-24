const resolutions = [[854, 480], [1280, 720], [1920, 1080], [2560, 1440], [3840, 2160]] as const;

export function setupRecordingSteppers(form: HTMLFormElement) {
  const width = form.elements.namedItem('width') as HTMLInputElement;
  const height = form.elements.namedItem('height') as HTMLInputElement;
  function stepResolution(direction: 1 | -1) {
    const area = width.valueAsNumber * height.valueAsNumber;
    const boundary = resolutions.findIndex(([w, h]) => direction === 1 ? w * h > area : w * h >= area);
    const index = !Number.isFinite(area) ? 1 : direction === 1 ? boundary : (boundary < 0 ? resolutions.length : boundary) - 1;
    const next = resolutions[index];
    if (next) {
      const landscape = width.valueAsNumber > height.valueAsNumber;
      width.valueAsNumber = next[landscape ? 0 : 1];
      height.valueAsNumber = next[landscape ? 1 : 0];
    }
  }
  for (const input of form.querySelectorAll<HTMLInputElement>('input[type=number]')) {
    const editor = document.createElement('div');
    editor.className = 'numeric-editor';
    const steppers = document.createElement('div');
    steppers.className = 'steppers';
    const resolution = input === width || input === height;
    const name = input.getAttribute('aria-label');
    const step = (direction: 1 | -1) => {
      if (resolution) stepResolution(direction);
      else if (direction === 1) input.stepUp();
      else input.stepDown();
    };
    for (const direction of [1, -1] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = direction === 1 ? '+' : '−';
      button.setAttribute('aria-label', resolution
        ? `${direction === 1 ? 'Next' : 'Previous'} recommended resolution (${name})`
        : `${direction === 1 ? 'Increase' : 'Decrease'} ${name?.toLowerCase()}`);
      button.addEventListener('click', () => step(direction));
      steppers.append(button);
    }
    if (resolution) input.addEventListener('keydown', event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      step(event.key === 'ArrowUp' ? 1 : -1);
    });
    input.before(editor);
    editor.append(input, steppers);
  }
  let previousLayout: boolean | undefined;
  return (landscape: boolean) => {
    if (previousLayout === landscape) return;
    previousLayout = landscape;
    const preset = resolutions[1];
    width.valueAsNumber = preset[landscape ? 0 : 1];
    height.valueAsNumber = preset[landscape ? 1 : 0];
  };
}
