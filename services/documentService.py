import hashlib
import json
import math
import os
import re
import shutil
import sys
import threading
import uuid
from datetime import datetime, timezone

try:
    from pypdf import PdfReader
except Exception:
    PdfReader = None


SCHEMA_VERSION = 2
DEFAULT_CHUNK_WORDS = 180
DEFAULT_LIMIT = 5
MAX_LIMIT = 20
VECTOR_DIMENSION = 128

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DEFAULT_STORE_PATH = os.path.join(BASE_DIR, "document_store.json")
STORE_PATH = os.path.abspath(os.environ.get("MEGABOT_DOCUMENT_STORE_PATH") or DEFAULT_STORE_PATH)
# Offline-first by default. Set MEGABOT_DOCUMENT_DETERMINISTIC_EMBEDDINGS=0
# to explicitly opt into the optional SentenceTransformer backend.
DETERMINISTIC_EMBEDDINGS = os.environ.get("MEGABOT_DOCUMENT_DETERMINISTIC_EMBEDDINGS", "1") != "0"

store_lock = threading.Lock()
store = {
    "schema_version": SCHEMA_VERSION,
    "documents": [],
    "chunks": [],
    "migration": None,
}
store_error = None
embedding_model = None
embedding_backend_logged = False


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def safe_text(value, max_len=240):
    return str(value or "").replace("\r", " ").replace("\n", " ").replace("\t", " ").strip()[:max_len]


def make_error(code, request_id=None, message=None):
    payload = {
        "id": request_id,
        "error": code,
        "code": code,
    }
    if message:
        payload["message"] = safe_text(message)
    return payload


def valid_id(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 200


def clean_chat_id(value):
    if value is None:
        return None
    value = str(value).strip()
    return value if value and len(value) <= 200 else None


def basename(value):
    name = os.path.basename(str(value or "").strip())
    return name[:255] or "document.pdf"


def normalize_path(value):
    if not value:
        return None
    try:
        return os.path.abspath(str(value))
    except Exception:
        return None


def tokenize(text):
    return re.findall(r"[a-z0-9]+", str(text or "").lower())


def split_text(text, size=DEFAULT_CHUNK_WORDS):
    words = str(text or "").split()
    result = []
    for i in range(0, len(words), size):
        chunk = " ".join(words[i:i + size]).strip()
        if chunk:
            result.append(chunk)
    return result


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def sha256_text(text):
    normalized = " ".join(str(text or "").split())
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def chunk_id(document_id, page, chunk_index, text):
    seed = f"{document_id}:{page}:{chunk_index}:{hashlib.sha256(text.encode('utf-8')).hexdigest()}"
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()


def deterministic_embedding(text):
    vector = [0.0] * VECTOR_DIMENSION
    for token in tokenize(text):
        digest = hashlib.sha256(token.encode("utf-8")).digest()
        index = int.from_bytes(digest[:2], "big") % VECTOR_DIMENSION
        sign = 1.0 if digest[2] % 2 == 0 else -1.0
        vector[index] += sign

    norm = math.sqrt(sum(value * value for value in vector))
    if norm == 0:
        return vector
    return [value / norm for value in vector]


def get_embedding_model():
    global embedding_model, embedding_backend_logged
    if DETERMINISTIC_EMBEDDINGS:
        if not embedding_backend_logged:
            print(json.dumps({"status": "embedding_backend", "backend": "deterministic-local", "network": False}), flush=True)
            embedding_backend_logged = True
        return None
    if embedding_model is not None:
        return embedding_model
    try:
        from sentence_transformers import SentenceTransformer
        embedding_model = SentenceTransformer("all-MiniLM-L6-v2")
        if not embedding_backend_logged:
            print(json.dumps({"status": "embedding_backend", "backend": "sentence-transformers", "network": True}), flush=True)
            embedding_backend_logged = True
        return embedding_model
    except Exception:
        embedding_model = None
        if not embedding_backend_logged:
            print(json.dumps({"status": "embedding_backend", "backend": "deterministic-fallback", "network": False}), flush=True)
            embedding_backend_logged = True
        return None


def embed_texts(texts):
    model = get_embedding_model()
    if model is not None:
        try:
            encoded = model.encode(texts, show_progress_bar=False)
            return [list(map(float, item)) for item in encoded]
        except Exception:
            pass
    return [deterministic_embedding(text) for text in texts]


def cosine(left, right):
    if not left or not right:
        return 0.0
    total = sum(a * b for a, b in zip(left, right))
    left_norm = math.sqrt(sum(a * a for a in left))
    right_norm = math.sqrt(sum(b * b for b in right))
    if left_norm == 0 or right_norm == 0:
        return 0.0
    return float(total / (left_norm * right_norm))


def is_valid_document(item):
    return (
        isinstance(item, dict)
        and valid_id(item.get("document_id"))
        and valid_id(item.get("user_id"))
        and isinstance(item.get("source"), str)
        and isinstance(item.get("content_hash"), str)
        and isinstance(item.get("uploaded_at"), str)
        and isinstance(item.get("chunk_count"), int)
    )


def is_valid_chunk(item, valid_document_ids=None):
    if not isinstance(item, dict):
        return False
    document_id = item.get("document_id")
    return (
        valid_id(item.get("chunk_id"))
        and valid_id(document_id)
        and valid_id(item.get("user_id"))
        and isinstance(item.get("source"), str)
        and isinstance(item.get("text"), str)
        and (valid_document_ids is None or document_id in valid_document_ids)
    )


def clean_store(data):
    docs = data.get("documents", []) if isinstance(data, dict) else []
    raw_chunks = data.get("chunks", []) if isinstance(data, dict) else []
    valid_docs = [dict(item) for item in docs if is_valid_document(item)]
    valid_doc_ids = {item["document_id"] for item in valid_docs}
    valid_chunks = [dict(item) for item in raw_chunks if is_valid_chunk(item, valid_doc_ids)]
    invalid_count = max(0, len(docs) - len(valid_docs)) + max(0, len(raw_chunks) - len(valid_chunks))

    return {
        "schema_version": SCHEMA_VERSION,
        "documents": valid_docs,
        "chunks": valid_chunks,
        "migration": data.get("migration") if isinstance(data, dict) else None,
    }, invalid_count


def atomic_write(next_store):
    directory = os.path.dirname(STORE_PATH)
    os.makedirs(directory, exist_ok=True)
    temp_path = f"{STORE_PATH}.tmp"
    with open(temp_path, "w", encoding="utf-8") as handle:
        json.dump(next_store, handle, ensure_ascii=False, indent=2)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp_path, STORE_PATH)


def timestamp_for_filename():
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def quarantine_store(reason):
    if os.environ.get("MEGABOT_DOCUMENT_SIMULATE_MIGRATION_FAILURE") == "1":
        raise RuntimeError("simulated migration failure")

    directory = os.path.dirname(STORE_PATH)
    root, ext = os.path.splitext(os.path.basename(STORE_PATH))
    quarantine_name = f"{root}.{reason}.{timestamp_for_filename()}{ext or '.json'}"
    quarantine_path = os.path.join(directory, quarantine_name)
    shutil.copy2(STORE_PATH, quarantine_path)
    return quarantine_name


def count_raw(data):
    if not isinstance(data, dict):
        return 0, 0
    docs = data.get("documents", [])
    chunks = data.get("chunks", [])
    return len(docs) if isinstance(docs, list) else 0, len(chunks) if isinstance(chunks, list) else 0


def load_store():
    global store, store_error

    if not os.path.exists(STORE_PATH):
        store = {
            "schema_version": SCHEMA_VERSION,
            "documents": [],
            "chunks": [],
            "migration": None,
        }
        atomic_write(store)
        return

    try:
        with open(STORE_PATH, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception as exc:
        store_error = {
            "code": "STORE_LOAD_FAILED",
            "message": safe_text(exc),
        }
        store = {
            "schema_version": SCHEMA_VERSION,
            "documents": [],
            "chunks": [],
            "migration": None,
        }
        return

    docs_count, chunks_count = count_raw(data)
    is_version_two = isinstance(data, dict) and data.get("schema_version") == SCHEMA_VERSION

    try:
        if not is_version_two:
            quarantine_name = quarantine_store("legacy-unscoped")
            store = {
                "schema_version": SCHEMA_VERSION,
                "documents": [],
                "chunks": [],
                "migration": {
                    "status": "legacy_quarantined",
                    "quarantined_at": now_iso(),
                    "quarantine_file": quarantine_name,
                    "legacy_document_count": docs_count,
                    "legacy_chunk_count": chunks_count,
                },
            }
            atomic_write(store)
            return

        cleaned, invalid_count = clean_store(data)
        if invalid_count:
            quarantine_name = quarantine_store("invalid-records")
            cleaned["migration"] = {
                "status": "invalid_records_quarantined",
                "quarantined_at": now_iso(),
                "quarantine_file": quarantine_name,
                "invalid_record_count": invalid_count,
            }
            store = cleaned
            atomic_write(store)
            return

        store = cleaned
    except Exception as exc:
        store_error = {
            "code": "STORE_MIGRATION_FAILED",
            "message": safe_text(exc),
        }
        store = {
            "schema_version": SCHEMA_VERSION,
            "documents": [],
            "chunks": [],
            "migration": None,
        }


def guard_store(request_id):
    if store_error:
        return make_error(store_error["code"], request_id, store_error.get("message"))
    return None


def require_user(data, request_id):
    user_id = data.get("user_id") or data.get("userId")
    if not valid_id(user_id):
        return None, make_error("AUTH_SCOPE_REQUIRED", request_id, "Document operation requires authenticated user scope.")
    return str(user_id).strip(), None


def find_document_for_user(user_id, document_id):
    if not valid_id(document_id):
        return None
    for document in store["documents"]:
        if document.get("user_id") == user_id and document.get("document_id") == document_id:
            return document
    return None


def extract_pages(file_path, extracted_text):
    if isinstance(extracted_text, str) and extracted_text.strip():
        return [(1, extracted_text.strip())], 1

    if not file_path or not os.path.exists(file_path) or PdfReader is None:
        return [], 0

    reader = PdfReader(file_path)
    pages = []
    for page_number, page in enumerate(reader.pages, start=1):
        page_text = page.extract_text() or ""
        if page_text.strip():
            pages.append((page_number, page_text.strip()))
    return pages, len(reader.pages)


def ingest_document(data):
    request_id = data.get("id")
    error = guard_store(request_id)
    if error:
        return error

    user_id, error = require_user(data, request_id)
    if error:
        return error

    file_path = data.get("file_path") or data.get("filePath") or data.get("path")
    extracted_text = data.get("extracted_text") if "extracted_text" in data else data.get("extractedText")
    source = basename(data.get("source") or file_path)
    chat_id = clean_chat_id(data.get("chat_id") if "chat_id" in data else data.get("chatId"))
    mime_type = safe_text(data.get("mime_type") or data.get("mimeType") or "application/pdf", 120)

    if not file_path and not isinstance(extracted_text, str):
        return make_error("INVALID_REQUEST", request_id, "Ingestion requires a file path or extracted text.")

    normalized_path = normalize_path(file_path)
    size = data.get("size")
    if size is None and normalized_path and os.path.exists(normalized_path):
        try:
            size = os.path.getsize(normalized_path)
        except Exception:
            size = None
    size = int(size) if isinstance(size, (int, float)) and size >= 0 else None

    if normalized_path and os.path.exists(normalized_path):
        content_hash = sha256_file(normalized_path)
        hash_source = "file-bytes"
    else:
        content_hash = sha256_text(extracted_text or "")
        hash_source = "normalized-text"

    with store_lock:
        for document in store["documents"]:
            if document.get("user_id") == user_id and document.get("content_hash") == content_hash:
                return {
                    "id": request_id,
                    "status": "ingested",
                    "existing": True,
                    "document": {
                        "document_id": document["document_id"],
                        "source": document["source"],
                        "chunk_count": document["chunk_count"],
                    },
                    "chunks": document["chunk_count"],
                }

        try:
            pages, page_count = extract_pages(normalized_path, extracted_text)
        except Exception:
            return make_error("INVALID_REQUEST", request_id, "Document text could not be extracted for persistence.")

        document_id = str(uuid.uuid4())
        new_chunks = []
        chunk_total = 0
        for page_number, page_text in pages:
            for chunk_index, text in enumerate(split_text(page_text), start=0):
                new_chunks.append({
                    "chunk_id": chunk_id(document_id, page_number, chunk_index, text),
                    "document_id": document_id,
                    "user_id": user_id,
                    "chat_id": chat_id,
                    "source": source,
                    "page": page_number,
                    "chunk": chunk_index,
                    "text": text,
                })
                chunk_total += 1

        document = {
            "document_id": document_id,
            "user_id": user_id,
            "chat_id": chat_id,
            "source": source,
            "original_path": normalized_path,
            "mime_type": mime_type,
            "size": size,
            "content_hash": content_hash,
            "hash_source": hash_source,
            "uploaded_at": now_iso(),
            "page_count": page_count,
            "chunk_count": chunk_total,
        }

        next_store = {
            **store,
            "documents": [*store["documents"], document],
            "chunks": [*store["chunks"], *new_chunks],
        }
        atomic_write(next_store)
        store.update(next_store)

        return {
            "id": request_id,
            "status": "ingested",
            "existing": False,
            "document": {
                "document_id": document_id,
                "source": source,
                "chunk_count": chunk_total,
            },
            "chunks": chunk_total,
        }


def scoped_candidates(user_id, document_id=None, chat_id=None):
    if document_id is not None and not find_document_for_user(user_id, document_id):
        return []

    candidates = [chunk for chunk in store["chunks"] if chunk.get("user_id") == user_id]
    if document_id is not None:
        candidates = [chunk for chunk in candidates if chunk.get("document_id") == document_id]
    if chat_id is not None:
        candidates = [chunk for chunk in candidates if chunk.get("chat_id") == chat_id]
    return candidates


def keyword_results(query, candidates, limit):
    terms = tokenize(query)
    if not terms:
        return []
    scored = []
    for chunk in candidates:
        text = str(chunk.get("text") or "").lower()
        score = sum(1 for term in terms if term in text)
        if score > 0:
            scored.append((score, chunk))
    scored.sort(key=lambda item: item[0], reverse=True)
    return [format_result(chunk, float(score), "keyword") for score, chunk in scored[:limit]]


def vector_results(query, candidates, limit):
    if not candidates:
        return []
    query_vector = embed_texts([query])[0]
    chunk_vectors = embed_texts([chunk.get("text", "") for chunk in candidates])
    scored = []
    for chunk, vector in zip(candidates, chunk_vectors):
        scored.append((cosine(query_vector, vector), chunk))
    scored.sort(key=lambda item: item[0], reverse=True)
    return [format_result(chunk, float(score), "vector") for score, chunk in scored[:limit]]


def format_result(chunk, score, ranker):
    return {
        "document_id": chunk.get("document_id"),
        "chunk_id": chunk.get("chunk_id"),
        "source": chunk.get("source"),
        "page": chunk.get("page"),
        "chunk": chunk.get("chunk"),
        "text": chunk.get("text"),
        "score": score,
        "ranker": ranker,
    }


def search_docs(data):
    request_id = data.get("id")
    error = guard_store(request_id)
    if error:
        return error

    user_id, error = require_user(data, request_id)
    if error:
        return error

    query = data.get("query") if "query" in data else data.get("text")
    if not isinstance(query, str) or not query.strip():
        return make_error("INVALID_REQUEST", request_id, "Document search requires a query.")

    document_id = data.get("document_id") if "document_id" in data else data.get("documentId")
    document_id = document_id if valid_id(document_id) else None
    chat_id = clean_chat_id(data.get("chat_id") if "chat_id" in data else data.get("chatId"))
    limit = data.get("limit")
    try:
        limit = min(MAX_LIMIT, max(1, int(limit or DEFAULT_LIMIT)))
    except Exception:
        limit = DEFAULT_LIMIT

    candidates = scoped_candidates(user_id, document_id, chat_id)
    vector = vector_results(query, candidates, limit)
    keyword = keyword_results(query, candidates, limit)

    seen = set()
    combined = []
    for item in [*keyword, *vector]:
        key = item.get("chunk_id")
        if key in seen:
            continue
        seen.add(key)
        combined.append(item)
        if len(combined) >= limit:
            break

    return {
        "id": request_id,
        "results": combined,
        "result_count": len(combined),
        "candidate_count": len(candidates),
    }


def delete_document(data):
    request_id = data.get("id")
    error = guard_store(request_id)
    if error:
        return error
    user_id, error = require_user(data, request_id)
    if error:
        return error

    document_id = data.get("document_id") if "document_id" in data else data.get("documentId")
    if not valid_id(document_id):
        return make_error("INVALID_REQUEST", request_id, "Document deletion requires a document ID.")

    with store_lock:
        owned = find_document_for_user(user_id, document_id)
        if not owned:
            return {
                "id": request_id,
                "status": "not_found",
                "deleted": False,
                "documents_deleted": 0,
                "chunks_deleted": 0,
            }

        next_documents = [
            doc for doc in store["documents"]
            if not (doc.get("user_id") == user_id and doc.get("document_id") == document_id)
        ]
        next_chunks = [
            chunk for chunk in store["chunks"]
            if not (chunk.get("user_id") == user_id and chunk.get("document_id") == document_id)
        ]
        deleted_chunks = len(store["chunks"]) - len(next_chunks)
        next_store = {
            **store,
            "documents": next_documents,
            "chunks": next_chunks,
        }
        atomic_write(next_store)
        store.update(next_store)

        return {
            "id": request_id,
            "status": "deleted",
            "deleted": True,
            "documents_deleted": 1,
            "chunks_deleted": deleted_chunks,
        }


def delete_user_documents(data):
    request_id = data.get("id")
    error = guard_store(request_id)
    if error:
        return error
    user_id, error = require_user(data, request_id)
    if error:
        return error

    with store_lock:
        next_documents = [doc for doc in store["documents"] if doc.get("user_id") != user_id]
        next_chunks = [chunk for chunk in store["chunks"] if chunk.get("user_id") != user_id]
        deleted_documents = len(store["documents"]) - len(next_documents)
        deleted_chunks = len(store["chunks"]) - len(next_chunks)
        next_store = {
            **store,
            "documents": next_documents,
            "chunks": next_chunks,
        }
        atomic_write(next_store)
        store.update(next_store)

        return {
            "id": request_id,
            "status": "deleted",
            "deleted": True,
            "documents_deleted": deleted_documents,
            "chunks_deleted": deleted_chunks,
        }


def list_documents(data):
    request_id = data.get("id")
    error = guard_store(request_id)
    if error:
        return error
    user_id, error = require_user(data, request_id)
    if error:
        return error

    rows = [
        {
            "document_id": doc.get("document_id"),
            "source": doc.get("source"),
            "chat_id": doc.get("chat_id"),
            "chunk_count": doc.get("chunk_count"),
            "uploaded_at": doc.get("uploaded_at"),
        }
        for doc in store["documents"]
        if doc.get("user_id") == user_id
    ]
    return {
        "id": request_id,
        "documents": rows,
        "count": len(rows),
    }


def health(data):
    return {
        "id": data.get("id"),
        "status": "error" if store_error else "ok",
        "schema_version": SCHEMA_VERSION,
        "documents": len(store["documents"]),
        "chunks": len(store["chunks"]),
        "store_error": store_error["code"] if store_error else None,
        "migration": store.get("migration"),
    }


def handle_command(data):
    request_type = data.get("type")
    if request_type == "ingest":
        return ingest_document(data)
    if request_type == "search":
        return search_docs(data)
    if request_type == "delete_document":
        return delete_document(data)
    if request_type == "delete_user_documents":
        return delete_user_documents(data)
    if request_type == "list_docs":
        return list_documents(data)
    if request_type == "health":
        return health(data)
    return make_error("INVALID_REQUEST", data.get("id"), "Unknown document service operation.")


print(json.dumps({"status": "document_service_starting"}), flush=True)
load_store()
print(json.dumps({
    "status": "document_service_ready",
    "schema_version": SCHEMA_VERSION,
    "documents": len(store["documents"]),
    "chunks": len(store["chunks"]),
    "store_error": store_error["code"] if store_error else None,
}), flush=True)


if len(sys.argv) > 1 and sys.argv[1] == "overview":
    print(json.dumps(make_error("AUTH_SCOPE_REQUIRED", None, "Overview requires user scope.")), flush=True)
    sys.exit(0)


for line in sys.stdin:
    try:
        data = json.loads(line)
        if data.get("type") == "shutdown":
            print(json.dumps({"status": "document_service_shutdown"}), flush=True)
            break
        print(json.dumps(handle_command(data)), flush=True)
    except Exception:
        print(json.dumps(make_error("INVALID_REQUEST", None, "Document service request failed.")), flush=True)
