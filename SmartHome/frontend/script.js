'use strict';
const $ = id => document.getElementById(id);
const paths = {
  shield: '<path d="M12 22s7-3 7-10V5l-7-3-7 3v7c0 7 7 10 7 10Z"/><path d="m9 12 2 2 4-4"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  thermometer: '<path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0Z"/><path d="M12 9v8"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  history: '<path d="M3 12a9 9 0 1 1 2 5.7M3 5v7h7m2-5v5l3 2"/>',
  settings: '<path d="M10 3h4l.6 2.4 2.2 1.3 2.4-.7 2 3.5-1.8 1.7v2.6l1.8 1.7-2 3.5-2.4-.7-2.2 1.3L14 22h-4l-.6-2.4-2.2-1.3-2.4.7-2-3.5 1.8-1.7v-2.6L2.8 9.5l2-3.5 2.4.7 2.2-1.3Z"/><circle cx="12" cy="12.5" r="3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
  moon: '<path d="M21 13a9 9 0 1 1-10-10 7 7 0 0 0 10 10Z"/>',
  alert: '<path d="m12 3 10 18H2Z"/><path d="M12 9v4m0 3v.1"/>',
  activity: '<path d="M2 12h5l3-7 4 14 3-7h5"/>',
  send: '<path d="m22 2-7 20-4-9-9-4 20-7ZM11 13 22 2"/>',
  motion: '<circle cx="12" cy="12" r="2"/><path d="M7 7a7 7 0 0 0 0 10M17 7a7 7 0 0 1 0 10M4 4a11 11 0 0 0 0 16M20 4a11 11 0 0 1 0 16"/>'
};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
for (const element of document.querySelectorAll('[data-icon]')) {
  element.insertAdjacentHTML('afterbegin', icon(element.dataset.icon));
}
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

function preference(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* Preferences are optional. */ }
}

function blankState() {
  return {
    connected: false, simulated: false, temperature: null, humidity: null,
    motion: null, doorOpen: null, dhtAvailable: false, pirAvailable: false, doorAvailable: false,
    armed: null, alarm: null, buzzer: null, led: null, cooldownSeconds: null,
    notification: { status: 'Unknown', message: '' }
  };
}

let events = [];
let samples = [];
let simulatedEvents = [];
let lastNotification = null;
let motionArmedLatch = false;
const sim = {
  ...blankState(), connected: true, simulated: true, temperature: 24.6, humidity: 58,
  motion: false, dhtAvailable: true, pirAvailable: true, armed: false, alarm: false,
  buzzer: false, led: false, cooldownSeconds: 60, notification: { status: 'Ready to preview', message: '' }
};
const espHosted = document.documentElement.dataset.espHosted === 'true';
let mode = preference('guardian.mode') || (espHosted ? 'hardware' : 'simulation');
let state = blankState();
let endpoint = espHosted ? location.origin : '';
let generation = 0;
let requestInFlight = false;
let commandInFlight = false;
let connectionIssue = '';

function addEvent(message, level = 'info') {
  simulatedEvents.unshift({ message, level, timestamp: new Date().toISOString(), uptimeSeconds: null });
  simulatedEvents = simulatedEvents.slice(0, 32);
}

function alarmOutput(active) {
  sim.alarm = sim.buzzer = sim.led = active;
}

function simulationMotion(active) {
  if (!sim.pirAvailable || sim.motion === active) return;
  sim.motion = active;
  if (!active) {
    motionArmedLatch = false;
    addEvent('Motion cleared');
    return;
  }
  if (!sim.armed) {
    addEvent('Motion detected while disarmed');
    return;
  }
  triggerSimulationAlarm();
}

function triggerSimulationAlarm() {
  if (motionArmedLatch) return;
  motionArmedLatch = true;
  alarmOutput(true);
  addEvent('Unexpected motion detected while armed', 'alert');
  const now = Date.now();
  if (lastNotification !== null && now - lastNotification < sim.cooldownSeconds * 1000) {
    sim.notification.status = 'Simulation · cooldown active';
    addEvent('Simulated Telegram notification suppressed by cooldown');
    return;
  }
  lastNotification = now;
  sim.notification = {
    status: 'Simulation · preview only',
    message: `SmartHome Guardian security alert (simulation)
Unexpected motion detected while armed.
Detected: ${new Date(now).toLocaleString()}
Temperature: ${formatReading(sim.dhtAvailable ? sim.temperature : null, ' °C')}
Humidity: ${formatReading(sim.dhtAvailable ? sim.humidity : null, '%')}
Alarm: active`
  };
  addEvent('Simulated Telegram preview created');
}

function viewSimulation() {
  state = sim.connected ? {
    ...sim, temperature: sim.dhtAvailable ? sim.temperature : null,
    humidity: sim.dhtAvailable ? sim.humidity : null, motion: sim.pirAvailable ? sim.motion : null
  } : { ...blankState(), simulated: true };
  events = sim.connected ? simulatedEvents : [];
}

function recordSample() {
  samples.push({
    temperature: state.connected ? state.temperature : null,
    humidity: state.connected ? state.humidity : null
  });
  if (samples.length > 30) samples.shift();
}

function formatReading(value, unit) {
  return Number.isFinite(value) ? `${Number(value.toFixed(1))}${unit}` : 'Unavailable';
}

const badge = (label, tone = '') => `<span class="pill ${tone}"><span class="dot"></span>${escapeHtml(label)}</span>`;
const row = (label, value, tone = '') => `<div class="status-row"><span>${label}</span><strong class="${tone}">${escapeHtml(value)}</strong></div>`;
const enabled = value => value === null ? 'Unavailable' : value ? 'Active' : 'Idle';
const availability = value => !state.connected ? 'Unavailable' : value ? 'Available' : 'Unavailable';
const motionStatus = () => state.motion === null ? 'Unavailable' : state.motion ? 'Detected' : 'Clear';
const armedStatus = () => state.armed === null ? 'Unavailable' : state.armed ? 'Armed' : 'Disarmed';

function metric(label, value, units, max, name, tone, note) {
  const number = typeof value === 'number';
  const progress = number ? Math.max(0, Math.min(100, value / max * 100)) : 0;
  const graphic = max ? `<svg class="gauge ${tone}" viewBox="0 0 56 56" aria-hidden="true"><circle class="track" cx="28" cy="28" r="23"/><circle class="fill" cx="28" cy="28" r="23" pathLength="100" stroke-dasharray="${progress} 100"/></svg>` : `<span class="tile-icon ${tone}">${icon(name)}</span>`;
  return `<article class="card metric"><div><h2>${label}</h2><strong>${escapeHtml(max ? formatReading(value, units) : value)}</strong><p class="muted">${note}</p></div>${graphic}</article>`;
}

function chart() {
  const width = 540, start = 73, bottom = 145, top = 14;
  const grid = [0, 25, 50, 75, 100].map(value => {
    const y = bottom - value / 100 * (bottom - top);
    return `<line x1="${start}" x2="${width}" y1="${y}" y2="${y}"/><text x="2" y="${y + 4}">${value / 2}° / ${value}%</text>`;
  }).join('');
  const series = (key, max, color) => {
    const segments = [[]];
    samples.forEach((sample, index) => {
      if (!Number.isFinite(sample[key])) {
        if (segments.at(-1).length) segments.push([]);
        return;
      }
      const x = start + index / Math.max(1, samples.length - 1) * (width - start);
      const y = bottom - Math.max(0, Math.min(1, sample[key] / max)) * (bottom - top);
      segments.at(-1).push([x, y]);
    });
    return segments.map(points => points.length > 1
      ? `<polyline stroke="${color}" points="${points.map(point => point.join(',')).join(' ')}"/>`
      : points.length ? `<circle fill="${color}" cx="${points[0][0]}" cy="${points[0][1]}" r="3"/>` : '').join('');
  };
  return `<svg class="chart" viewBox="0 0 550 157" role="img" aria-label="Recent temperature in Celsius and humidity in percent">${grid}${series('temperature', 50, 'var(--cyan)')}${series('humidity', 100, 'var(--blue)')}</svg>
    <div class="legend"><span><span class="dot info"></span>Temperature</span><span><span class="dot" style="color:var(--blue)"></span>Humidity</span></div>`;
}

function eventTime(event) {
  const date = event.timestamp ? new Date(event.timestamp) : null;
  if (date && Number.isFinite(date.getTime())) return date.toLocaleString();
  return Number.isFinite(event.uptimeSeconds) ? `${event.uptimeSeconds}s since boot` : 'Time unavailable';
}

function eventList(limit) {
  if (!events.length) return `<p class="muted">${state.connected ? 'No events recorded yet.' : 'Event history unavailable.'}</p>`;
  return `<ul class="events">${events.slice(0, limit).map(event =>
    `<li><span class="dot ${event.level === 'alert' ? 'bad' : 'info'}"></span><span>${escapeHtml(event.message)}</span><time>${escapeHtml(eventTime(event))}</time></li>`
  ).join('')}</ul>`;
}

function controls(id) {
  const container = $(id);
  if (!container.childElementCount) {
    container.innerHTML = '<div data-outputs></div><div class="alarm-buttons"><button class="primary" data-command="arm"></button><button data-command="reset">Reset alarm</button></div>';
  }
  container.querySelector('[data-outputs]').innerHTML =
    row('Active buzzer', enabled(state.buzzer), state.buzzer ? 'bad' : '') +
    row('Warning LED', enabled(state.led), state.led ? 'bad' : '');
  const arm = container.querySelector('[data-command=arm]');
  arm.textContent = state.armed ? 'Disarm system' : 'Arm system';
  arm.disabled = !state.connected || state.armed === null || commandInFlight;
  container.querySelector('[data-command=reset]').disabled = !state.connected || !state.alarm || commandInFlight;
}

function render() {
  const simulated = mode === 'simulation' || state.simulated;
  const source = mode === 'simulation' ? 'Browser simulation' : state.simulated ? 'ESP32 firmware simulation' : 'ESP32 hardware';
  $('sidebar-mode').textContent = source;
  $('source-label').textContent = simulated ? 'Simulated readings' : 'Live hardware readings';
  $('connection').className = `pill ${state.connected ? 'good' : 'bad'}`;
  $('connection').innerHTML = `<span class="dot"></span>${mode === 'simulation' ? 'Simulated ESP32' : 'ESP32'} ${state.connected ? 'online' : 'offline'}`;
  const overall = $('overall');
  overall.className = `pill ${state.alarm ? 'bad' : state.armed ? 'good' : ''}`;
  overall.innerHTML = `<span class="dot"></span>${state.alarm ? 'Security alert active' : !state.connected ? 'Security status unavailable' : state.armed ? 'System armed' : 'System disarmed'}`;
  $('warning').hidden = !state.alarm;
  if (connectionIssue) {
    $('feedback').textContent = connectionIssue;
    $('feedback').hidden = false;
  } else $('feedback').hidden = true;
  $('metrics').innerHTML =
    metric('Temperature', state.temperature, ' °C', 50, '', 'info', 'Indoor air') +
    metric('Humidity', state.humidity, '%', 100, '', 'info', 'Relative humidity') +
    metric('Motion', motionStatus(), '', null, 'motion', state.motion === null ? '' : state.motion ? 'bad' : 'good', 'PIR sensor') +
    metric('Security', armedStatus(), '', null, 'lock', state.armed ? 'good' : '', 'Alarm system');
  const plot = chart();
  $('chart').innerHTML = $('environment-chart').innerHTML = plot;
  $('environment-readings').innerHTML =
    row('Source', source) + row('Temperature', formatReading(state.temperature, ' °C')) +
    row('Humidity', formatReading(state.humidity, '%')) + row('DHT11', availability(state.dhtAvailable));
  $('sensors').innerHTML = row('Source', source) + row('PIR sensor', availability(state.pirAvailable)) +
    row('Motion', motionStatus()) + row('Magnetic door sensor', state.doorAvailable ? (state.doorOpen ? 'Open' : 'Closed') : 'Unavailable');
  $('firmware-sim-controls').hidden = mode !== 'hardware' || !state.connected || !state.simulated;
  for (const button of $('firmware-sim-controls').querySelectorAll('button')) button.disabled = commandInFlight;
  controls('quick-controls');
  controls('security-controls');
  $('recent').innerHTML = eventList(3);
  $('event-list').innerHTML = eventList(32);
  $('telegram').innerHTML = row('Delivery status', state.notification.status) +
    row('Cooldown', state.cooldownSeconds === null ? 'Unavailable' : `${state.cooldownSeconds} s`) +
    (state.notification.message ? `<div class="preview">${escapeHtml(state.notification.message)}</div>` : '');
}

async function api(base, path, options) {
  const response = await fetch(base + '/api/' + path, { ...options, cache: 'no-store', signal: AbortSignal.timeout(2800) });
  if (!response.ok) throw new Error(`ESP32 request failed (HTTP ${response.status}).`);
  return response.json();
}

async function refreshHardware(sample = true) {
  if (requestInFlight || commandInFlight || mode !== 'hardware' || !endpoint) return;
  requestInFlight = true;
  const ticket = generation;
  const base = endpoint;
  try {
    const next = await api(base, 'status');
    if (ticket !== generation) return;
    if (next.connected !== true || typeof next.armed !== 'boolean' || typeof next.alarm !== 'boolean' ||
        typeof next.notification?.status !== 'string') throw new Error('Unexpected ESP32 status response.');
    state = { ...blankState(), ...next };
    connectionIssue = '';
    try {
      const history = await api(base, 'history');
      if (ticket !== generation) return;
      if (!Array.isArray(history.events)) throw new Error('Unexpected ESP32 history response.');
      events = history.events.filter(event => event && typeof event.message === 'string');
    } catch {
      if (ticket !== generation) return;
      events = [];
      connectionIssue = 'ESP32 online. Event history is unavailable.';
    }
  } catch {
    if (ticket !== generation) return;
    const previouslySimulated = state.simulated;
    state = { ...blankState(), simulated: previouslySimulated };
    events = [];
    connectionIssue = 'ESP32 unavailable. Check the address, power and local Wi-Fi connection.';
  } finally {
    if (ticket === generation) {
      requestInFlight = false;
      if (sample) recordSample();
      render();
    }
  }
}

function invalidateConnection() {
  generation++;
  samples = [];
  events = [];
  requestInFlight = commandInFlight = false;
  connectionIssue = '';
  state = blankState();
}

async function command(action) {
  if (!state.connected || commandInFlight) return;
  if (mode === 'simulation') {
    if (action === 'arm') {
      sim.armed = !sim.armed;
      addEvent(sim.armed ? 'Security system armed' : 'Security system disarmed');
      if (sim.armed && sim.motion && sim.pirAvailable) triggerSimulationAlarm();
      if (!sim.armed) {
        alarmOutput(false);
        motionArmedLatch = false;
      }
    } else {
      alarmOutput(false);
      addEvent('Alarm reset manually');
    }
    viewSimulation();
    render();
    return;
  }
  generation++;
  requestInFlight = false;
  commandInFlight = true;
  const ticket = generation;
  render();
  try {
    let path = 'reset';
    if (action === 'arm') path = 'arm?armed=' + String(!state.armed);
    if (action === 'sim-on' || action === 'sim-off') path = 'sim/motion?active=' + String(action === 'sim-on');
    await api(endpoint, path, { method: 'POST', headers: { 'X-Guardian-Command': '1' } });
  } catch {
    if (ticket === generation) {
      connectionIssue = 'No confirmation from the ESP32. Refreshing the alarm state.';
      render();
    }
  } finally {
    if (ticket === generation) {
      commandInFlight = false;
      await refreshHardware(false);
    }
  }
}

function selectMode(value) {
  invalidateConnection();
  mode = value === 'hardware' ? 'hardware' : 'simulation';
  preference('guardian.mode', mode);
  $('mode').value = mode;
  $('sim-settings').hidden = mode !== 'simulation';
  $('hardware-form').hidden = mode !== 'hardware';
  if (mode === 'simulation') {
    viewSimulation();
    recordSample();
  } else if (!endpoint) connectionIssue = 'Enter the ESP32 IP address in Settings to connect.';
  render();
  if (mode === 'hardware') refreshHardware();
}

function localEndpoint(value) {
  const url = new URL(value.includes('://') ? value : 'http://' + value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash ||
      !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(url.hostname)) throw new Error('Enter an IPv4 address, optionally with a port.');
  if (location.protocol === 'https:' && url.protocol === 'http:') {
    throw new Error('Open the ESP32 dashboard directly or use a local HTTP page to connect to this address.');
  }
  return url.origin;
}

$('hardware-form').addEventListener('submit', event => {
  event.preventDefault();
  try {
    endpoint = localEndpoint($('host').value.trim());
    preference('guardian.host', $('host').value.trim());
    selectMode('hardware');
  } catch (error) {
    connectionIssue = error.message;
    render();
  }
});
$('host').value = preference('guardian.host') || (espHosted ? location.host : '');
if ($('host').value && !espHosted) {
  try { endpoint = localEndpoint($('host').value); } catch { /* Ask for a usable address in Settings. */ }
}
$('mode').addEventListener('change', event => selectMode(event.target.value));

function simulationChange(sample = false) {
  viewSimulation();
  if (sample) recordSample();
  render();
}
for (const [id, key, output, unit] of [
  ['temperature', 'temperature', 'temp-value', ' °C'], ['humidity', 'humidity', 'humidity-value', '%']
]) {
  const update = () => {
    sim[key] = Number($(id).value);
    $(output).value = formatReading(sim[key], unit);
  };
  update();
  $(id).addEventListener('input', () => { update(); simulationChange(); });
  $(id).addEventListener('change', () => simulationChange(true));
}
$('simulate-motion').addEventListener('click', () => { simulationMotion(true); simulationChange(); });
$('clear-motion').addEventListener('click', () => { simulationMotion(false); simulationChange(); });
$('sensor-offline').addEventListener('change', event => {
  sim.dhtAvailable = sim.pirAvailable = !event.target.checked;
  sim.motion = false;
  motionArmedLatch = false;
  addEvent(event.target.checked ? 'Simulated sensors disconnected' : 'Simulated sensors reconnected');
  simulationChange(true);
});
$('esp-offline').addEventListener('change', event => {
  sim.connected = !event.target.checked;
  addEvent(sim.connected ? 'Simulated ESP32 reconnected' : 'Simulated ESP32 disconnected');
  simulationChange(true);
});
$('cooldown').addEventListener('change', event => {
  const value = Number(event.target.value);
  sim.cooldownSeconds = Math.min(3600, Math.max(1, Number.isFinite(value) ? Math.round(value) : 60));
  event.target.value = sim.cooldownSeconds;
  simulationChange();
});
document.addEventListener('click', event => {
  const action = event.target.closest('[data-command]')?.dataset.command;
  if (action) command(action);
});

function route() {
  const requested = location.hash.slice(1);
  const pages = [...document.querySelectorAll('.page')];
  const page = pages.some(section => section.id === requested) ? requested : 'overview';
  for (const section of pages) section.hidden = section.id !== page;
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === '#' + page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('hashchange', route);
route();

function theme(value) {
  document.documentElement.dataset.theme = value;
  $('theme').innerHTML = icon(value === 'dark' ? 'sun' : 'moon');
  preference('guardian.theme', value);
}
theme(preference('guardian.theme') === 'light' ? 'light' : 'dark');
$('theme').addEventListener('click', () => theme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
const clockFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
function updateClock() { $('clock').textContent = clockFormat.format(new Date()); }
updateClock();
setInterval(updateClock, 1000);
selectMode(mode);
setInterval(() => {
  if (mode === 'simulation') simulationChange(true);
  else refreshHardware();
}, 3000);
