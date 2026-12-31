-- Issue #2087: contract phase for the transcript store that 024_agentic_transcript.sql created. No code
-- has read or written these tables since #755; settled runs are read from the engine's agent history.
-- This permanently deletes the stored transcripts, as a maintainer confirmed on the issue.
DROP INDEX IF EXISTS idx_agentic_transcript_stream_retention;
DROP TABLE IF EXISTS agentic_transcript_chunk;
DROP TABLE IF EXISTS agentic_transcript_stream;
