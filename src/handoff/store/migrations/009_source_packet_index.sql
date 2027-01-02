CREATE INDEX IF NOT EXISTS idx_handoff_versions_source_packet
  ON handoff_packet_versions(json_extract(scope_json, '$.sourcePacketId'), handoff_id, packet_version DESC);

CREATE INDEX IF NOT EXISTS idx_handoff_packets_project_created
  ON handoff_packets(project_id, created_at DESC);
