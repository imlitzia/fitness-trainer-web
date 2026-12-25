# Fitness Trainer (web version)

The browser version of [fitness-trainer-pose-estimation](https://github.com/imlitzia/fitness-trainer-pose-estimation),
for running the fatigue-aware encouragement experiment from a GitHub Pages link in Chrome, with no Python
server.

Everything runs in the participant's browser tab: camera, pose tracking, rep counting, fatigue detection,
the encouragement coach and the data logging. Nothing is uploaded. The video and CSV files download through Chrome
at the end of each session.

| Part | Local app (Python) | This site |
|---|---|---|
| Pose tracking | MediaPipe Pose (Python, model complexity 1) | MediaPipe Pose Landmarker *full* (JavaScript, WebAssembly) |
| Facial fatigue | MediaPipe Face Mesh | MediaPipe Face Landmarker |
| Exercises, rep counter, form score | `exercises/*.py` + YAML definitions | `js/exercise.js` + the same definitions (`data/exercises.json`) |
| Fatigue detector | `exercises/fatigue_detector.py` | `js/fatigue.js` |
| Encouragement coach | `exercises/encouragement.py` | `js/coach.js` |
| Voice clips | generated with XTTS-v2 | the same clips, copied here (`voices/`) |
| Data | CSVs written to a folder | CSVs downloaded by Chrome |
| Session video | - | `js/recorder.js`: camera with pose overlay, EMG, readings and coach voice |
| EMG (MyoWare, Web Serial) | Muscle tab | Muscle tab (same page) |

The JavaScript is a line-by-line port. `tests/` checks it against the Python code on the same inputs
(see [Tests](#tests)).

## Running a session

1. Open the site in **Chrome** (desktop). Allow the camera when asked.
2. Pick the exercise and sets, and a **set goal**: a fixed number of reps, or
   [repetitions until failure](#repetitions-until-failure). Type a **file name prefix** such as the participant ID and condition
   (`P07_human`). It goes at the front of every file name.
3. Choose the **voice condition**: *Human voice (cloned)* (then pick the recorded voice) or *AI voice*.
   The status line must say *all 16 lines ready*.
4. Optional: connect the EMG sensor in the **Muscle (EMG)** tab and calibrate. Keep *Record EMG with
   workout* ticked.
5. Click **Start workout**. When the last set ends, or you click **Stop**, the files download:

   | File | Contents |
   |---|---|
   | `P07_human_bicep_curl_20261223_142501.csv` | one row per rep: timing, velocity, range of motion, side, shakiness, form score, angles |
   | `..._video.mp4` | the session video (when **Session video** is on): camera with pose tracking, live EMG, set/reps/form/fatigue, the coach's voice, and the clock time to line it up with the CSVs. The face zoom is included while the face panel is shown. `.webm` in older Chrome versions |
   | `..._sets.csv` | one row per set: reps completed, why the set ended, set duration, time to the last rep, rep speed at the start and end, fatigue and form at the end, best earlier set, how many lines were played and how many reps followed the first "one more" |
   | `..._encouragement.csv` | every line the coach played: when, which state, why, condition, voice, audio file, set mode, and `reps_after` (reps the participant still did in that set after the line) |
   | `..._emg.csv` | the EMG recording, with the camera's reps marked (when EMG was recorded) |

   The first time, Chrome asks whether the site may **download multiple files**: click *Allow*. If a
   file goes missing, use **Download last session's files again**.

During a session:

- **You can switch to another program or tab.** Tracking, rep counting, the coach, the session video and the
  link to Unity continue while the page is covered (`js/steady.js`). Don't close the tab or let the computer
  sleep. If the frame rate drops with Unity running, the graphics card is busy: close other heavy programs.
- **The session video shows the participant.** It stays on this computer, but it is identifiable data: get consent, and
  store it as your ethics approval requires. Allow up to about 30 MB per minute. The microphone is not recorded.
- The first visit downloads about 27 MB of tracking models. After that Chrome caches them.
- Turn the laptop volume up: clips play through the browser.

## Repetitions until failure

Choose **Set goal → Repetitions until failure**. A set has no rep goal: it continues until the participant
can't or won't do another rep. That measures persistence, and comparing conditions shows the voice's
motivational effect.

A set ends in one of two ways. The set CSV's `end_reason` records which:

| `end_reason` | When |
|---|---|
| `no_rep_timeout` | no completed rep for *End set after no rep for* seconds (default 10), counted from the set's first rep. The rest before a set never ends it. Walking out of view counts too. |
| `participant_stopped` | the experimenter clicked **End set** (or pressed **F**): the participant said they're done, or can't keep good form. |
| `workout_stopped` | **Stop** was clicked mid-set. The partial set is still recorded. |

With several sets, the next set starts counting straight away. Use the gap before its first rep as the
rest. The status panel shows the best set so far and when the current set will time out. The video doesn't
show a countdown, so the participant isn't racing a timer.

In this mode, the coach uses four situations instead of *slowing down / struggling with the final reps /
set complete*, because "almost there" makes no sense without a goal:

| State | When | Line |
|---|---|---|
| `performing_well` | steady pace, no fatigue (once per set, same rule as fixed sets) | "Great pace! Keep pushing!" |
| `push_on` | just after a rep, when reps are slowing or fatigue is building (at most once per rep, 6 s apart) | "Don't stop now. Keep it going!" |
| `one_more` | close to failure: a pause of 40% of the timeout after the last rep (4 s by default), a rep stalling mid-way, or high fatigue on a slow rep (at most once per rep) | "Come on, one more rep!" |
| `new_best` | the count passes the best earlier set of this workout (once per set) | "That's a new best! Keep going!" |
| `failure_reached` | the set ended | "Great effort! You gave it everything." |

Each state has two lines, played in turn. `performing_well`, `push_on` and `new_best` only play in the
first moments after a rep (1.5 s with the default timeout), so they never hold back a "one more". Timed holds (plank, wall sit) always use a fixed number of holds.
High knees and mountain climbers don't count reps (see below), so with them only **End set** ends a set.

## Voices

The two conditions say the same fixed script at the same moments. Only the voice differs.

Cloning a voice needs Coqui XTTS-v2 (several GB, minutes per voice), so it **cannot run on this site**.
Voices are recorded and generated in the local app, then copied here:

1. In the local app (`python app.py`), open **Voice Setup**. Record the person (with consent) and
   generate their clips. Choose the AI speaker there too, and generate its clips.
2. In this folder, run the sync script with the local app's Python:

   ```powershell

   cd C:\Reef\2026\fitness-trainer-web
   git pull
   C:\Reef\2026\fitness-trainer-pose-estimation\venv\Scripts\python tools\sync_from_local.py --source C:\Reef\2026\fitness-trainer-pose-estimation
   git add voices data
   git commit -m "Add new voices"
   git push
   ```

   It copies the exercise definitions, the script, the AI voice and every recorded voice whose clips
   match the current script. Options: `--human none` (AI voice only), `--human <id>,<id>` (only these
   recorded voices), `--real-names` (label voices by the person's name).
3. Commit and push. Pages updates in a minute or two. The **Voices** page lets you listen to every line.

> **This site is public.** Anyone with the link can play the clips. Only publish a cloned voice if the
> person agreed to that. By default, recorded voices are labelled "Human voice 1 (friend)" rather than by
> name. The XTTS-v2 model is under the Coqui Public Model License (non-commercial use).

## Publishing on GitHub Pages

1. Create an empty repository on GitHub (for example `fitness-trainer-web`). It must be **public** for
   Pages on a free account.
2. Push this folder to it.
3. On GitHub: **Settings → Pages → Build and deployment → Deploy from a branch → `main` / `(root)`**.
4. The site appears at `https://<user>.github.io/fitness-trainer-web/`.

To try it locally instead: `python -m http.server 8000` in this folder, then open
<http://localhost:8000>. A plain file:// page won't work, because the camera and the scripts need
http(s).

## Differences from the local app

Behaviour the web version changes on purpose:

- **Angle smoothing keeps one history per angle.** The Python version shared one history between all of
  an exercise's angles, which mixed them. For example, the plank's body-line angle was averaged with its
  arm angle, so the plank rarely registered a hold. Squat, push-up, lunge and the other smoothed
  exercises are affected slightly.
- **Wall sit counts holds.** Its definition has no `hold_state`, and the Python version waited for a
  "hold" state it doesn't have. The web version uses the counter's trigger state (`holding`).
- **The voice is fixed for the whole session.** The condition can't be changed mid-workout, and the
  clips load before the set starts.
- **The pose model is MediaPipe's current one.** Pose Landmarker *full* in the browser, rather than the
  legacy Python Pose. On the sample curl video, both versions counted the same alternating reps at the
  same pace. Even so, **don't mix sessions from the two versions in one analysis**.

Not included here: Video Analysis, Dashboard and Profile pages (not needed for the experiment). The
**Unity coach avatar** gets the coach's lines through the EMG tab's link to Unity
(`encouragement_*` in the frame's `workoutJson`) and no longer polls the Flask server.
The EMG tab's link to Unity (`ws://127.0.0.1:8765`) still works. Chrome may ask whether
the site may connect to devices on your local network: allow it.

Inherited from the Python version, kept as they are so both versions behave the same:

- Rep timing starts only on a `start → descent` transition (squat, push-up, lunge, side lunge) or when
  an arm leaves its rest state (bilateral curls). Other exercises (lateral raise, shoulder press, calf
  raise, deadlift, glute bridge, jumping jack, leg raise, tricep dip) count reps, but they record no rep
  timing and no fatigue. So the coach only says the *set complete* line for them.
- High knees and mountain climber are marked bilateral but define no left/right angles, so they never
  count.
- `inter_rep_pause_sec` in the rep CSV is always 0. The pause is only known when the next rep starts,
  after the row was written.

## Tests

`tests/parity.py` builds synthetic pose sequences and runs them through the **local app's own Python
code** with a simulated clock:

- a fatiguing 2×8 bicep curl
- a squat set
- an alternating hammer curl that slows sharply

It saves the inputs and the Python results to `tests/fixtures/`. `tests/test.html` feeds the same inputs to
the JavaScript port and compares, frame by frame:

- the state machine
- reps, sets, and per-rep duration, velocity, range of motion, shakiness and form score
- every encouragement line, with its state, wording, reason and timing (all four coach states are covered)

```powershell
..\fitness-trainer-pose-estimation\venv\Scripts\python tests\parity.py   # after changing the Python side
python -m http.server 8000    # then open http://localhost:8000/tests/test.html
```

## Layout

```
index.html, voice.html, emg.html   pages
js/app.js           workout page: camera loop, status, encouragement playback, downloads
js/recorder.js      session video (canvas + MediaRecorder)
js/workout.js       one session: start/stop, set completion and failure detection, status, CSV rows
js/exercise.js      exercise state machine, rep counter, form score, overlays
js/fatigue.js       movement fatigue detector
js/facial.js        facial fatigue detector and face panel
js/coach.js         fatigue-aware encouragement coach
js/expr.js          safe evaluator for the definitions' conditions
js/voice.js         voice conditions and clips
js/emg_link.js      EMG tab <-> workout
data/exercises.json exercise definitions   (from the local app, by tools/sync_from_local.py)
voices/             script and clips       (from the local app, by tools/sync_from_local.py)
vendor/             MediaPipe Tasks Vision 1.5.0 and its two models (Apache-2.0), pinned
arduino/            MyoWare EMG sketch
```
