// Voices page: pick the condition, listen to every line in both voices.
import { loadCatalog, getSettings, setSettings, clipStatus, clipUrl } from './voice.js';

const $ = (id) => document.getElementById(id);
const radios = document.querySelectorAll('input[name="condition"]');
const humanSelect = $('human-select');
const body = $('script-body');
const player = new Audio();
let catalog = null;

function humanVoice() {
    const { humanId } = getSettings(catalog);
    return (catalog.voices.human || []).find((v) => v.id === humanId) || null;
}

function stateText(voice, missingText) {
    if (!voice) return [missingText, 'warn-text'];
    const s = clipStatus(catalog, voice);
    return s.complete ? [`${voice.label}: all ${s.total} lines ready`, 'ok-text']
        : [`${voice.label}: ${s.ready}/${s.total} clips (missing lines use the browser voice)`, 'warn-text'];
}

function render() {
    const { condition } = getSettings(catalog);
    radios.forEach((r) => { r.checked = r.value === condition; });
    const human = humanVoice();
    for (const [key, voice, missing] of [['human', human, 'No recorded voice published yet'],
                                         ['ai', catalog.voices.ai, 'No AI clips published yet']]) {
        const el = document.querySelector(`.condition-state[data-for="${key}"]`);
        const [msg, cls] = stateText(voice, missing);
        el.textContent = msg;
        el.className = `condition-state ${cls}`;
    }
    $('human-col').textContent = human ? `Human (${human.label})` : 'Human';
    $('ai-col').textContent = catalog.voices.ai ? `AI (${catalog.voices.ai.label})` : 'AI';

    body.innerHTML = '';
    const states = catalog.script.states || {};
    for (const line of catalog.script.lines) {
        const tr = document.createElement('tr');
        const situation = document.createElement('td');
        situation.className = 'state-name';
        situation.textContent = line.state.replace(/_/g, ' ');
        const desc = document.createElement('span');
        desc.className = 'state-desc';
        desc.textContent = (states[line.state] || {}).description || '';
        situation.appendChild(desc);
        const textCell = document.createElement('td');
        textCell.textContent = `“${line.text}”`;
        tr.append(situation, textCell, playCell(human, line), playCell(catalog.voices.ai, line));
        body.appendChild(tr);
    }
    const synced = catalog.voices.synced_at;
    $('synced-at').textContent = synced ? `Clips last copied from the local app: ${synced.replace('T', ' ')}` : '';
}

function playCell(voice, line) {
    const td = document.createElement('td');
    const btn = document.createElement('button');
    btn.className = 'play-btn';
    btn.type = 'button';
    btn.textContent = '▶';
    const path = voice && voice.clips && voice.clips[line.id];
    btn.disabled = !path;
    btn.title = path ? `Play: ${line.text}` : 'No clip for this line';
    btn.setAttribute('aria-label', btn.title);
    btn.addEventListener('click', () => {
        player.pause();
        player.src = clipUrl(path);
        player.play().catch((e) => console.warn(e));
    });
    td.appendChild(btn);
    return td;
}

async function init() {
    try {
        catalog = await loadCatalog();
    } catch (e) {
        const box = $('load-error');
        box.hidden = false;
        box.textContent = `Could not load the voices (${e.message}). Run tools/sync_from_local.py and push.`;
        return;
    }
    const { humanId } = getSettings(catalog);
    humanSelect.innerHTML = '';
    for (const v of catalog.voices.human || []) humanSelect.add(new Option(v.label, v.id, false, v.id === humanId));
    if (!humanSelect.options.length) {
        humanSelect.add(new Option('No recorded voices yet', ''));
        humanSelect.disabled = true;
    }
    radios.forEach((r) => r.addEventListener('change', () => { setSettings({ condition: r.value }); render(); }));
    humanSelect.addEventListener('change', () => { setSettings({ humanId: humanSelect.value }); render(); });
    render();
}

init();
