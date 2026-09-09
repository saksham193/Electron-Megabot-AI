import sys
import json
import os
import faiss
import numpy as np
from sentence_transformers import SentenceTransformer

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
STORE_PATH = os.path.join(BASE_DIR, "memory_store.json")

print(json.dumps({"status": "memory_service_starting"}), flush=True)

# Load embedding model ONCE
model = SentenceTransformer("all-MiniLM-L6-v2")

dimension = 384
index = faiss.IndexFlatL2(dimension)
memories = []


def persist_memories():
    with open(STORE_PATH, "w", encoding="utf-8") as f:
        json.dump(memories, f, ensure_ascii=False, indent=2)


def rebuild_index():
    global index
    index = faiss.IndexFlatL2(dimension)

    if not memories:
        return

    embeddings = model.encode(memories)
    index.add(np.array(embeddings).astype("float32"))


def load_memories():
    global memories

    if not os.path.exists(STORE_PATH):
        memories = []
        return

    try:
        with open(STORE_PATH, "r", encoding="utf-8") as f:
            loaded = json.load(f)

        if isinstance(loaded, list):
            memories = [str(item) for item in loaded if str(item).strip()]

        rebuild_index()
    except Exception as e:
        print(json.dumps({"error": f"memory_load_failed: {e}"}), flush=True)
        memories = []


load_memories()

print(json.dumps({
    "status": "memory_service_ready",
    "count": len(memories)
}), flush=True)


def add_memory(text):
    embedding = model.encode([text])
    index.add(np.array(embedding).astype("float32"))
    memories.append(text)
    persist_memories()


def search_memory(query):
    if len(memories) == 0:
        return []

    embedding = model.encode([query])
    D, I = index.search(np.array(embedding).astype("float32"), 3)

    results = []
    for idx in I[0]:
        if idx < len(memories):
            results.append(memories[idx])

    return results


# Persistent command loop
for line in sys.stdin:
    try:
        data = json.loads(line)
        request_id = data.get("id")

        if data["type"] == "add":
            add_memory(data["text"])
            print(json.dumps({
                "id": request_id,
                "status": "added"
            }), flush=True)

        elif data["type"] == "search":
            results = search_memory(data["text"])
            print(json.dumps({
                "id": request_id,
                "results": results
            }), flush=True)

        elif data["type"] == "health":
            print(json.dumps({
                "id": request_id,
                "status": "ok",
                "count": len(memories)
            }), flush=True)

        elif data["type"] == "shutdown":
            print(json.dumps({
                "status": "memory_service_shutdown"
            }), flush=True)
            break

    except Exception as e:
        print(json.dumps({
            "id": data.get("id") if "data" in locals() else None,
            "error": str(e)
        }), flush=True)
