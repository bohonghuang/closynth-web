import { element } from './dom.ts';

export const desktop = matchMedia('(min-width: 768px) and (min-height: 560px)');

interface SongRow {
  match: string;
  item: HTMLLIElement;
  button: HTMLButtonElement;
}

export class Playlist {
  private readonly panel = element('playlist');
  private readonly toggle = element<HTMLButtonElement>('playlist-toggle');
  private readonly closeButton = element<HTMLButtonElement>('playlist-close');
  private readonly backdrop = element('playlist-backdrop');
  private readonly search = element<HTMLInputElement>('search');
  private readonly clear = element<HTMLButtonElement>('search-clear');
  private readonly error = element('playlist-error');
  private readonly empty = element('playlist-empty');
  private readonly list = element('songs');
  private readonly scroll = this.list.parentElement!;
  private rows: SongRow[] = [];
  private selected = -1;
  private busy = false;
  private opened = false;
  private savedScroll = 0;

  constructor(select: (index: number) => void) {
    this.toggle.addEventListener('click', () => {
      if (this.opened) {
        this.close();
      } else if (!desktop.matches && this.rows.length) {
        this.opened = true;
        this.updateDrawer();
        this.scroll.scrollTop = this.savedScroll;
        this.closeButton.focus();
      }
    });
    this.closeButton.addEventListener('click', () => this.close());
    this.backdrop.addEventListener('click', () => this.close());
    desktop.addEventListener('change', () => this.close(false));
    this.search.addEventListener('input', () => this.filter());
    this.clear.addEventListener('click', () => {
      this.search.value = '';
      this.filter();
    });
    this.list.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button[data-index]');
      if (!button || this.busy) return;
      const index = Number(button.dataset.index);
      if (index === this.selected) this.close();
      else select(index);
    });
    this.updateDrawer();
  }

  setSongs(songs: string[]): void {
    this.close(false);
    this.selected = -1;
    this.search.value = '';
    this.setError('');
    const items = document.createDocumentFragment();
    this.rows = songs.map((song, index) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'song truncate';
      button.textContent = song;
      button.title = song;
      button.dataset.index = String(index);
      button.disabled = this.busy;
      item.append(button);
      items.append(item);
      return { match: song.toLowerCase(), item, button };
    });
    this.list.replaceChildren(items);
    this.toggle.disabled = this.search.disabled = this.clear.disabled = songs.length === 0;
    this.filter();
  }

  setSelected(index: number): void {
    if (index === this.selected) return;
    this.rows[this.selected]?.button.removeAttribute('aria-current');
    this.selected = index;
    this.rows[index]?.button.setAttribute('aria-current', 'true');
  }

  setBusy(busy: boolean): void {
    if (busy === this.busy) return;
    this.busy = busy;
    for (const { button } of this.rows) button.disabled = busy;
  }

  setError(reason: string): void {
    this.error.textContent = reason;
    this.error.hidden = reason === '';
  }

  close(restoreFocus = true): void {
    const wasOpen = this.opened;
    if (wasOpen && !desktop.matches) this.savedScroll = this.scroll.scrollTop;
    this.opened = false;
    this.updateDrawer();
    if (wasOpen && restoreFocus && !desktop.matches) this.toggle.focus();
  }

  private updateDrawer(): void {
    this.panel.classList.toggle('is-open', this.opened);
    this.panel.inert = !desktop.matches && !this.opened;
    this.backdrop.hidden = !this.opened;
    this.toggle.setAttribute('aria-expanded', String(this.opened));
  }

  private filter(): void {
    const query = this.search.value.trim().toLowerCase();
    let hasMatch = false;
    for (const row of this.rows) {
      const matches = row.match.includes(query);
      row.item.hidden = !matches;
      hasMatch ||= matches;
    }
    this.empty.textContent = this.rows.length ? 'No matching songs' : 'No file open';
    this.empty.hidden = hasMatch;
    this.savedScroll = this.scroll.scrollTop = 0;
  }
}
