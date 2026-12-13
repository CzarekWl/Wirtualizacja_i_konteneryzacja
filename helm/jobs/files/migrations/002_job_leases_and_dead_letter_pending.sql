ALTER TABLE jobs
    ADD COLUMN lease_owner UUID,
    ADD COLUMN lease_expires_at TIMESTAMPTZ;

ALTER TABLE jobs
    DROP CONSTRAINT jobs_status_check,
    ADD CONSTRAINT jobs_status_check
        CHECK (status IN (
            'pending',
            'processing',
            'dead_letter_pending',
            'completed',
            'failed'
        ));

CREATE INDEX jobs_lease_expires_at_idx
    ON jobs (lease_expires_at)
    WHERE status IN ('processing', 'dead_letter_pending');
