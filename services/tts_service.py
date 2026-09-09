import sys
import json
import queue
import threading
import os
import pyttsx3
import pythoncom

print(json.dumps({"status": "tts_service_starting"}), flush=True)

speech_queue = queue.Queue()
SPEECH_TIMEOUT_SECONDS = 30

print(json.dumps({"status": "tts_service_ready"}), flush=True)


def initialize_engine():
    pythoncom.CoInitialize()

    if sys.platform == "win32":
        from pyttsx3.drivers import sapi5

        original_get_property = sapi5.SAPI5Driver.getProperty

        def safe_get_property(driver, name):
            if name == "voice":
                try:
                    return original_get_property(driver, name)
                except Exception:
                    voices = driver._tts.GetVoices()
                    if voices.Count < 1:
                        raise RuntimeError("No SAPI voices are available")
                    return voices.Item(0).Id
            return original_get_property(driver, name)

        sapi5.SAPI5Driver.getProperty = safe_get_property
        try:
            engine = pyttsx3.init("sapi5")
        finally:
            sapi5.SAPI5Driver.getProperty = original_get_property
    else:
        engine = pyttsx3.init()
    voices = engine.getProperty("voices") or []
    if not voices:
        raise RuntimeError("No SAPI voices are available")

    engine.setProperty("voice", voices[0].id)
    if sys.platform == "win32":
        try:
            from comtypes.client import CreateObject

            sapi_probe = CreateObject("SAPI.SpVoice")
            audio_output = sapi_probe.AudioOutput
            # In the worker's COM apartment this property can be None even
            # though SAPI will route speech to the system default endpoint.
            # Accessing it is still a useful preflight; engine.Speak is the
            # authoritative check that the endpoint can actually be used.
        except RuntimeError:
            raise
        except Exception as error:
            raise RuntimeError(f"Windows SAPI audio output is unavailable: {error}")

    print(json.dumps({
        "status": "tts_engine_ready",
        "voice_count": len(voices),
    }), flush=True)
    return engine


def speak_with_engine(engine, text):
    engine.say(text)
    engine.runAndWait()


def speech_worker():
    while True:
        item = speech_queue.get()
        if item is None:
            speech_queue.task_done()
            break

        text = item.get("text", "")
        request_id = item.get("id")
        timed_out = threading.Event()

        def report_timeout():
            timed_out.set()
            print(json.dumps({
                "error": "TTS operation timed out",
                "id": request_id
            }), flush=True)

        try:
            print(json.dumps({
                "status": "speaking",
                "id": request_id
            }), flush=True)

            timeout_timer = threading.Timer(SPEECH_TIMEOUT_SECONDS, report_timeout)
            timeout_timer.daemon = True
            timeout_timer.start()

            engine = initialize_engine()

            engine.setProperty("rate", 175)
            engine.setProperty("volume", 1.0)

            speak_with_engine(engine, text)

            # 🔴 IMPORTANT: fully shutdown engine
            engine.stop()
            del engine

            if not timed_out.is_set():
                print(json.dumps({
                    "status": "completed",
                    "id": request_id
                }), flush=True)

        except Exception as e:
            if not timed_out.is_set():
                print(json.dumps({
                    "error": str(e),
                    "id": request_id
                }), flush=True)

        finally:
            try:
                timeout_timer.cancel()
            except UnboundLocalError:
                pass
            try:
                pythoncom.CoUninitialize()
            except Exception:
                pass

        speech_queue.task_done()

def command_listener():
    input_buffer = b""
    while True:
        chunk = os.read(sys.stdin.fileno(), 4096)
        if not chunk:
            break
        input_buffer += chunk
        lines = input_buffer.split(b"\n")
        input_buffer = lines.pop()
        for raw_line in lines:
            line = raw_line.decode("utf-8")
            try:
                data = json.loads(line)

                if data["type"] == "speak":
                    speech_queue.put({
                        "id": data.get("id"),
                        "text": data["text"]
                    })
                    print(json.dumps({
                        "status": "queued",
                        "id": data.get("id")
                    }), flush=True)

                elif data["type"] == "shutdown":
                    speech_queue.put(None)
                    print(json.dumps({
                        "status": "tts_service_shutdown"
                    }), flush=True)
                    return

            except Exception as e:
                print(json.dumps({"error": str(e)}), flush=True)


# SAPI speech must run on the process's interactive COM apartment. Keep the
# queue/worker protocol intact and move only stdin reading off the main thread.
threading.Thread(target=command_listener, daemon=True).start()
speech_worker()
