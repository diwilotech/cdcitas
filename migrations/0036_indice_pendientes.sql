-- La tarea cada 15 min busca citas pendientes de confirmar vencidas: con este índice no recorre toda la tabla.
CREATE INDEX IF NOT EXISTS idx_appt_status_confirm ON appointments(status, confirm_expires_at);
