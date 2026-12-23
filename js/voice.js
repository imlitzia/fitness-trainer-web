// The two voice conditions. Clips are generated in the local app (XTTS-v2) and
// copied here by tools/sync_from_local.py: voices/voices.json lists the AI voice
// and the recorded (cloned) human voices, voices/script.json the fixed script.
// The chosen condition and human voice are remembered in this browser.

const KEY_CONDITION = 'voiceCondition';
const KEY_HUMAN = 'humanVoiceId';

let catalogPromise = null;

/** {script: {language, states, lines}, voices: {ai, human: [...], total_lines}} */
export function loadCatalog() {
    if (!catalogPromise) {
        const get = (url) => fetch(url, { cache: 'no-cache' }).then((r) => {
            if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
            return r.json();
        });
        catalogPromise = Promise.all([get('voices/script.json'), get('voices/voices.json')])
            .then(([script, voices]) => ({ script, voices }));
    }
    return catalogPromise;
}

export function getSettings(catalog) {
    const humans = catalog.voices.human || [];
    let humanId = localStorage.getItem(KEY_HUMAN);
    if (!humans.some((v) => v.id === humanId)) humanId = humans.length ? humans[0].id : null;
    const condition = localStorage.getItem(KEY_CONDITION) === 'human' ? 'human' : 'ai';
    return { condition, humanId };
}

export function setSettings({ condition, humanId }) {
    if (condition) localStorage.setItem(KEY_CONDITION, condition);
    if (humanId) localStorage.setItem(KEY_HUMAN, humanId);
}

/** How many script lines have a clip in this voice. */
export function clipStatus(catalog, voice) {
    const lines = catalog.script.lines;
    const ready = voice ? lines.filter((l) => voice.clips && voice.clips[l.id]).length : 0;
    return { ready, total: lines.length, complete: lines.length > 0 && ready === lines.length };
}

/** The active condition's voice: {condition, id, label, clips: {phrase_id: path}, status}. */
export function resolveVoice(catalog) {
    const { condition, humanId } = getSettings(catalog);
    const voice = condition === 'human'
        ? (catalog.voices.human || []).find((v) => v.id === humanId) || null
        : catalog.voices.ai;
    return {
        condition,
        id: voice ? voice.id : null,
        label: voice ? voice.label : condition === 'human' ? 'no recorded voice' : 'AI voice',
        clips: voice ? voice.clips || {} : {},
        status: clipStatus(catalog, voice),
    };
}

export const clipUrl = (path) => `voices/${path}`;

/**
 * Download every clip of a voice before the set starts, so no line waits on
 * the network mid-set. Returns {phrase_id: object URL}; missing clips are left
 * out (that line falls back to the browser's speech).
 */
export async function preloadClips(voice) {
    const urls = {};
    await Promise.all(Object.entries(voice.clips).map(async ([id, path]) => {
        try {
            const r = await fetch(clipUrl(path));
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            urls[id] = URL.createObjectURL(await r.blob());
        } catch (e) {
            console.warn(`Could not load clip ${path}:`, e);
        }
    }));
    return urls;
}
