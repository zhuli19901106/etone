-- Track which segment count the full final/rebuild summary covered, so the
-- meeting-end pass and late audio chunks do not regenerate the same summary
-- repeatedly, while any new segment still triggers a fresh full rebuild.
ALTER TABLE meeting_minutes
  ADD COLUMN IF NOT EXISTS finalized_segment_count INT NOT NULL DEFAULT 0;
