"""
Copy what the website needs from the local (Flask) Fitness Trainer app:

    data/exercises.json   every exercise definition (exercises/definitions/*.yaml)
    voices/script.json    the fixed encouragement script (voice/encouragement_script.yaml)
    voices/voices.json    which voices exist and which clip plays each script line
    voices/ai/*.wav       the AI voice's clips
    voices/human/<id>/*.wav   each chosen recorded (cloned) voice's clips

Voices are still recorded and cloned in the local app (python app.py, then the
Voice Setup page): the website cannot run XTTS. Generate the clips there, then
run this script and push the web repo.

Run it with the local app's Python, which already has PyYAML:

    ..\\fitness-trainer-pose-estimation\\venv\\Scripts\\python tools\\sync_from_local.py
    ... --human 19ae2e44b328,99b6b74460b5     only these recorded voices
    ... --human none                          AI voice only
    ... --real-names                          label voices with the person's name

By default recorded voices are labelled "Human voice 1 (friend)" and so on, not
by name: a GitHub Pages site is public, so anyone with the link can see the
labels and play the clips.
"""

import argparse
import json
import os
import shutil
import sys
from datetime import datetime

try:
    import yaml
except ImportError:
    sys.exit("PyYAML is missing. Run this with the local app's Python (its venv has it), "
             "or: pip install pyyaml")

WEB_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_SOURCE = os.path.join(os.path.dirname(WEB_ROOT), "fitness-trainer-pose-estimation")
AI_ID = "_ai"


def read_yaml(path):
    with open(path, "r", encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)


def exercise_info(name, config):
    """Same fields as exercises/loader.py get_exercise_info()."""
    return {
        "name": config.get("display_name", name.replace("_", " ").title()),
        "type": config.get("type", "repetition"),
        "bilateral": bool(config.get("bilateral", False)),
        "target_muscles": config.get("target_muscles", []),
        "equipment": config.get("equipment", "Bodyweight"),
        "reps": config.get("default_reps", 10),
        "sets": config.get("default_sets", 3),
        "rest_time": config.get("rest_time", "60 seconds"),
        "benefits": config.get("benefits", []),
        "difficulty": config.get("difficulty", "beginner"),
        "description": config.get("description", ""),
    }


def sync_exercises(source):
    folder = os.path.join(source, "exercises", "definitions")
    exercises = {}
    for file in sorted(os.listdir(folder)):
        if file.endswith(".yaml"):
            name = file[:-5]
            config = read_yaml(os.path.join(folder, file))
            exercises[name] = {"config": config, "info": exercise_info(name, config)}
    write_json(os.path.join(WEB_ROOT, "data", "exercises.json"), exercises)
    print(f"Exercises: {len(exercises)} definitions -> data/exercises.json")


def sync_script(source):
    script = read_yaml(os.path.join(source, "voice", "encouragement_script.yaml"))
    script.setdefault("language", "en")
    script.setdefault("states", {})
    lines = []
    for state, spec in script["states"].items():
        for line in spec.get("lines", []):
            lines.append({**line, "state": state})
    out = {"language": script["language"],
           "states": {s: {"description": spec.get("description", "")} for s, spec in script["states"].items()},
           "lines": lines}
    write_json(os.path.join(WEB_ROOT, "voices", "script.json"), out)
    print(f"Script: {len(lines)} lines -> voices/script.json")
    return lines


def copy_clips(source, target, lines, dest_rel):
    """Copy the up-to-date clips of one voice. Returns {phrase_id: path relative to voices/}."""
    clips_dir = os.path.join(source, "voice_profiles", target, "clips")
    manifest = read_json(os.path.join(clips_dir, "manifest.json"), {})
    dest = os.path.join(WEB_ROOT, "voices", dest_rel)
    if os.path.isdir(dest):
        shutil.rmtree(dest)  # never leave clips of lines that changed or were removed
    os.makedirs(dest)
    clips, stale = {}, []
    for line in lines:
        src = os.path.join(clips_dir, f"{line['id']}.wav")
        if manifest.get(line["id"]) == line["text"] and os.path.isfile(src):
            shutil.copyfile(src, os.path.join(dest, f"{line['id']}.wav"))
            clips[line["id"]] = f"{dest_rel}/{line['id']}.wav"
        else:
            stale.append(line["id"])
    return clips, stale


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", default=DEFAULT_SOURCE, help="folder of the local app (default: %(default)s)")
    parser.add_argument("--human", default="all",
                        help="recorded voices to publish: all, none, or ids separated by commas")
    parser.add_argument("--real-names", action="store_true",
                        help="label recorded voices with the person's name instead of 'Human voice N'")
    args = parser.parse_args()

    source = os.path.abspath(args.source)
    if not os.path.isdir(os.path.join(source, "exercises", "definitions")):
        sys.exit(f"Not the local Fitness Trainer app: {source}")

    sync_exercises(source)
    lines = sync_script(source)
    total = len(lines)
    profiles_dir = os.path.join(source, "voice_profiles")
    settings = read_json(os.path.join(profiles_dir, "settings.json"), {})

    voices = {"synced_at": datetime.now().isoformat(timespec="seconds"), "total_lines": total,
              "ai": None, "human": []}

    ai_clips, ai_stale = copy_clips(source, AI_ID, lines, "ai")
    voices["ai"] = {"id": "ai", "label": settings.get("ai_speaker", "AI voice"), "clips": ai_clips}
    print(f"AI voice ({voices['ai']['label']}): {len(ai_clips)}/{total} clips"
          + (f"  - missing or out of date: {', '.join(ai_stale)}" if ai_stale else ""))

    # Recorded voices, oldest first so their numbers stay put when one is added
    profiles = []
    if os.path.isdir(profiles_dir):
        for pid in os.listdir(profiles_dir):
            meta = read_json(os.path.join(profiles_dir, pid, "meta.json"), None)
            if meta and pid != AI_ID:
                profiles.append(meta)
    profiles.sort(key=lambda m: m.get("created_at", ""))
    wanted = None if args.human == "all" else set() if args.human == "none" else set(args.human.split(","))

    human_root = os.path.join(WEB_ROOT, "voices", "human")
    if os.path.isdir(human_root):
        shutil.rmtree(human_root)
    for number, meta in enumerate(profiles, 1):
        if wanted is not None and meta["id"] not in wanted:
            continue
        clips, stale = copy_clips(source, meta["id"], lines, f"human/{meta['id']}")
        relationship = (meta.get("relationship") or "").strip()
        label = meta["name"] if args.real_names else f"Human voice {number}"
        if relationship:
            label += f" ({relationship})"
        voices["human"].append({"id": meta["id"], "label": label, "clips": clips})
        print(f"Recorded voice {meta['id']} -> \"{label}\": {len(clips)}/{total} clips"
              + (f"  - missing or out of date: {', '.join(stale)}" if stale else ""))

    write_json(os.path.join(WEB_ROOT, "voices", "voices.json"), voices)
    print("Wrote voices/voices.json. Commit and push the web repo to publish.")


if __name__ == "__main__":
    main()
