import json
import sys
import os
import sounddevice as sd
from vosk import Model, KaldiRecognizer

# ================= CONFIG =================

SAMPLE_RATE = 16000

# Base folder containing Vosk models
MODEL_BASE = os.path.join(os.path.dirname(__file__), "vosk_models")

# Use FAST small model (recommended)
MODEL_PATH = os.path.join(MODEL_BASE, "vosk-model-small-en-us-0.15")

# ================= MODEL CHECK =================

if not os.path.exists(MODEL_PATH):
    print(json.dumps({
        "error": f"Vosk model not found at {MODEL_PATH}"
    }), flush=True)
    sys.exit(1)

# ================= AUDIO DEVICE CONFIG =================

try:
    sd.default.samplerate = SAMPLE_RATE
    sd.default.channels = 1
except Exception:
    pass

# ================= LOAD MODEL =================

print(json.dumps({"event": "loading_model"}), flush=True)

model = Model(MODEL_PATH)

print(json.dumps({"event": "model_loaded"}), flush=True)

rec = KaldiRecognizer(model, SAMPLE_RATE)

# Improve recognition stability
rec.SetMaxAlternatives(0)
rec.SetWords(True)

# ================= AUDIO CALLBACK =================

def callback(indata, frames, time, status):
    if status:
        return

    data = bytes(indata)

    # Final result
    if rec.AcceptWaveform(data):
        result = json.loads(rec.Result())
        text = result.get("text", "").strip()

        # Accept even single-word commands
        if text:
            print(json.dumps({
                "type": "final",
                "text": text
            }), flush=True)

    # Partial result (live speech feedback)
    else:
        partial = json.loads(rec.PartialResult()).get("partial", "").strip()

        if partial:
            print(json.dumps({
                "type": "partial",
                "text": partial
            }), flush=True)

# ================= MAIN LOOP =================

def main():
    try:
        print(json.dumps({"event": "audio_stream_opening"}), flush=True)

        stream = sd.RawInputStream(
            samplerate=SAMPLE_RATE,
            blocksize=4000,  # smaller buffer reduces latency
            dtype="int16",
            channels=1,
            callback=callback,
        )

        stream.start()

        print(json.dumps({"event": "vosk_ready"}), flush=True)

        while True:
            sd.sleep(200)

    except KeyboardInterrupt:
        print(json.dumps({"event": "vosk_shutdown"}), flush=True)

    except Exception as e:
        print(json.dumps({"error": str(e)}), flush=True)

# ================= ENTRY =================

if __name__ == "__main__":
    main()