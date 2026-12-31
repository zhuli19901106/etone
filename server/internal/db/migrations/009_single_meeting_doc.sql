-- One meeting document card per meeting conversation. Clean up historical duplicates first.
DELETE FROM messages a USING messages b
WHERE a.kind = 'meeting_doc' AND b.kind = 'meeting_doc'
  AND a.conversation_id = b.conversation_id
  AND a.content->>'meeting_id' = b.content->>'meeting_id'
  AND a.seq < b.seq;

DELETE FROM messages a USING messages b
WHERE a.kind = 'meeting_summary' AND b.kind = 'meeting_doc'
  AND a.conversation_id = b.conversation_id
  AND a.content->>'meeting_id' = b.content->>'meeting_id';

DELETE FROM messages a USING messages b
WHERE a.kind = 'meeting_summary' AND b.kind = 'meeting_summary'
  AND a.conversation_id = b.conversation_id
  AND a.content->>'meeting_id' = b.content->>'meeting_id'
  AND a.seq < b.seq;

CREATE UNIQUE INDEX IF NOT EXISTS messages_meeting_doc_unique
  ON messages(conversation_id, (content->>'meeting_id'))
  WHERE kind = 'meeting_doc' AND content ? 'meeting_id';
