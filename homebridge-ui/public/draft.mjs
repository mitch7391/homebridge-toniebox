const defaults = { playbackSwitch: 'grouped', volumeSlider: 'disabled' };
const modes = ['disabled', 'grouped', 'separate'];
const key = value => typeof value === 'string' ? value.toLowerCase() : '';

export function tabs(devices) {
  const records = devices.map(d => ({ ...d, accessoryId: key(d.accessoryId), title: d.displayName.trim() }));
  for (let width = 4; width <= 36; width++) {
    const titles = records.map(d => {
      const same = records.some(other => other !== d && other.title.toLowerCase() === d.title.toLowerCase());
      return same ? d.title + ' · ' + d.accessoryId.slice(-width) : d.title;
    });
    if (new Set(titles.map(t => t.toLowerCase())).size === titles.length) {
      return records.map((d, index) => ({ accessoryId: d.accessoryId, title: titles[index] }));
    }
  }
  return [];
}

export class Draft {
  #block;
  #rows;
  #catalogue = [];
  #dirtyAccount = false;
  #pending = Promise.resolve();
  #revision = 0;
  #failed = false;
  #api;

  constructor(blocks, api) {
    if (!Array.isArray(blocks) || blocks.length > 1 || (blocks.length && (!blocks[0] || Array.isArray(blocks[0])))) {
      throw new Error('Ambiguous platform');
    }
    this.#block = globalThis.structuredClone(blocks.length ? blocks[0] : { platform: 'Toniebox', name: 'Toniebox' });
    this.#rows = this.#block.devices ?? [];
    this.#api = api;
  }

  get account() {
    const { name, username, password, debug } = this.#block;
    return { name, username, password, debug: debug === true };
  }

  load(catalogue) {
    this.#catalogue = [];
    if (this.#dirtyAccount || !catalogue?.devices?.length || !Array.isArray(this.#rows) || this.#rows.length > 100) {
      return [];
    }
    const ids = this.#rows.map(d => key(d?.accessoryId));
    if (ids.some(id => id.length !== 36 || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))
      || new Set(ids).size !== ids.length) {
      return [];
    }
    const history = (catalogue.unavailable ?? []).filter(d => this.#find(key(d.accessoryId)));
    const current = catalogue.devices;
    this.#catalogue = tabs([...current, ...history]).map((d, i) => {
      if (i >= current.length) {
        return { ...d, unavailable: true, title: d.title + ' (unavailable)' };
      }
      if (catalogue.complete !== true && this.#find(d.accessoryId)) {
        return { ...d, historical: true, title: d.title + ' (last known)' };
      }
      return d;
    });
    return this.#catalogue;
  }

  #find(id) {
    return this.#rows.find(d => key(d.accessoryId) === id);
  }

  settings(id) {
    if (!this.#catalogue.some(d => d.accessoryId === id)) {
      throw new Error('Unavailable device');
    }
    const row = this.#find(id);
    const source = row ?? this.#block;
    const mode = k => !Object.hasOwn(source, k) ? defaults[k] : modes.includes(source[k]) ? source[k] : 'disabled';
    return { playbackSwitch: mode('playbackSwitch'), volumeSlider: mode('volumeSlider'), debug: row?.debug === true };
  }

  #materialise(id) {
    const settings = this.settings(id);
    let row = this.#find(id);
    if (!row) {
      if (this.#rows.length >= 100) {
        throw new Error('Device limit reached');
      }
      row = { accessoryId: id };
      this.#rows.push(row);
      this.#block.devices = this.#rows;
    }
    return Object.assign(row, settings);
  }

  changeDevice(id, field, value) {
    if (field === 'debug' ? typeof value !== 'boolean' : !Object.hasOwn(defaults, field) || !modes.includes(value)) {
      throw new Error('Invalid setting');
    }
    this.#materialise(id)[field] = value;
    return this.sync();
  }

  remove(id) {
    if (!this.#catalogue.some(d => d.accessoryId === id && (d.unavailable || d.historical)) || !this.#find(id)) {
      throw new Error('Only previously configured unavailable devices can be removed');
    }
    this.#rows = this.#rows.filter(row => key(row.accessoryId) !== id);
    this.#block.devices = this.#rows;
    this.#catalogue = this.#catalogue.filter(d => d.accessoryId !== id);
    return this.sync();
  }

  changeAccount(field, value) {
    if (field === 'debug' ? typeof value !== 'boolean' : !['name', 'username', 'password'].includes(field) || typeof value !== 'string') {
      throw new Error('Invalid setting');
    }
    if (field === 'username' || field === 'password') {
      this.#dirtyAccount = true;
      this.#catalogue = [];
    }
    this.#block[field] = value;
    return this.sync();
  }

  // Only update the host draft. The owner retains Homebridge's normal Save/Close lifecycle.
  sync() {
    const revision = ++this.#revision;
    this.#api.disableSaveButton();
    this.#pending = this.#pending.then(async () => {
      if (this.#failed || revision !== this.#revision) {
        return;
      }
      if (!this.#block.name?.trim()) {
        return;
      }
      await this.#api.updatePluginConfig([globalThis.structuredClone(this.#block)]);
      if (revision === this.#revision) {
        this.#api.enableSaveButton();
      }
    }).catch(() => {
      this.#failed = true;
      throw new Error('Draft update failed');
    });
    return this.#pending;
  }
}
