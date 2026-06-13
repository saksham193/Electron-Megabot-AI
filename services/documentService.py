import sys
import json
import faiss
import numpy as np
import os
from sentence_transformers import SentenceTransformer
from pypdf import PdfReader

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
STORE_PATH = os.path.join(BASE_DIR, "document_store.json")

print(json.dumps({"status": "document_service_starting"}), flush=True)

model = SentenceTransformer("all-MiniLM-L6-v2")

dimension = 384
index = faiss.IndexFlatL2(dimension)

chunks = []
documents = []


def persist_documents():
    with open(STORE_PATH, "w", encoding="utf-8") as f:
        json.dump({
            "version": 1,
            "documents": documents,
            "chunks": chunks
        }, f, ensure_ascii=False, indent=2)


def rebuild_index():
    global index
    index = faiss.IndexFlatL2(dimension)

    if not chunks:
        return

    embeddings = model.encode(
        [chunk["text"] for chunk in chunks],
        show_progress_bar=False
    )
    index.add(np.array(embeddings).astype("float32"))


def load_documents():
    global chunks, documents

    if not os.path.exists(STORE_PATH):
        chunks = []
        documents = []
        return

    try:
        with open(STORE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)

        if isinstance(data, dict):
            chunks = data.get("chunks", [])
            documents = data.get("documents", [])

        rebuild_index()
    except Exception as e:
        print(json.dumps({"error": f"document_load_failed: {e}"}), flush=True)
        chunks = []
        documents = []


def split_text(text, size=180):
    words = text.split()
    result = []

    for i in range(0, len(words), size):
        chunk = " ".join(words[i:i+size])
        if chunk.strip():
            result.append(chunk)

    return result


def ingest_pdf(path):
    reader = PdfReader(path)
    filename = os.path.basename(path)
    new_chunks = []

    for page_number, page in enumerate(reader.pages, start=1):
        page_text = page.extract_text() or ""

        for chunk_index, chunk in enumerate(split_text(page_text), start=1):
            new_chunks.append({
                "text": chunk,
                "source": filename,
                "page": page_number,
                "chunk": chunk_index
            })

    if not new_chunks:
        documents.append({
            "name": filename,
            "chunks": 0
        })
        persist_documents()
        return 0

    embeddings = model.encode(
        [chunk["text"] for chunk in new_chunks],
        show_progress_bar=False
    )

    index.add(np.array(embeddings).astype("float32"))
    chunks.extend(new_chunks)

    documents.append({
        "name": filename,
        "chunks": len(new_chunks)
    })

    persist_documents()
    return len(new_chunks)


def keyword_search(query, k=5):
    query_words = query.lower().split()
    scores = []

    for i, chunk in enumerate(chunks):
        text = chunk["text"].lower()
        score = sum(word in text for word in query_words)

        if score > 0:
            scores.append((score, i))

    scores.sort(reverse=True)

    results = []

    for score, idx in scores[:k]:
        item = dict(chunks[idx])
        item["score"] = float(score)
        item["ranker"] = "keyword"
        results.append(item)

    return results


def search_docs(query):
    if len(chunks) == 0:
        return []

    # Vector search
    embedding = model.encode([query], show_progress_bar=False)
    D, I = index.search(np.array(embedding).astype("float32"), 5)

    vector_results = []
    for distance, idx in zip(D[0], I[0]):
        if idx < len(chunks):
            item = dict(chunks[idx])
            item["score"] = float(distance)
            item["ranker"] = "vector"
            vector_results.append(item)

    # Keyword search
    keyword_results = keyword_search(query)

    # Combine results
    combined = vector_results + keyword_results

    # Remove duplicates
    seen = set()
    unique = []

    for item in combined:
        text = item["text"]
        if text not in seen:
            seen.add(text)
            unique.append(item)

    return unique[:5]


def handle_command(data):
    request_id = data.get("id")

    if data["type"] == "ingest":
        count = ingest_pdf(data["path"])

        return {
            "id": request_id,
            "status": "ingested",
            "chunks": count
        }

    if data["type"] == "search":
        results = search_docs(data["text"])

        return {
            "id": request_id,
            "results": results
        }

    if data["type"] == "list_docs":
        names = [d["name"] for d in documents]

        return {
            "id": request_id,
            "documents": names
        }

    if data["type"] == "health":
        return {
            "id": request_id,
            "status": "ok",
            "documents": len(documents),
            "chunks": len(chunks)
        }

    return {
        "id": request_id,
        "error": "unknown_command"
    }


load_documents()

print(json.dumps({
    "status": "document_service_ready",
    "documents": len(documents),
    "chunks": len(chunks)
}), flush=True)


if len(sys.argv) > 1 and sys.argv[1] == "overview":
    print(json.dumps({
        "results": chunks[:5]
    }), flush=True)
    sys.exit(0)


for line in sys.stdin:
    try:
        data = json.loads(line)
        print(json.dumps(handle_command(data)), flush=True)

    except Exception as e:
        print(json.dumps({
            "id": data.get("id") if "data" in locals() else None,
            "error": str(e)
        }), flush=True)
