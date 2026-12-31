import { element } from './dom.ts';
import type { LibraryInfo, PlaylistCommand, PlaylistUpdate, Selection, SongInfo } from './protocol.ts';

export const desktop = matchMedia('not ((width < 768px) and (aspect-ratio < 1))');
const playlistPinFits = matchMedia('(min-width: 1200px) and (min-height: 560px)');

const svgNamespace = 'http://www.w3.org/2000/svg';

function icon(path: string) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(svgNamespace, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}

function libraryIcon(name: string) {
  const svg = icon('M4 2h10l5 5v15H4z M14 2v5h5');
  svg.classList.add('library-icon');
  const badge = document.createElementNS(svgNamespace, 'rect');
  badge.setAttribute('x', '4');
  badge.setAttribute('y', '10');
  badge.setAttribute('width', '18');
  badge.setAttribute('height', '11');
  badge.setAttribute('rx', '2');
  svg.append(badge);
  const text = document.createElementNS(svgNamespace, 'text');
  text.setAttribute('x', '13');
  text.setAttribute('y', '18.5');
  const extensionStart = name.lastIndexOf('.') + 1;
  text.textContent = name.slice(extensionStart, extensionStart + 3).toUpperCase();
  svg.append(text);
  return svg;
}

function iconButton(label: string, path: string, action: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(path));
  button.addEventListener('click', action);
  return button;
}

function playButton(name: string, svg: SVGSVGElement, play: (event: MouseEvent) => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'playlist-play';
  button.title = name;
  const label = document.createElement('span');
  label.className = 'truncate';
  label.textContent = name;
  button.append(svg, label);
  button.addEventListener('click', play);
  return button;
}

interface PlaylistRow {
  name: string;
  match: string;
  item: HTMLLIElement;
  play: HTMLButtonElement;
}

interface SongRow extends PlaylistRow {
  selection: Selection;
}

interface Branch extends PlaylistRow {
  list: HTMLOListElement;
  toggle: HTMLButtonElement;
  expanded: boolean;
  songs: Map<number, SongRow>;
}

type Edit = Exclude<PlaylistCommand, { type: 'addLibraries' }>;

export class Playlist {
  private readonly app = element('app');
  private readonly panel = element('playlist');
  private readonly toggle = element<HTMLButtonElement>('playlist-toggle');
  private readonly closeButton = element<HTMLButtonElement>('playlist-close');
  private readonly pin = element<HTMLButtonElement>('playlist-pin');
  private readonly addButton = element<HTMLButtonElement>('playlist-add');
  private readonly backdrop = element('playlist-backdrop');
  private readonly search = element<HTMLInputElement>('search');
  private readonly error = element('playlist-error');
  private readonly empty = element('playlist-empty');
  private readonly list = element('libraries');
  private readonly scroll = this.list.parentElement!;
  private readonly dialog = element<HTMLDialogElement>('song-dialog');
  private readonly songFile = element<HTMLInputElement>('song-file');
  private readonly songForm = element<HTMLFormElement>('song-form');
  private readonly songSource = element<HTMLTextAreaElement>('song-source');
  private readonly songError = element('song-error');
  private readonly songSubmit = element<HTMLButtonElement>('song-submit');
  private readonly songSources = element('song-sources');
  private readonly branches = new Map<number, Branch>();
  private targetLibrary = 0;
  private playing: HTMLButtonElement | undefined;
  private readonly selected = new Set<SongRow>();
  private anchor: SongRow | undefined;
  private busy = false;
  private opened = false;
  private pinned = true;
  private savedScroll = 0;

  private get docked(): boolean { return playlistPinFits.matches && this.pinned; }

  constructor(private readonly edit: (command: Edit) => void, private readonly selectionChanged: () => void) {
    this.toggle.addEventListener('click', () => {
      if (this.opened) {
        this.close();
      } else if (!this.docked) {
        this.opened = true;
        this.updateDrawer();
        this.scroll.scrollTop = this.savedScroll;
        if (!desktop.matches || playlistPinFits.matches) this.closeButton.focus();
      }
    });
    this.pin.addEventListener('click', () => {
      this.savedScroll = this.scroll.scrollTop;
      this.pinned = !this.pinned;
      this.pin.setAttribute('aria-pressed', String(this.pinned));
      this.close(false);
      if (this.docked) {
        this.scroll.scrollTop = this.savedScroll;
        this.pin.focus();
      } else this.toggle.focus();
    });
    this.closeButton.addEventListener('click', () => this.close());
    this.backdrop.addEventListener('click', () => this.close());
    for (const node of [this.toggle, this.panel]) {
      node.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !this.opened) return;
        event.preventDefault();
        this.close();
      });
    }
    const resizeDrawer = () => {
      const wasDocked = this.app.classList.contains('playlist-docked');
      const focusInPlaylist = this.panel.contains(document.activeElement);
      if (wasDocked) this.savedScroll = this.scroll.scrollTop;
      this.close(false);
      if (this.docked) {
        this.scroll.scrollTop = this.savedScroll;
        if (focusInPlaylist || document.activeElement === this.toggle) this.pin.focus();
      } else if (focusInPlaylist) this.toggle.focus();
    };
    desktop.addEventListener('change', resizeDrawer);
    playlistPinFits.addEventListener('change', resizeDrawer);
    this.search.addEventListener('input', () => {
      this.filter();
      this.savedScroll = this.scroll.scrollTop = 0;
    });
    element('song-local').addEventListener('click', () => {
      this.songSources.hidePopover();
      this.songFile.click();
    });
    element('song-lisp').addEventListener('click', () => {
      this.songSources.hidePopover();
      this.songForm.reset();
      this.setSongError('');
      this.dialog.showModal();
    });
    element('song-cancel').addEventListener('click', () => this.dialog.close());
    this.songFile.addEventListener('change', () => {
      const files = Array.from(this.songFile.files ?? []);
      this.songFile.value = '';
      if (!files.length) return;
      this.edit({ type: 'appendSongFiles', library: this.targetLibrary, files });
    });
    this.songForm.addEventListener('submit', event => {
      event.preventDefault();
      this.setSongError('');
      this.edit({ type: 'appendSongExpression', library: this.targetLibrary, source: this.songSource.value });
    });
    this.updateDrawer();
  }

  apply(update: PlaylistUpdate): void {
    if (update.removed !== undefined) {
      const branch = this.branches.get(update.removed);
      if (branch) {
        for (const row of branch.songs.values()) this.forget(row);
        branch.item.remove();
        this.branches.delete(update.removed);
      }
    }
    for (const library of update.libraries ?? []) {
      const branch = this.branches.get(library.id) ?? this.addBranch(library);
      const ids = new Set(library.songs.map(song => song.id));
      for (const [id, song] of branch.songs) {
        if (ids.has(id)) continue;
        this.forget(song);
        song.item.remove();
        branch.songs.delete(id);
      }
      for (const song of library.songs) {
        if (!branch.songs.has(song.id)) this.addSong(branch, library.id, song);
      }
    }
    this.search.disabled = this.branches.size === 0;
    if (!this.branches.size) this.search.value = '';
    if (update.error !== undefined) this.setError(update.error);
    this.filter();
    this.refreshSelection();
  }

  clear(): void {
    this.branches.clear();
    this.list.replaceChildren();
    this.setPlaying(null);
    this.selected.clear();
    this.anchor = undefined;
    this.dialog.close();
    this.apply({});
  }

  setPlaying(selection: Selection | null): void {
    const branch = selection && this.branches.get(selection.library);
    const next = selection && branch ? branch.songs.get(selection.song)?.play : undefined;
    if (next === this.playing) return;
    this.playing?.removeAttribute('aria-current');
    this.playing = next;
    next?.setAttribute('aria-current', 'true');
  }

  get hasSelection(): boolean { return this.selected.size !== 0; }

  exportTargets(current: Selection | null) {
    const targets: { selection: Selection; name: string }[] = [];
    for (const [id, branch] of this.branches) {
      const dot = branch.name.lastIndexOf('.');
      const stem = dot > 0 ? branch.name.slice(0, dot) : branch.name;
      const add = (selection: Selection, songName: string) => {
        targets.push({ selection, name: `${stem}_${songName}`.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') });
      };
      if (this.hasSelection) {
        for (const row of branch.songs.values()) {
          if (this.selected.has(row)) add(row.selection, row.name);
        }
      } else if (current?.library === id) {
        add(current, branch.songs.get(current.song)?.name ?? 'Default');
        break;
      }
    }
    return targets;
  }

  setBusy(busy: boolean): void {
    if (busy === this.busy) return;
    this.busy = busy;
    this.addButton.disabled = this.songSubmit.disabled = busy;
    if (busy) this.songSources.hidePopover();
    for (const button of this.list.querySelectorAll<HTMLButtonElement>('button:not(.branch-toggle)')) {
      button.disabled = busy;
    }
  }

  setError(reason: string): void {
    this.error.textContent = reason;
    this.error.hidden = !reason;
  }

  finishExpression(error = ''): void {
    if (!error) this.dialog.close();
    else if (this.dialog.open) this.setSongError(error);
    else this.setError(error);
  }

  close(restoreFocus = true): void {
    const wasOpen = this.opened;
    if (wasOpen) this.savedScroll = this.scroll.scrollTop;
    this.opened = false;
    this.updateDrawer();
    if (wasOpen && restoreFocus && !this.docked) this.toggle.focus();
  }

  private setSongError(error: string): void {
    this.songError.textContent = error;
    this.songError.hidden = !error;
  }

  private forget(row: SongRow): void {
    this.selected.delete(row);
    if (this.anchor === row) this.anchor = undefined;
  }

  private refreshSelection(): void {
    for (const branch of this.branches.values()) {
      for (const row of branch.songs.values()) {
        row.play.setAttribute('aria-pressed', String(this.selected.has(row)));
      }
    }
    this.selectionChanged();
  }

  private selectSong(row: SongRow, event: MouseEvent): void {
    const toggle = event.ctrlKey || event.metaKey;
    if (event.shiftKey) {
      const visible: SongRow[] = [];
      for (const branch of this.branches.values()) {
        if (branch.item.hidden || branch.list.hidden) continue;
        for (const song of branch.songs.values()) if (!song.item.hidden) visible.push(song);
      }
      const end = visible.indexOf(row);
      const start = this.anchor ? visible.indexOf(this.anchor) : -1;
      if (!toggle) this.selected.clear();
      if (start === -1) {
        this.anchor = row;
        this.selected.add(row);
      } else {
        for (let i = Math.min(start, end); i <= Math.max(start, end); i++) this.selected.add(visible[i]);
      }
    } else {
      this.anchor = row;
      if (!toggle) this.selected.clear();
      if (this.selected.has(row)) this.selected.delete(row);
      else this.selected.add(row);
    }
    this.refreshSelection();
    if (!toggle && !event.shiftKey) this.edit({ type: 'selectSong', ...row.selection });
  }

  private addBranch({ id, name }: LibraryInfo): Branch {
    const item = document.createElement('li');
    item.className = 'library';
    const row = document.createElement('div');
    row.className = 'library-row';
    const list = document.createElement('ol');
    list.className = 'branch-songs';
    list.id = `library-songs-${id}`;
    const toggle = iconButton(`Toggle songs in ${name}`, 'm5 9 7 7 7-7', () => {
      branch.expanded = !branch.expanded;
      this.filter();
    });
    toggle.classList.add('branch-toggle');
    toggle.setAttribute('aria-controls', list.id);
    const play = playButton(name, libraryIcon(name), event => {
      if (event.shiftKey) {
        if (!branch.list.hidden) {
          for (const row of branch.songs.values()) {
            if (row.item.hidden) continue;
            this.selectSong(row, event);
            break;
          }
        }
      } else if (event.ctrlKey || event.metaKey) {
        let all = true;
        for (const row of branch.songs.values()) {
          if (!this.selected.has(row)) { all = false; break; }
        }
        this.anchor = undefined;
        for (const row of branch.songs.values()) {
          if (all) this.selected.delete(row);
          else this.selected.add(row);
          if (!branch.list.hidden && !row.item.hidden) this.anchor ??= row;
        }
        this.refreshSelection();
      } else {
        this.selected.clear();
        const first = branch.songs.values().next().value;
        this.anchor = first;
        if (first) this.selected.add(first);
        this.refreshSelection();
        this.edit({ type: 'selectSong', library: id, song: -1 });
      }
    });
    const add = iconButton(`Add songs to ${name}`, 'M12 5v14M5 12h14', () => {
      this.targetLibrary = id;
      element('song-heading').textContent = `Add songs to ${name}`;
    });
    add.setAttribute('popovertarget', this.songSources.id);
    const remove = iconButton(`Remove library ${name}`, 'm6 6 12 12M18 6 6 18',
      () => this.edit({ type: 'removeLibrary', library: id }));
    play.disabled = add.disabled = remove.disabled = this.busy;
    row.append(toggle, play, add, remove);
    item.append(row, list);
    this.list.append(item);
    const branch: Branch = { name, match: name.toLowerCase(), item, play, list, toggle, expanded: true, songs: new Map() };
    this.branches.set(id, branch);
    return branch;
  }

  private addSong(branch: Branch, library: number, { id, name }: SongInfo) {
    const item = document.createElement('li');
    item.className = 'song-row';
    const note = icon('M8 5L21 2v13.5a3.5 3 0 1 1-2-2.7V7L10 9v9.5a3.5 3 0 1 1-2-2.7z');
    note.classList.add('song-icon');
    const play = playButton(name, note, event => this.selectSong(row, event));
    const row: SongRow = { name, match: name.toLowerCase(), item, play, selection: { library, song: id } };
    const remove = iconButton(`Remove song ${name}`, 'm6 6 12 12M18 6 6 18', () => {
      const songs = this.selected.has(row) ? [...this.selected].map(item => item.selection) : [row.selection];
      this.edit({ type: 'removeSongs', songs });
    });
    play.disabled = remove.disabled = this.busy;
    item.append(play, remove);
    branch.list.append(item);
    branch.songs.set(id, row);
  }

  private updateDrawer(): void {
    this.app.classList.toggle('playlist-can-pin', playlistPinFits.matches);
    this.app.classList.toggle('playlist-docked', this.docked);
    this.panel.classList.toggle('is-open', this.opened);
    this.panel.inert = !this.docked && !this.opened;
    this.backdrop.hidden = !this.opened;
    this.toggle.setAttribute('aria-expanded', String(this.opened));
  }

  private filter(): void {
    const query = this.search.value.trim().toLowerCase();
    let hasMatch = false;
    for (const branch of this.branches.values()) {
      const nameMatches = branch.match.includes(query);
      let childMatches = false;
      for (const row of branch.songs.values()) {
        const matches = nameMatches || row.match.includes(query);
        row.item.hidden = !matches;
        childMatches ||= matches;
      }
      branch.item.hidden = !nameMatches && !childMatches;
      hasMatch ||= !branch.item.hidden;
      const searching = !!query && childMatches;
      const expanded = childMatches && (searching || branch.expanded);
      branch.list.hidden = !expanded;
      branch.toggle.disabled = !branch.songs.size || searching;
      branch.toggle.setAttribute('aria-expanded', String(expanded));
    }
    this.empty.textContent = this.branches.size ? 'No matching libraries or songs' : 'No music libraries';
    this.empty.hidden = hasMatch;
  }
}
