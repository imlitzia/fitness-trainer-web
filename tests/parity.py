"""
Parity check between the local (Python) app and this website (JavaScript).

Builds synthetic pose sequences (a fatiguing bicep-curl workout and a squat
set), runs them through the local app's own engine, fatigue detector and
encouragement coach with a simulated clock, and saves the inputs and what the
Python code produced to tests/fixtures/. tests/test.html then runs the same
inputs through the JavaScript port and compares.

    ..\\fitness-trainer-pose-estimation\\venv\\Scripts\\python tests\\parity.py

The local app's angle smoothing shares one history between all of an
exercise's angles; the website keeps one per angle (see README). This script
patches the Python side to per-angle smoothing so the rest can be compared.
"""

import json
import math
import os
import random
import sys
import time
from types import SimpleNamespace

WEB_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOURCE = os.path.join(os.path.dirname(WEB_ROOT), "fitness-trainer-pose-estimation")
FIXTURES = os.path.join(WEB_ROOT, "tests", "fixtures")
sys.path.insert(0, SOURCE)
os.chdir(SOURCE)

import numpy as np  # noqa: E402
from exercises.engine import ExerciseEngine  # noqa: E402
from exercises.base_exercise import BaseExercise  # noqa: E402
from exercises.encouragement import EncouragementCoach  # noqa: E402
from voice import profiles  # noqa: E402

W, H, FPS = 1280, 720, 30
START = 1_800_000_000.0
CLOCK = [START]
time.time = lambda: CLOCK[0]


# --- per-angle smoothing on the Python side (the website's behaviour) ---------
def _compute_angle(self, landmarks, angle_name, frame_shape):
    pts = self.angles[angle_name]["points"]
    p = [self.get_landmark_coords(landmarks, q, frame_shape) for q in pts]
    angle = self._angle_between(*p)
    if self.smoothing_enabled:
        hist = self.__dict__.setdefault("_hist", {}).setdefault(angle_name, [])
        hist.append(angle)
        if len(hist) > self.smoothing_window:
            hist.pop(0)
        angle = float(np.mean(hist))
    self._computed_angles[angle_name] = angle
    return angle


_orig_reset = BaseExercise.reset


def _reset(self):
    _orig_reset(self)
    self.__dict__["_hist"] = {}


BaseExercise.compute_angle = _compute_angle
BaseExercise.reset = _reset


# --- synthetic pose sequences -------------------------------------------------
def joint(center, length, angle_deg, ref=(0.0, -1.0)):
    """Point at `angle_deg` from the reference direction around `center` (pixels)."""
    a = math.radians(angle_deg)
    rx, ry = ref
    # rotate ref by +a
    dx = rx * math.cos(a) - ry * math.sin(a)
    dy = rx * math.sin(a) + ry * math.cos(a)
    return (center[0] + dx * length, center[1] + dy * length)


def base_points():
    pts = {i: (640.0, 360.0) for i in range(33)}
    pts.update({0: (640, 160), 11: (760, 250), 12: (520, 250), 13: (770, 400), 14: (510, 400),
                15: (780, 540), 16: (500, 540), 23: (720, 430), 24: (560, 430),
                25: (725, 560), 26: (555, 560), 27: (730, 690), 28: (550, 690)})
    return pts


def rep_profile(top, bottom, durations, pauses, rest_after=None, noise=1.2, seed=1):
    """Angle per frame: each rep goes top -> bottom -> top over its duration, then pauses."""
    rng = random.Random(seed)
    angles = [top] * int(1.0 * FPS)
    for i, (d, p) in enumerate(zip(durations, pauses)):
        n = max(2, int(d * FPS))
        for k in range(n):
            phase = k / (n - 1)
            angles.append(top - (top - bottom) * (1 - math.cos(2 * math.pi * phase)) / 2 + rng.uniform(-noise, noise))
        angles += [top + rng.uniform(-noise, noise) for _ in range(int(p * FPS))]
        if rest_after and (i + 1) in rest_after:
            angles += [top] * int(rest_after[i + 1] * FPS)
    angles += [top] * int(1.0 * FPS)
    return angles


def curl_frames():
    """Left arm curls 2 sets x 8 reps, slowing down; right arm rests extended."""
    durs, pauses = [], []
    for s in range(2):
        for r in range(8):
            slow = 1.0 + max(0, r - 2) * (0.14 + 0.05 * s)
            durs.append(1.8 * slow)
            pauses.append(0.35 + max(0, r - 3) * 0.12)
    angles = rep_profile(168, 32, durs, pauses, rest_after={8: 3.0}, seed=7)
    frames = []
    for a in angles:
        pts = base_points()
        pts[15] = joint(pts[13], 140, a)          # left wrist around left elbow (shoulder is "up")
        pts[16] = joint(pts[14], 140, 165)        # right arm resting
        # the upper arm points up from the elbow to the shoulder: put shoulder straight above elbow
        pts[11] = (pts[13][0], pts[13][1] - 150)
        pts[12] = (pts[14][0], pts[14][1] - 150)
        frames.append(pts)
    return frames


def hammer_frames():
    """Arms take turns (left, right, left...), 1 set x 12 reps, slowing sharply: fatigue builds."""
    durs = [1.6, 1.6, 1.65, 1.7, 2.1, 2.6, 3.0, 3.4, 3.9, 4.3, 4.8, 5.4]
    pauses = [0.3, 0.3, 0.35, 0.4, 0.6, 0.8, 1.0, 1.2, 1.4, 1.6, 1.8, 2.0]
    angles = rep_profile(166, 38, durs, pauses, noise=2.0, seed=23)
    # which arm moves: switch at the end of each rep (when the angle is back at the top)
    frames, rep, prev_low = [], 0, False
    for a in angles:
        low = a < 120
        if prev_low and not low:
            rep += 1
        prev_low = low
        pts = base_points()
        left_moves = rep % 2 == 0
        pts[11] = (pts[13][0], pts[13][1] - 150)
        pts[12] = (pts[14][0], pts[14][1] - 150)
        pts[15] = joint(pts[13], 140, a if left_moves else 166)
        pts[16] = joint(pts[14], 140, 166 if left_moves else a)
        frames.append(pts)
    return frames


def squat_frames():
    durs = [2.0, 2.0, 2.05, 2.4, 2.9, 3.6]
    pauses = [0.5, 0.5, 0.6, 0.9, 1.2, 1.5]
    angles = rep_profile(174, 78, durs, pauses, seed=11)
    frames = []
    for a in angles:
        pts = base_points()
        for hip, knee, sh, ank in ((23, 25, 11, 27), (24, 26, 12, 28)):
            pts[sh] = (pts[hip][0], pts[hip][1] - 170)
            pts[knee] = joint(pts[hip], 160, a)
            pts[ank] = (pts[knee][0] + 5, pts[knee][1] + 130)
        frames.append(pts)
    return frames


MOVING = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]


def encode(frames):
    """Normalised coordinates of the landmarks the engine uses, 6 decimals."""
    out = []
    for pts in frames:
        row = []
        for i in MOVING:
            row += [round(pts[i][0] / W, 6), round(pts[i][1] / H, 6)]
        out.append(row)
    return out


def decode(row):
    lms = [SimpleNamespace(x=0.5, y=0.5, visibility=1.0) for _ in range(33)]
    for k, i in enumerate(MOVING):
        lms[i] = SimpleNamespace(x=row[2 * k], y=row[2 * k + 1], visibility=1.0)
    return lms


# --- run the Python app's logic ---------------------------------------------
def run(exercise, rows, sets_goal, rep_goal, active_side=None):
    engine = ExerciseEngine()
    assert engine.set_exercise(exercise)
    engine.set_active_side(active_side)
    coach = EncouragementCoach(profiles.script_lines)
    coach.reset()
    fired = []
    coach.on_fire = lambda e: fired.append({k: e[k] for k in ("state", "phrase_id", "set_number", "rep", "remaining", "reason")}
                                           | {"t": round(e["unix_ms"] / 1000 - START, 3)})
    blank = np.zeros((H, W, 3), dtype=np.uint8)
    sets_completed, running = 0, True
    reps, states = [], []
    next_poll = START + 0.5
    for f, row in enumerate(rows):
        CLOCK[0] = START + f / FPS
        if running:
            result = engine.process_frame(blank, decode(row), {})
            if result["success"]:
                rep = result.get("rep_completed")
                if rep:
                    reps.append({"frame": f, "set": sets_completed + 1, "rep": engine.get_counter(),
                                 "side": rep.get("side"), "duration": rep.get("duration"),
                                 "velocity": rep.get("velocity"), "rom": rep.get("rom"),
                                 "shakiness": rep.get("shakiness"), "form_score": result.get("form_score")})
                states.append(result.get("state") or f"{result.get('state_left')}/{result.get('state_right')}")
                counter = engine.get_counter()
                if counter >= rep_goal:
                    sets_completed += 1
                    fin = engine.get_status()
                    coach.on_set_complete(set_number=sets_completed, reps=counter,
                                          fatigue_score=fin.get("fatigue_score", 100),
                                          fatigue_level=fin.get("fatigue_level", "fresh"))
                    engine.reset()
                    if sets_completed >= sets_goal:
                        running = False
        while CLOCK[0] >= next_poll:
            if running and engine.exercise:
                st = engine.get_status()
                coach.maybe_trigger(current_reps=engine.get_counter(), rep_goal=rep_goal,
                                    current_set=sets_completed + 1,
                                    fatigue_score=st.get("fatigue_score", 100),
                                    fatigue_level=st.get("fatigue_level", "fresh"),
                                    fatigue_signals=st.get("signals", {}),
                                    rep_durations=st.get("rep_durations", []),
                                    current_rep_elapsed=st.get("current_rep_elapsed", 0.0))
            next_poll += 0.5
    return {"reps": reps, "encouragement": fired, "sets_completed": sets_completed, "states": states}


def main():
    os.makedirs(FIXTURES, exist_ok=True)
    cases = [
        ("bicep_curl", curl_frames(), 2, 8, "left"),
        ("squat", squat_frames(), 1, 6, None),
        ("hammer_curl", hammer_frames(), 1, 12, None),
    ]
    for name, frames, sets_goal, rep_goal, side in cases:
        rows = encode(frames)
        # Feed Python the exact numbers the browser will read back from JSON
        rows = json.loads(json.dumps(rows))
        expected = run(name, rows, sets_goal, rep_goal, side)
        fixture = {"exercise": name, "w": W, "h": H, "fps": FPS, "start": START, "moving": MOVING,
                   "sets_goal": sets_goal, "rep_goal": rep_goal, "active_side": side,
                   "frames": rows, "expected": expected}
        path = os.path.join(FIXTURES, f"parity_{name}.json")
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(fixture, f, separators=(",", ":"))
        print(f"{name}: {len(rows)} frames, {len(expected['reps'])} reps, "
              f"{expected['sets_completed']} sets, lines: "
              + ", ".join(f"{e['phrase_id']}@{e['t']}" for e in expected["encouragement"]))


if __name__ == "__main__":
    main()
