-- Allow spreadsheet nodes in addition to markdown docs and folders.
ALTER TABLE doc_nodes DROP CONSTRAINT IF EXISTS doc_nodes_type_check;
ALTER TABLE doc_nodes ADD CONSTRAINT doc_nodes_type_check CHECK (type IN ('folder','doc','sheet'));
