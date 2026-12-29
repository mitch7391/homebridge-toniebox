import { Draft } from './draft.mjs';

const api = globalThis.homebridge;
api.disableSaveButton();
const byId = id => globalThis.document.getElementById(id);
const message = text => {
  byId('notice').textContent = text;
};
const failure = () => {
  api.disableSaveButton();
  byId('settings').disabled = true;
  message('Could not update settings safely. Close and reopen this screen before saving.');
};
const change = action => {
  try {
    void action().catch(failure);
  } catch {
    failure();
  }
};

function render(draft, devices, complete) {
  byId('tabs').replaceChildren();
  byId('forget').checked = false;
  byId('remove').disabled = true;
  byId('device').hidden = !devices.length;
  byId('guide').hidden = !devices.length;
  byId('discovery').textContent = !devices.length
    ? 'Device settings are retained. Save your account and restart Homebridge, then reopen Settings after discovery.'
    : complete ? 'Settings follow the device when its name changes.' : 'Showing the last known devices. Discovery is currently unavailable.';
  if (!devices.length) {
    byId('device').removeAttribute('aria-label');
    return;
  }
  let current;
  const controls = ['playbackSwitch', 'volumeSlider', 'deviceDebug'];
  const select = (device, button) => {
    const id = device.accessoryId;
    current = id;
    byId('historical').hidden = !device.unavailable;
    byId('retire').hidden = !device.unavailable && !device.historical;
    byId('forget').checked = false;
    byId('remove').disabled = true;
    const state = draft.settings(id);
    for (const tab of byId('tabs').children) {
      tab.setAttribute('aria-pressed', String(tab === button));
    }
    byId('playbackSwitch').value = state.playbackSwitch;
    byId('volumeSlider').value = state.volumeSlider;
    byId('deviceDebug').checked = state.debug;
    byId('device').setAttribute('aria-label', button.textContent);
  };
  for (const device of devices) {
    const button = globalThis.document.createElement('button');
    button.type = 'button';
    button.textContent = device.title;
    button.addEventListener('click', () => select(device, button));
    byId('tabs').append(button);
  }
  for (const k of controls) {
    byId(k).onchange = event => change(() => k === 'deviceDebug'
      ? draft.changeDevice(current, 'debug', event.target.checked) : draft.changeDevice(current, k, event.target.value));
  }
  byId('forget').onchange = () => {
    byId('remove').disabled = !byId('forget').checked;
  };
  byId('remove').onclick = () => {
    if (byId('forget').checked) {
      change(() => draft.remove(current));
      render(draft, devices.filter(d => d.accessoryId !== current), complete);
      message('Settings removed from this draft. Save to confirm or close to discard.');
    }
  };
  byId('tabs').firstElementChild.click();
}

async function start() {
  const draft = new Draft(await api.getPluginConfig(), api);
  for (const key of ['name', 'username', 'password', 'debug']) {
    const input = byId(key);
    const toggle = key === 'debug';
    input[toggle ? 'checked' : 'value'] = draft.account[key] ?? '';
    input.addEventListener(toggle ? 'change' : 'input', () => {
      change(() => draft.changeAccount(key, toggle ? input.checked : input.value));
      if (key === 'password' || key === 'username') {
        render(draft, [], false);
      }
      message(byId('name').value.trim() ? '' : 'Enter a platform name to save.');
    });
  }
  byId('settings').disabled = false;
  render(draft, [], false);
  if (draft.account.name?.trim()) {
    api.enableSaveButton();
  }
  let catalogue;
  try {
    catalogue = await api.request('/devices');
  } catch { /* Shared settings remain editable. */ }
  render(draft, draft.load(catalogue), catalogue?.complete);
}

const logo = byId('logo');
logo.onerror = () => {
  logo.hidden = true;
};
if (logo.complete && !logo.naturalWidth) {
  logo.hidden = true;
}
void start().catch(failure);
