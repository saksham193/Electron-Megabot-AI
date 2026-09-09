import json
import sys
import os
import sounddevice as sd
from vosk import Model, KaldiRecognizer

# ================= CONFIG =================

SAMPLE_RATE = 16000
INPUT_DEVICE_ENV = "MEGABOT_INPUT_DEVICE"

# Base folder containing Vosk models
MODEL_BASE = os.path.join(os.path.dirname(__file__), "vosk_models")

# Use FAST small model (recommended)
MODEL_PATH = os.path.abspath(os.environ.get(
    "MEGABOT_VOSK_MODEL_PATH",
    os.path.join(MODEL_BASE, "vosk-model-small-en-us-0.15"),
))

# ================= MODEL CHECK =================

if not os.path.exists(MODEL_PATH):
    print(json.dumps({
        "error": f"Vosk model not found at {MODEL_PATH}"
    }), flush=True)
    sys.exit(1)

# ================= LOAD MODEL =================

print(json.dumps({"event": "loading_model"}), flush=True)

model = Model(MODEL_PATH)

print(json.dumps({"event": "model_loaded"}), flush=True)

recognizer = None


def device_details(device_index):
    info = sd.query_devices(device_index)
    host_api = sd.query_hostapis(info["hostapi"])
    return {
        "index": device_index,
        "name": info.get("name", ""),
        "host_api": host_api.get("name", ""),
        "max_input_channels": info.get("max_input_channels", 0),
        "default_samplerate": info.get("default_samplerate", 0),
    }


def configured_device_index():
    value = os.environ.get(INPUT_DEVICE_ENV, "").strip()
    if not value:
        return None
    try:
        return int(value)
    except ValueError:
        print(json.dumps({
            "event": "microphone_device_config_invalid",
            "setting": INPUT_DEVICE_ENV,
        }), flush=True)
        return None


def input_device_candidates():
    candidates = []

    configured = configured_device_index()
    if configured is not None:
        candidates.append((configured, "configured"))

    try:
        default_input = sd.default.device[0]
        if default_input is not None and default_input >= 0:
            candidates.append((int(default_input), "system_default"))
    except Exception:
        pass

    try:
        for index, info in enumerate(sd.query_devices()):
            if info.get("max_input_channels", 0) > 0:
                candidates.append((index, "enumerated"))
    except Exception as error:
        print(json.dumps({
            "event": "microphone_enumeration_failed",
            "error": str(error),
        }), flush=True)

    seen = set()
    for candidate in candidates:
        if candidate[0] not in seen:
            seen.add(candidate[0])
            yield candidate


def supported_sample_rate(device_index):
    try:
        sd.check_input_settings(
            device=device_index,
            channels=1,
            dtype="int16",
            samplerate=SAMPLE_RATE,
        )
        return SAMPLE_RATE
    except Exception:
        info = sd.query_devices(device_index)
        fallback_rate = int(round(info.get("default_samplerate", 0)))
        if fallback_rate <= 0:
            raise RuntimeError("No usable microphone sample rate is available")
        sd.check_input_settings(
            device=device_index,
            channels=1,
            dtype="int16",
            samplerate=fallback_rate,
        )
        return fallback_rate


def open_microphone():
    global recognizer

    for device_index, source in input_device_candidates():
        try:
            details = device_details(device_index)
            if details["max_input_channels"] <= 0:
                continue

            sample_rate = supported_sample_rate(device_index)
            recognizer = KaldiRecognizer(model, sample_rate)
            recognizer.SetMaxAlternatives(0)
            recognizer.SetWords(True)

            stream = sd.RawInputStream(
                device=device_index,
                samplerate=sample_rate,
                blocksize=4000,
                dtype="int16",
                channels=1,
                callback=callback,
            )
            print(json.dumps({
                "event": "microphone_selected",
                "source": source,
                "device": details,
                "sample_rate": sample_rate,
            }), flush=True)
            return stream
        except Exception as error:
            print(json.dumps({
                "event": "microphone_open_failed",
                "device_index": device_index,
                "source": source,
                "error": str(error),
            }), flush=True)

    raise RuntimeError("Unable to open any input-capable microphone")

# ================= AUDIO CALLBACK =================

def callback(indata, frames, time, status):
    if recognizer is None:
        return

    if status:
        return

    data = bytes(indata)

    # Final result
    if recognizer.AcceptWaveform(data):
        result = json.loads(recognizer.Result())
        text = result.get("text", "").strip()

        # Accept even single-word commands
        if text:
            print(json.dumps({
                "type": "final",
                "text": text
            }), flush=True)

    # Partial result (live speech feedback)
    else:
        partial = json.loads(recognizer.PartialResult()).get("partial", "").strip()

        if partial:
            print(json.dumps({
                "type": "partial",
                "text": partial
            }), flush=True)

# ================= MAIN LOOP =================

def main():
    try:
        print(json.dumps({"event": "audio_stream_opening"}), flush=True)

        stream = open_microphone()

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
