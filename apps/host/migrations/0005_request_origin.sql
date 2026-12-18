ALTER TABLE host_requests ADD COLUMN origin_comment_id text REFERENCES comments(id);
ALTER TABLE host_requests ADD COLUMN origin_revision_id text;
ALTER TABLE host_requests ADD FOREIGN KEY(sequence_id,origin_revision_id) REFERENCES host_revisions(sequence_id,id);
ALTER TABLE host_requests ADD CHECK(origin_comment_id IS NULL OR original_video_id IS NOT NULL);
UPDATE host_requests SET origin_comment_id=parent_comment_id;
UPDATE host_requests r SET origin_revision_id=p.revision_id
 FROM host_publications p JOIN host_revisions v ON v.id=p.revision_id
 WHERE r.original_video_id=p.video_id AND r.sequence_id=v.sequence_id;
