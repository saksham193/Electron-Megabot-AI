import sys
import json
import queue
import threading
import pyttsx3

print(json.dumps({"status": "tts_service_starting"}), flush=True)

speech_queue = queue.Queue()

print(json.dumps({"status": "tts_service_ready"}), flush=True)

def speech_worker():
    while True:
        item = speech_queue.get()
        text = item.get("text", "")
        request_id = item.get("id")

        try:
            print(json.dumps({
                "status": "speaking",
                "id": request_id
            }), flush=True)

            engine = pyttsx3.init()

            engine.setProperty("rate", 175)
            engine.setProperty("volume", 1.0)

            engine.say(text)
            engine.runAndWait()

            # 🔴 IMPORTANT: fully shutdown engine
            engine.stop()
            del engine

            print(json.dumps({
                "status": "completed",
                "id": request_id
            }), flush=True)

        except Exception as e:
            print(json.dumps({
                "error": str(e),
                "id": request_id
            }), flush=True)

        speech_queue.task_done()

# Start background worker
threading.Thread(target=speech_worker, daemon=True).start()


# Listen for Electron commands
for line in sys.stdin:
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

    except Exception as e:
        print(json.dumps({"error": str(e)}), flush=True)
