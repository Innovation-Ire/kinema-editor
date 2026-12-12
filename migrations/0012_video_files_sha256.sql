-- Look files up by checksum (GET /api/files?sha256=…): card offload asks which
-- of a card's clips Kinema already has. Partial: most rows have no sha256
-- (missing files, review copies uploaded without one). Additive only.
CREATE INDEX `video_files_sha256_idx` ON `video_files` (`sha256`) WHERE `sha256` IS NOT NULL;
