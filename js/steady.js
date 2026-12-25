// Timers that keep their pace when this tab is hidden or covered by another window
// (Unity, for example). Chrome slows a hidden page's own timers to once a second or
// even once a minute and stops requestAnimationFrame, but not a worker's timers.

let worker = null;
let lastId = 0;
const callbacks = new Map();

const SOURCE = `const timers = {};
onmessage = ({ data: { id, ms } }) => {
    if (ms === null) { clearInterval(timers[id]); delete timers[id]; }
    else timers[id] = setInterval(() => postMessage(id), ms);
};`;

/** Like setInterval, at full pace in the background. Returns an id for clearSteady. */
export function setSteady(callback, ms) {
    if (!worker) {
        worker = new Worker(URL.createObjectURL(new Blob([SOURCE], { type: 'text/javascript' })));
        worker.onmessage = ({ data: id }) => { const f = callbacks.get(id); if (f) f(); };
    }
    lastId += 1;
    callbacks.set(lastId, callback);
    worker.postMessage({ id: lastId, ms });
    return lastId;
}

export function clearSteady(id) {
    if (!callbacks.delete(id)) return;
    worker.postMessage({ id, ms: null });
}
