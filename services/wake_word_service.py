import json
import os
import re
import sys

import sounddevice as sd
from vosk import KaldiRecognizer, Model

SAMPLE_RATE = 16000
MODEL_BASE = os.path.join(os.path.dirname(__file__), "vosk_models")
MODEL_PATH = os.path.abspath(os.environ.get(
    "MEGABOT_VOSK_MODEL_PATH",
    os.path.join(MODEL_BASE, "vosk-model-small-en-us-0.15"),
))


def emit(payload):
    print(json.dumps(payload), flush=True)


def normalize(text):
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]+", " ", text.lower())).strip()


def is_wake_phrase(text):
    cleaned = normalize(text)
    return "hey megabot" in cleaned or "hey mega bot" in cleaned


if not os.path.exists(MODEL_PATH):
    emit({"type": "error", "error": f"Vosk model not found at {MODEL_PATH}"})
    sys.exit(1)

try:
    sd.default.samplerate = SAMPLE_RATE
    sd.default.channels = 1
except Exception:
    pass

emit({"type": "status", "event": "loading_model"})
model = Model(MODEL_PATH)
recognizer = KaldiRecognizer(model, SAMPLE_RATE)
recognizer.SetMaxAlternatives(0)
recognizer.SetWords(False)
emit({"type": "status", "event": "model_loaded"})


def callback(indata, frames, time, status):
    if status:
        emit({"type": "status", "event": "audio_status", "status": str(status)})
        return

    data = bytes(indata)

    if recognizer.AcceptWaveform(data):
        result = json.loads(recognizer.Result())
        text = result.get("text", "").strip()
        if text and is_wake_phrase(text):
            emit({"type": "wake", "text": text})
        return

    partial = json.loads(recognizer.PartialResult()).get("partial", "").strip()
    if partial and is_wake_phrase(partial):
        emit({"type": "wake", "text": partial})
        recognizer.Reset()


def main():
    try:
        emit({"type": "status", "event": "audio_stream_opening"})
        stream = sd.RawInputStream(
            samplerate=SAMPLE_RATE,
            blocksize=8000,
            dtype="int16",
            channels=1,
            callback=callback,
        )
        stream.start()
        emit({"type": "status", "event": "wake_ready"})

        while True:
            sd.sleep(250)

    except KeyboardInterrupt:
        emit({"type": "status", "event": "wake_shutdown"})
    except Exception as exc:
        emit({"type": "error", "error": str(exc)})
        sys.exit(1)


if __name__ == "__main__":
    main()
