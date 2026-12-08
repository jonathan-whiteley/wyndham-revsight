"""Genie service: routes questions to the Genie agent for a data model (agents.yaml), as the viewer."""

import logging
import re
from typing import Optional, Dict, Any, List
from databricks.sdk.service.dashboards import GenieFeedbackRating
from config import settings
from services import user_auth

logger = logging.getLogger(__name__)

TERMINAL = {"COMPLETED", "FAILED", "CANCELLED", "QUERY_RESULT_EXPIRED"}
# Still running the SQL: rows can't exist yet.
QUERYING = {"SUBMITTED", "FILTERING_CONTEXT", "EXECUTING_QUERY", "PENDING_WAREHOUSE", "FETCHING_METADATA"}
MAX_ROWS = 5000
CACHE_MAX = 200
# Genie returns an empty body (no statement_response) once a stored query result has expired.
EXPIRED = "expired"
# Genie appends "[Query Result](https://<host>/genie/rooms/...)" pointing into its own UI; viewers of the app don't need it.
GENIE_LINK = re.compile(r"\s*\[[^\]]*\]\([^)\s]*/genie/rooms/[^)\s]*\)")


def clean_text(text: str) -> str:
    return GENIE_LINK.sub("", text).strip()


class GenieService:
    def __init__(self):
        # Query results by (viewer, message, attachment, statement): polled every 1.5s, fetched once.
        self._results: Dict[tuple, Dict[str, Any]] = {}

    def _space(self, model: str) -> str:
        return settings.agent(model)["space_id"]

    def ask(self, model: str, question: str, conversation_id: Optional[str] = None) -> Dict[str, Any]:
        """Start a conversation (or continue one) without waiting for the answer."""
        space_id = self._space(model)
        client = user_auth.workspace_client()
        if conversation_id:
            msg = client.genie.create_message(space_id=space_id, conversation_id=conversation_id, content=question).response
        else:
            msg = client.genie.start_conversation(space_id=space_id, content=question).response
        return {"model": model, "conversation_id": msg.conversation_id, "message_id": msg.message_id or msg.id}

    def send_feedback(self, model: str, conversation_id: str, message_id: str, rating: str, comment: Optional[str] = None) -> None:
        """Thumbs up/down (POSITIVE, NEGATIVE, NONE to clear) and an optional comment, recorded as the viewer."""
        user_auth.workspace_client().genie.send_message_feedback(
            space_id=self._space(model), conversation_id=conversation_id, message_id=message_id,
            rating=GenieFeedbackRating(rating), comment=comment or None,
        )

    def _fetch_result(self, space_id: str, conversation_id: str, message_id: str, att) -> Optional[Dict[str, Any]]:
        key = (user_auth.cache_key(), message_id, att.attachment_id, getattr(att.query, "statement_id", None))
        if key in self._results:
            return self._results[key]
        res = user_auth.workspace_client().genie.get_message_attachment_query_result(
            space_id=space_id, conversation_id=conversation_id, message_id=message_id, attachment_id=att.attachment_id,
        ).statement_response
        if not res:
            return EXPIRED
        if not res.manifest or not res.manifest.schema or not res.result:
            return None  # SQL not finished yet (or a re-run is still going)
        cols = res.manifest.schema.columns or []
        rows = res.result.data_array or []
        out = {
            "columns": [{"name": c.name, "type": (c.type_name.value if hasattr(c.type_name, "value") else str(c.type_name))} for c in cols],
            "row_count": res.manifest.total_row_count or len(rows),
            "truncated": bool(res.manifest.truncated) or len(rows) > MAX_ROWS,
            "rows": rows[:MAX_ROWS],
            "statement_id": res.statement_id,
        }
        if len(self._results) >= CACHE_MAX:
            self._results.pop(next(iter(self._results)))
        self._results[key] = out
        return out

    def get_message(self, model: str, conversation_id: str, message_id: str) -> Dict[str, Any]:
        """Current state of a message. Rows are returned as soon as the SQL finishes, while Genie
        is still writing its summary (partial=True), so the table can render ~10s before the text."""
        space_id = self._space(model)
        m = user_auth.workspace_client().genie.get_message(space_id=space_id, conversation_id=conversation_id, message_id=message_id)
        return self._shape(space_id, conversation_id, message_id, m, fetch_rows=True)

    def _shape(self, space_id: str, conversation_id: str, message_id: str, m, fetch_rows: bool) -> Dict[str, Any]:
        """A Genie message as the UI's answer shape. fetch_rows=False skips the query result (history list)."""
        status = m.status.value if hasattr(m.status, "value") else str(m.status)
        out: Dict[str, Any] = {
            "status": status, "partial": status not in TERMINAL, "text": "", "sql": "", "description": "", "columns": [], "rows": [],
            "row_count": 0, "truncated": False, "suggested_questions": [], "statement_id": None, "error": None,
            "has_query": False, "expired": False,
        }
        if m.error and status in TERMINAL:
            out["error"] = getattr(m.error, "error", None) or str(m.error)

        texts: List[str] = []
        query_att = None
        for a in m.attachments or []:
            text, query, sq = getattr(a, 'text', None), getattr(a, 'query', None), getattr(a, 'suggested_questions', None)
            if text and getattr(text, 'content', None):
                texts.append(clean_text(text.content))
            if query and query_att is None:
                query_att = a
            if sq and getattr(sq, 'questions', None):
                out["suggested_questions"] = list(sq.questions)
        if status in TERMINAL:
            out["text"] = "\n\n".join(texts)

        if query_att:
            q = query_att.query
            out["has_query"] = True
            out["sql"] = q.query or ""
            out["description"] = q.description or ""
            out["statement_id"] = getattr(q, "statement_id", None)
            if status in TERMINAL and not out["text"] and q.description:
                out["text"] = q.description
            if fetch_rows and (status == "COMPLETED" or (status not in TERMINAL and status not in QUERYING)):
                try:
                    res = self._fetch_result(space_id, conversation_id, message_id, query_att)
                    if res == EXPIRED:
                        out["expired"] = status == "COMPLETED"
                    elif res:
                        out.update(res)
                        out["statement_id"] = res["statement_id"] or out["statement_id"]
                except Exception as e:
                    if status == "COMPLETED":
                        logger.warning(f"Query result fetch failed: {e}")
                        out["error"] = out["error"] or f"Could not fetch query result: {e}"
        return out

    def list_conversations(self, model: str, page_token: Optional[str] = None) -> Dict[str, Any]:
        """The viewer's own conversations with this agent, newest first (Genie keeps them; the app stores nothing)."""
        r = user_auth.workspace_client().genie.list_conversations(space_id=self._space(model), page_size=30, page_token=page_token or None)
        return {
            "conversations": [
                {"conversation_id": c.conversation_id, "title": c.title or "", "created": int(c.created_timestamp or 0)}
                for c in r.conversations or []
            ],
            "next_page_token": r.next_page_token or None,
        }

    def get_conversation(self, model: str, conversation_id: str) -> Dict[str, Any]:
        """Every message in a conversation, oldest first, without rows (the UI fetches each table on its own)."""
        space_id = self._space(model)
        client = user_auth.workspace_client()
        msgs, token = [], None
        while True:
            r = client.genie.list_conversation_messages(space_id=space_id, conversation_id=conversation_id, page_size=100, page_token=token)
            msgs.extend(r.messages or [])
            token = r.next_page_token
            if not token:
                break
        msgs.sort(key=lambda m: m.created_timestamp or 0)
        turns = []
        for m in msgs:
            mid = m.message_id or m.id
            turns.append({
                "message_id": mid,
                "question": m.content or "",
                "created": int(m.created_timestamp or 0),
                "result": self._shape(space_id, conversation_id, mid, m, fetch_rows=False),
            })
        return {"conversation_id": conversation_id, "turns": turns}

    def rerun(self, model: str, conversation_id: str, message_id: str) -> Dict[str, Any]:
        """Re-run an answer's SQL when its stored result has expired; poll get_message for the rows."""
        space_id = self._space(model)
        client = user_auth.workspace_client()
        m = client.genie.get_message(space_id=space_id, conversation_id=conversation_id, message_id=message_id)
        att = next((a for a in m.attachments or [] if getattr(a, "query", None)), None)
        if not att:
            raise ValueError("This answer has no query to re-run.")
        res = client.genie.execute_message_attachment_query(
            space_id=space_id, conversation_id=conversation_id, message_id=message_id, attachment_id=att.attachment_id,
        ).statement_response
        return {"statement_id": getattr(res, "statement_id", None)}


genie_service = GenieService()
